import { ApiError } from "@agentforge/core";
import type { HostRequest } from "../types";
import { hostPortalCheck, hostSessionStore } from "./index";
import { PORTAL_TIMEOUT_MS, portalBaseUrl } from "./portal-client";
import { isApiKeyActor } from "../role-policy";
import { verifySession } from "./session";

export type MfaStatusPayload = {
  readonly enabled: boolean;
  readonly required: boolean;
  readonly canEnroll: boolean;
  readonly pending: boolean;
  readonly signInMode: string;
  readonly recoveryCodesRemaining: number;
};

type MfaProxyInput = {
  readonly method: "GET" | "POST";
  readonly path: "/auth/mfa" | "/auth/mfa/setup" | "/auth/mfa/confirm" | "/auth/mfa/disable" | "/auth/mfa/cancel";
  readonly body?: Record<string, unknown>;
};

const KNOWN_MFA_ERRORS: ReadonlySet<string> = new Set([
  "session_required",
  "mfa_invalid",
  "mfa_password_mode_only",
  "mfa_signing_key_required",
  "mfa_refused",
  "mfa_already_enabled",
  "mfa_setup_expired",
  "mfa_required",
  "mfa_not_enabled",
  "mfa_rate_limited",
  "mfa_busy",
]);

function messageFor(code: string): string {
  switch (code) {
    case "session_required":
      return "Sign in again.";
    case "mfa_invalid":
      return "Check the two-factor authentication details and try again.";
    case "mfa_password_mode_only":
      return "Two-factor authenticator setup is only available for password sign-in accounts.";
    case "mfa_signing_key_required":
      return "The sign-in service is not configured for two-factor authentication.";
    case "mfa_refused":
      return "The password or authenticator code was not accepted.";
    case "mfa_already_enabled":
      return "Two-factor authentication is already enabled.";
    case "mfa_setup_expired":
      return "The two-factor setup expired. Start again.";
    case "mfa_required":
      return "Your organization requires two-factor authentication.";
    case "mfa_not_enabled":
      return "Two-factor authentication is not enabled.";
    case "mfa_rate_limited":
      return "Too many attempts. Wait a moment and try again.";
    case "mfa_busy":
      return "The sign-in service is busy. Try again in a moment.";
    default:
      return "Could not reach the sign-in service.";
  }
}

function fallbackCode(status: number): string {
  if (status === 400) return "mfa_invalid";
  if (status === 401) return "session_required";
  if (status === 403) return "mfa_refused";
  if (status === 409) return "mfa_invalid";
  if (status === 429) return "mfa_rate_limited";
  return "portal_unavailable";
}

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

async function portalMfa(request: HostRequest, input: MfaProxyInput): Promise<unknown> {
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
    response = await fetch(`${portalBaseUrl()}${input.path}`, {
      method: input.method,
      headers: {
        ...(input.method === "POST" ? { "content-type": "application/json" } : {}),
        authorization: `Bearer ${outcome.tokens.accessToken}`,
      },
      ...(input.method === "POST" ? { body: JSON.stringify(input.body ?? {}) } : {}),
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
    const code = sent && KNOWN_MFA_ERRORS.has(sent) ? sent : fallbackCode(response.status);
    // Portal returns 401 `session_required` for dead/revoked sessions (which must propagate as 401)
    // and 403 `mfa_refused` for wrong password/factor proof (which stays inline without signing out).
    // If an older Portal still sends 401 `mfa_refused` on password/code POSTs, map only those to 403.
    const isProofPost = input.path === "/auth/mfa/setup" || input.path === "/auth/mfa/confirm" || input.path === "/auth/mfa/disable";
    const status =
      isProofPost && response.status === 401 && code === "mfa_refused"
        ? 403
        : [400, 401, 403, 409, 429, 503].includes(response.status)
          ? response.status
          : 503;
    throw new ApiError(code, messageFor(code), status);
  }
  return stripPortalTokens(payload ?? {});
}

export async function getMfaStatus(request: HostRequest): Promise<unknown> {
  return portalMfa(request, { method: "GET", path: "/auth/mfa" });
}

export async function startMfaSetup(request: HostRequest, body: Record<string, unknown>): Promise<unknown> {
  return portalMfa(request, { method: "POST", path: "/auth/mfa/setup", body });
}

export async function confirmMfaSetup(request: HostRequest, body: Record<string, unknown>): Promise<unknown> {
  return portalMfa(request, { method: "POST", path: "/auth/mfa/confirm", body });
}

export async function disableMfa(request: HostRequest, body: Record<string, unknown>): Promise<unknown> {
  return portalMfa(request, { method: "POST", path: "/auth/mfa/disable", body });
}

export async function cancelMfaSetup(request: HostRequest): Promise<unknown> {
  return portalMfa(request, { method: "POST", path: "/auth/mfa/cancel", body: {} });
}
