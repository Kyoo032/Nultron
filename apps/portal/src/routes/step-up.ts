import type { PortalRuntime } from "../flows/context";
import { identifyAccount, verifyPasswordStep } from "../flows/password-sign-in";
import { authenticate, readBearer } from "../flows/session";
import { checkPasswordFactor } from "../flows/totp";
import { deliverLoginOtp } from "../otp/send";
import { verifyLoginOtp } from "../otp/verify";
import { sourceBucket } from "../security/client-ip";
import type { PortalRequest, PortalResponse, PortalRoute } from "../server";
import { jsonResponse, limit, readJson, requestContext } from "./support";

export function stepUpRoutes(runtime: PortalRuntime): readonly PortalRoute[] {
  return [{ method: "POST", path: "/auth/step-up", handle: (request) => stepUp(runtime, request) }];
}

async function stepUp(runtime: PortalRuntime, request: PortalRequest): Promise<PortalResponse> {
  const context = requestContext(runtime, request);
  const authenticated = authenticate(runtime, readBearer(request.headers));
  if (!authenticated.ok) return jsonResponse(401, { error: "step_up_refused" });
  const body = readJson(request);
  if (!body.ok) return jsonResponse(400, { error: "step_up_invalid" });
  const { action, password, totp, emailCode, sendCode } = body.fields;
  const passwordMode = runtime.config.signInMode === "password";
  const supplied = [password, totp, emailCode, sendCode].filter((value) => value !== undefined).length;
  if (
    (action !== "gateway_key_change" && action !== "gateway_key_delete" && action !== "data_reset") ||
    supplied !== 1 || !(
      (passwordMode && typeof password === "string" && password.length > 0 && password.length <= 800) ||
      (typeof totp === "string" && /^\d{6}$/.test(totp)) ||
      (!passwordMode && (sendCode === true || (typeof emailCode === "string" && /^\d{6}$/.test(emailCode))))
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
    if (passwordMode && (await ops.credentials.findByUserId(claims.sub))?.mustChange !== false) return null;
    const user = await ops.users.findById(claims.sub);
    if (!user || user.orgId !== claims.oid || user.status !== "active") return null;
    if (user.role !== "owner" && (action === "data_reset" || user.role !== "admin")) return null;
    return user;
  });
  const user = await liveUser();
  if (!user) return jsonResponse(401, { error: "step_up_refused" });

  if (sendCode === true || typeof emailCode === "string") {
    if (user.role !== "owner" && await runtime.store.tx(user.tenantId, async (ops) =>
      (await ops.orgs.findById(user.orgId))?.ssoRequired)) {
      return jsonResponse(403, { error: "step_up_refused" });
    }
    const hasTotp = () => runtime.store.tx(user.tenantId, async (ops) => {
      const factor = await ops.totp.get(user.id);
      return !!factor?.sealed && factor.pendingUntil === null;
    });
    if (await hasTotp()) return jsonResponse(403, { error: "step_up_totp_required" });
    const purpose = `step_up:${action}:${user.id}` as const;
    if (sendCode === true) {
      const budget = limit([runtime.limiters.otpSendIp, source]);
      if (!budget.ok) return jsonResponse(429, { error: "step_up_rate_limited" });
      const result = await deliverLoginOtp(runtime, {
        tenantId: user.tenantId, member: user, purpose, action, ip: context.ip, locale: context.locale,
      });
      if (result.kind === "sent" || result.kind === "already_sent") return jsonResponse(200, { sent: true });
      if (result.kind === "delivery_failed") return jsonResponse(503, { error: "step_up_delivery_failed" });
      return jsonResponse(429, { error: "step_up_rate_limited" }, { "retry-after": String(result.retryAfter) });
    }
    const proof = await verifyLoginOtp(runtime, {
      account: user, email: user.email, code: emailCode as string, purpose, ip: context.ip, userAgent: context.userAgent,
    });
    if (!proof.ok || !(await liveUser()) || await hasTotp()) return jsonResponse(401, { error: "step_up_refused" });
    return jsonResponse(200, { action });
  }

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
