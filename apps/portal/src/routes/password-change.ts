import type { PortalRuntime } from "../flows/context";
import { changeOwnPassword } from "../flows/password-sign-in";
import { PASSWORD_RAW_MAX } from "../password/policy";
import { authenticate, readBearer } from "../flows/session";
import { sourceBucket } from "../security/client-ip";
import type { PortalRequest, PortalResponse, PortalRoute } from "../server";
import { jsonResponse, limit, readJson, requestContext } from "./support";

const NO_STORE = Object.freeze({ "cache-control": "no-store" });

function answer(status: number, json: unknown, headers: Readonly<Record<string, string>> = {}): PortalResponse {
  return jsonResponse(status, json, { ...NO_STORE, ...headers });
}

function invalid(): PortalResponse {
  return answer(400, { error: "password_invalid" });
}

function unauthorized(): PortalResponse {
  return answer(401, { error: "session_required" });
}

function passwordField(value: unknown): string | null {
  return typeof value === "string" && value.length >= 1 && value.length <= PASSWORD_RAW_MAX ? value : null;
}

/**
 * The authenticated voluntary password change. Registered only in password sign-in mode, so the
 * e-mailed-code mode's route table stays exactly what `code-mode-unchanged.test.ts` pins.
 */
export function passwordChangeRoutes(runtime: PortalRuntime): readonly PortalRoute[] {
  if (runtime.config.signInMode !== "password") {
    return [];
  }
  return Object.freeze([
    {
      method: "POST" as const,
      path: "/auth/password/change",
      handle: (request) => change(runtime, request),
    },
  ]);
}

async function change(runtime: PortalRuntime, request: PortalRequest): Promise<PortalResponse> {
  const token = authenticate(runtime, readBearer(request.headers));
  if (!token.ok) {
    return unauthorized();
  }
  const body = readJson(request);
  if (!body.ok) {
    return invalid();
  }
  const currentPassword = passwordField(body.fields.currentPassword);
  const newPassword = passwordField(body.fields.newPassword);
  const confirmPassword = passwordField(body.fields.confirmPassword);
  const code = body.fields.code ?? "";
  if (currentPassword === null || newPassword === null || confirmPassword === null || typeof code !== "string" || code.length > 64) {
    return invalid();
  }

  const context = requestContext(runtime, request);
  const source = sourceBucket(context.ip);
  // Per person and source. Deliberately not the source-wide bucket: hosted changes arrive from the
  // app server, so all members share one source, and one member's failures would lock out everyone.
  const budget = limit([
    runtime.limiters.passwordAttemptIdentifier,
    `pwchange|${token.claims.tid}|${token.claims.sub}|${source}`,
  ]);
  if (!budget.ok) {
    return answer(429, { error: "password_rate_limited" }, { "retry-after": String(budget.retryAfter) });
  }

  const result = await changeOwnPassword(runtime, token.claims, {
    currentPassword,
    newPassword,
    confirmPassword,
    code,
    ip: context.ip,
    userAgent: context.userAgent,
    source,
  });
  switch (result.kind) {
    case "changed":
      return answer(200, { changed: true });
    case "unauthorized":
      return unauthorized();
    case "password_mode_only":
      return answer(403, { error: "password_mode_only" });
    case "wrong_current":
      return answer(403, { error: "password_refused" });
    case "factor_required":
      return answer(403, { error: "password_factor_required" });
    case "factor_refused":
      return answer(403, { error: "password_factor_refused" });
    case "refused":
      return answer(400, { error: "password_invalid", reason: result.reason });
    case "busy":
      return answer(503, { error: "password_busy" }, { "retry-after": "2" });
    default: {
      const unhandled: never = result;
      return unhandled;
    }
  }
}
