import type { PortalRuntime } from "../flows/context";
import { identifyAccount, verifyPasswordStep } from "../flows/password-sign-in";
import { authenticate, readBearer } from "../flows/session";
import { checkPasswordFactor } from "../flows/totp";
import { sourceBucket } from "../security/client-ip";
import type { PortalRequest, PortalResponse, PortalRoute } from "../server";
import { jsonResponse, limit, readJson, requestContext } from "./support";

export function stepUpRoutes(runtime: PortalRuntime): readonly PortalRoute[] {
  if (runtime.config.signInMode !== "password") return [];
  return [{ method: "POST", path: "/auth/step-up", handle: (request) => stepUp(runtime, request) }];
}

async function stepUp(runtime: PortalRuntime, request: PortalRequest): Promise<PortalResponse> {
  const context = requestContext(runtime, request);
  const authenticated = authenticate(runtime, readBearer(request.headers));
  if (!authenticated.ok) return jsonResponse(401, { error: "step_up_refused" });
  const body = readJson(request);
  if (!body.ok) return jsonResponse(400, { error: "step_up_invalid" });
  const { action, password, totp } = body.fields;
  if (
    (action !== "gateway_key_change" && action !== "gateway_key_delete" && action !== "data_reset") ||
    !(
      (typeof password === "string" && password.length > 0 && password.length <= 800 && totp === undefined) ||
      (typeof totp === "string" && /^\d{6}$/.test(totp) && password === undefined)
    )
  ) return jsonResponse(400, { error: "step_up_invalid" });

  const { claims } = authenticated;
  const source = sourceBucket(context.ip);
  const allowed = limit([runtime.limiters.passwordAttemptIdentifier, `step-up|${claims.tid}|${claims.sub}|${source}`]);
  if (!allowed.ok) return jsonResponse(429, { error: "step_up_rate_limited" });
  const liveUser = () => runtime.store.tx(claims.tid, async (ops) => {
    const session = await ops.sessions.findById(claims.sid);
    if (!session || session.userId !== claims.sub || session.orgId !== claims.oid || session.deviceId !== claims.did ||
      session.revokedAt !== null || Date.parse(session.absoluteExpiresAt) <= runtime.clock.now().getTime()) return null;
    if (await ops.loginPrecheck({ userId: claims.sub, deviceId: claims.did, sessionId: claims.sid }) !== "ok") return null;
    if ((await ops.credentials.findByUserId(claims.sub))?.mustChange !== false) return null;
    const user = await ops.users.findById(claims.sub);
    if (!user || user.orgId !== claims.oid || user.status !== "active") return null;
    if (user.role !== "owner" && (action === "data_reset" || user.role !== "admin")) return null;
    return user;
  });
  const user = await liveUser();
  if (!user) return jsonResponse(401, { error: "step_up_refused" });

  let verified: boolean;
  if (typeof password === "string") {
    const permit = runtime.passwords.admit();
    if (!permit) return jsonResponse(503, { error: "step_up_busy" });
    try {
      const found = await identifyAccount(runtime, { identifier: user.email, requiredTenantId: user.tenantId });
      if (found?.account.user.id !== user.id) return jsonResponse(401, { error: "step_up_refused" });
      const proof = await verifyPasswordStep(runtime, found, password, context.ip, source, context.userAgent);
      verified = proof.kind === "verified" && !proof.credential.mustChange;
    } finally {
      permit.release();
    }
  } else {
    verified = await checkPasswordFactor(runtime, user, {
      code: totp as string,
      ip: context.ip,
      userAgent: context.userAgent,
      stepUp: true,
    }) === "proved";
  }
  if (!verified || !(await liveUser())) return jsonResponse(401, { error: "step_up_refused" });
  return jsonResponse(200, { action });
}
