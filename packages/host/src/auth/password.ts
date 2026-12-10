import { ApiError } from "@agentforge/core";
import type { HostRequest } from "../types";
import { isApiKeyActor } from "../role-policy";
import { log } from "../log";
import { hostPortalCheck, hostSessionStore } from "./index";
import { faultOf } from "./portal-check";
import { PORTAL_TIMEOUT_MS, portalBaseUrl } from "./portal-client";
import { verifySession } from "./session";

const KNOWN_PASSWORD_ERRORS: ReadonlySet<string> = new Set([
  "session_required",
  "password_refused",
  "password_mode_only",
  "password_factor_required",
  "password_factor_refused",
  "password_invalid",
  "password_rate_limited",
  "password_busy",
]);

const PASSWORD_POLICY_REASONS: ReadonlySet<string> = new Set([
  "too_short",
  "too_long",
  "control_characters",
  "mismatch",
  "same_as_username",
  "same_as_email",
  "same_as_current",
]);

function stripPortalTokens(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripPortalTokens);
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  const clean: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (key === "accessToken" || key === "refreshToken" || key === "access_token" || key === "refresh_token") {
      continue;
    }
    clean[key] = stripPortalTokens(item);
  }
  return clean;
}

async function readJsonObject(response: Response): Promise<Record<string, unknown> | null> {
  try {
    const payload: unknown = await response.json();
    return payload && typeof payload === "object" && !Array.isArray(payload)
      ? payload as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function passwordMessage(code: string): string {
  switch (code) {
    case "session_required":
      return "Sign in again.";
    case "password_refused":
      return "Your current password was not accepted.";
    case "password_mode_only":
      return "Password change is only available for password sign-in accounts.";
    case "password_factor_required":
      return "Enter a code from your authenticator app, or a recovery code.";
    case "password_factor_refused":
      return "That code was not accepted.";
    case "password_too_short":
      return "Choose a longer password.";
    case "password_too_long":
      return "Choose a shorter password.";
    case "password_control_characters":
      return "Use only ordinary keyboard characters in the password.";
    case "password_mismatch":
      return "The two new passwords do not match.";
    case "password_same_as_username":
      return "Choose a password that is not your username.";
    case "password_same_as_email":
      return "Choose a password that is not your e-mail address.";
    case "password_same_as_current":
      return "Choose a password different from the current one.";
    case "password_invalid":
      return "Check the new password and try again.";
    case "password_rate_limited":
      return "Too many attempts. Wait a moment and try again.";
    case "password_busy":
      return "The sign-in service is busy. Try again in a moment.";
    default:
      return "Could not reach the sign-in service.";
  }
}

function fallbackPasswordCode(status: number): string {
  if (status === 400) return "password_invalid";
  if (status === 401) return "session_required";
  if (status === 403) return "password_refused";
  if (status === 429) return "password_rate_limited";
  if (status === 503) return "password_busy";
  return "portal_unavailable";
}

/**
 * The hosted password change, proxied with the same session proof as the MFA management routes:
 * the host never exposes portal tokens, never follows a redirect, refreshes once through the
 * single-flight portal check, and strips token-shaped fields from whatever comes back.
 */
export async function changeAccountPassword(
  request: HostRequest,
  body: { currentPassword: string; newPassword: string; confirmPassword: string; code?: string },
): Promise<unknown> {
  if (!request.session) {
    throw new ApiError("session_required", "Sign in again.", 401);
  }
  if (isApiKeyActor(request.session.userId)) {
    throw new ApiError("forbidden", "API keys cannot access this route.", 403);
  }
  const store = hostSessionStore();
  const verdict = verifySession(await store.find(request.session.id));
  if (!verdict.ok) {
    throw new ApiError("session_required", "Sign in again.", 401);
  }
  const { session } = verdict;
  if (
    session.userId !== request.session.userId ||
    session.tenantId !== request.session.tenantId ||
    session.orgId !== request.session.orgId
  ) {
    throw new ApiError("session_required", "Sign in again.", 401);
  }
  const outcome = await hostPortalCheck().refresh(session, { store });
  if (outcome.kind === "unanswered") {
    throw new ApiError("portal_unavailable", "Could not reach the sign-in service.", 503);
  }
  if (outcome.kind !== "rotated") {
    throw new ApiError("session_required", "Sign in again.", 401);
  }

  let response: Response;
  try {
    response = await fetch(`${portalBaseUrl()}/auth/password/change`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${outcome.tokens.accessToken}`,
      },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(PORTAL_TIMEOUT_MS),
    });
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError("portal_unavailable", "Could not reach the sign-in service.", 503);
  }

  const payload = await readJsonObject(response);
  if (!response.ok) {
    const sent = typeof payload?.error === "string" ? payload.error : null;
    let code = sent && KNOWN_PASSWORD_ERRORS.has(sent) ? sent : fallbackPasswordCode(response.status);
    if (code === "password_invalid") {
      const reason = typeof payload?.reason === "string" ? payload.reason : null;
      code = reason && PASSWORD_POLICY_REASONS.has(reason) ? `password_${reason}` : "password_invalid";
    }
    const status = [400, 401, 403, 429, 503].includes(response.status) ? response.status : 503;
    throw new ApiError(code, passwordMessage(code), status);
  }
  try {
    await store.revokeOtherSessionsForUser(session.userId, session.id, Date.now());
  } catch (error) {
    // The password has changed and the portal has already ended every other portal session. Their
    // host sessions ask the portal on their next request instead of waiting out the interval.
    hostPortalCheck().recheckOthers(session.userId, session.id, Date.now());
    log.error("password_change_sessions_not_revoked", { tenantId: session.tenantId, fault: faultOf(error) });
  }
  return stripPortalTokens(payload ?? {});
}
