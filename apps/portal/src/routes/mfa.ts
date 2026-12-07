import type { PortalRuntime } from "../flows/context";
import { identifyAccount, verifyPasswordStep } from "../flows/password-sign-in";
import { authenticate, readBearer } from "../flows/session";
import {
  beginMfaSetup,
  cancelMfaSetup,
  confirmMfaSetup,
  disableMfa,
  readMfaStatus,
  type MfaManageInput,
} from "../flows/totp";
import type { AccessClaims } from "../jwt/sign";
import { sourceBucket } from "../security/client-ip";
import type { PortalRequest, PortalResponse, PortalRoute } from "../server";
import type { User } from "../store/types";
import { jsonResponse, limit, readJson, requestContext, type RequestContext } from "./support";

const NO_STORE = Object.freeze({ "cache-control": "no-store" });

function mfaJson(status: number, json: unknown, headers: Readonly<Record<string, string>> = {}): PortalResponse {
  return jsonResponse(status, json, { ...NO_STORE, ...headers });
}

function invalid(): PortalResponse {
  return mfaJson(400, { error: "mfa_invalid" });
}

function refused(): PortalResponse {
  return mfaJson(401, { error: "mfa_refused" });
}

function limited(retryAfter = 0): PortalResponse {
  return mfaJson(429, { error: "mfa_rate_limited" }, retryAfter > 0 ? { "retry-after": String(retryAfter) } : {});
}

export function mfaRoutes(runtime: PortalRuntime): readonly PortalRoute[] {
  return Object.freeze([
    { method: "GET", path: "/auth/mfa", handle: (request) => status(runtime, request) },
    { method: "POST", path: "/auth/mfa/setup", handle: (request) => setup(runtime, request) },
    { method: "POST", path: "/auth/mfa/confirm", handle: (request) => confirm(runtime, request) },
    { method: "POST", path: "/auth/mfa/disable", handle: (request) => disable(runtime, request) },
    { method: "POST", path: "/auth/mfa/cancel", handle: (request) => cancel(runtime, request) },
  ]);
}

async function liveUser(runtime: PortalRuntime, claims: AccessClaims): Promise<User | null> {
  return runtime.store.tx(claims.tid, async (ops) => {
    const session = await ops.sessions.findById(claims.sid);
    if (
      !session ||
      session.userId !== claims.sub ||
      session.orgId !== claims.oid ||
      session.deviceId !== claims.did ||
      session.revokedAt !== null ||
      Date.parse(session.absoluteExpiresAt) <= runtime.clock.now().getTime()
    ) {
      return null;
    }
    if ((await ops.loginPrecheck({ userId: claims.sub, deviceId: claims.did, sessionId: claims.sid })) !== "ok") {
      return null;
    }
    const user = await ops.users.findById(claims.sub);
    if (!user || user.orgId !== claims.oid || user.status !== "active") {
      return null;
    }
    if (runtime.config.signInMode === "password" && (await ops.credentials.findByUserId(claims.sub))?.mustChange !== false) {
      return null;
    }
    return user;
  });
}

async function authenticatedUser(
  runtime: PortalRuntime,
  request: PortalRequest,
): Promise<{ readonly claims: AccessClaims; readonly user: User } | null> {
  const authenticated = authenticate(runtime, readBearer(request.headers));
  if (!authenticated.ok) {
    return null;
  }
  const user = await liveUser(runtime, authenticated.claims);
  return user ? { claims: authenticated.claims, user } : null;
}

function inputFor(context: RequestContext, claims: AccessClaims): MfaManageInput {
  return { ip: context.ip, userAgent: context.userAgent, sessionId: claims.sid };
}

function mfaBudget(runtime: PortalRuntime, claims: AccessClaims, source: string) {
  return limit([runtime.limiters.passwordAttemptIdentifier, `mfa|${claims.tid}|${claims.sub}|${source}`]);
}

async function provePassword(
  runtime: PortalRuntime,
  context: RequestContext,
  user: User,
  password: string,
  source: string,
): Promise<{ readonly kind: "ok"; readonly passwordHash: Buffer } | { readonly kind: "busy" | "refused" }> {
  const permit = runtime.passwords.admit();
  if (!permit) {
    return { kind: "busy" };
  }
  try {
    const found = await identifyAccount(runtime, { identifier: user.email, requiredTenantId: user.tenantId });
    if (found?.account.user.id !== user.id) {
      return { kind: "refused" };
    }
    const proof = await verifyPasswordStep(runtime, found, password, context.ip, source, context.userAgent);
    return proof.kind === "verified" && !proof.credential.mustChange
      ? { kind: "ok", passwordHash: proof.currentHash }
      : { kind: "refused" };
  } finally {
    permit.release();
  }
}

function passwordFieldValid(fields: Readonly<Record<string, unknown>>, required: boolean): boolean {
  const password = fields.password;
  if (required) {
    return typeof password === "string" && password !== "" && password.length <= 800;
  }
  return password === undefined || (typeof password === "string" && password !== "" && password.length <= 800);
}

async function status(runtime: PortalRuntime, request: PortalRequest): Promise<PortalResponse> {
  const authenticated = await authenticatedUser(runtime, request);
  if (!authenticated) {
    return refused();
  }
  return mfaJson(200, await readMfaStatus(runtime, authenticated.user));
}

async function setup(runtime: PortalRuntime, request: PortalRequest): Promise<PortalResponse> {
  const context = requestContext(runtime, request);
  const token = authenticate(runtime, readBearer(request.headers));
  if (!token.ok) {
    return refused();
  }
  const body = readJson(request);
  if (!body.ok) {
    return invalid();
  }
  const passwordMode = runtime.config.signInMode === "password";
  if (!passwordFieldValid(body.fields, passwordMode)) {
    return invalid();
  }
  const source = sourceBucket(context.ip);
  const budget = mfaBudget(runtime, token.claims, source);
  if (!budget.ok) {
    return limited(budget.retryAfter);
  }
  const user = await liveUser(runtime, token.claims);
  if (!user) {
    return refused();
  }
  let passwordHash: Buffer | undefined;
  if (passwordMode) {
    const proof = await provePassword(runtime, context, user, body.fields.password as string, source);
    if (proof.kind === "busy") {
      return mfaJson(503, { error: "mfa_busy" });
    }
    if (proof.kind !== "ok") {
      return refused();
    }
    passwordHash = proof.passwordHash;
  }

  const result = await beginMfaSetup(runtime, user, passwordHash);
  if (result.kind === "already_enabled") {
    return mfaJson(409, { error: "mfa_already_enabled" });
  }
  if (result.kind === "signing_key_required") {
    return mfaJson(400, { error: "mfa_signing_key_required" });
  }
  if (result.kind === "password_changed") {
    return refused();
  }
  if (result.kind === "locked") {
    return limited();
  }
  return mfaJson(200, {
    setupKey: result.setupKey,
    formattedSetupKey: result.formattedSetupKey,
    otpauthUri: result.otpauthUri,
    issuer: result.issuer,
    accountName: result.accountName,
    qrModules: result.qrModules,
    expiresAt: result.expiresAt,
  });
}

async function confirm(runtime: PortalRuntime, request: PortalRequest): Promise<PortalResponse> {
  const context = requestContext(runtime, request);
  const token = authenticate(runtime, readBearer(request.headers));
  if (!token.ok) {
    return refused();
  }
  const body = readJson(request);
  const rawCode = body.ok ? body.fields.code : null;
  const code = typeof rawCode === "string" ? rawCode.replace(/\s+/g, "") : null;
  if (!body.ok || code === null || !/^\d{6}$/.test(code)) {
    return invalid();
  }
  const source = sourceBucket(context.ip);
  const budget = mfaBudget(runtime, token.claims, source);
  if (!budget.ok) {
    return limited(budget.retryAfter);
  }
  const user = await liveUser(runtime, token.claims);
  if (!user) {
    return refused();
  }

  const result = await confirmMfaSetup(runtime, user, code, inputFor(context, token.claims));
  if (result.kind === "confirmed") {
    return mfaJson(200, {
      enabled: true,
      recoveryCodes: result.recoveryCodes,
      recoveryCodesRemaining: result.recoveryCodes.length,
    });
  }
  if (result.kind === "already_enabled") {
    return mfaJson(409, { error: "mfa_already_enabled" });
  }
  if (result.kind === "setup_expired") {
    return mfaJson(400, { error: "mfa_setup_expired" });
  }
  if (result.kind === "locked" || result.locked) {
    return limited();
  }
  return refused();
}

async function disable(runtime: PortalRuntime, request: PortalRequest): Promise<PortalResponse> {
  const context = requestContext(runtime, request);
  const token = authenticate(runtime, readBearer(request.headers));
  if (!token.ok) {
    return refused();
  }
  const body = readJson(request);
  const code = body.ok ? body.fields.code : null;
  const passwordMode = runtime.config.signInMode === "password";
  if (!body.ok || typeof code !== "string" || code === "" || code.length > 64 || !passwordFieldValid(body.fields, passwordMode)) {
    return invalid();
  }
  const source = sourceBucket(context.ip);
  const budget = mfaBudget(runtime, token.claims, source);
  if (!budget.ok) {
    return limited(budget.retryAfter);
  }
  const user = await liveUser(runtime, token.claims);
  if (!user) {
    return refused();
  }
  let passwordHash: Buffer | undefined;
  if (passwordMode) {
    const proof = await provePassword(runtime, context, user, body.fields.password as string, source);
    if (proof.kind === "busy") {
      return mfaJson(503, { error: "mfa_busy" });
    }
    if (proof.kind !== "ok") {
      return refused();
    }
    passwordHash = proof.passwordHash;
  }

  const result = await disableMfa(runtime, user, code, inputFor(context, token.claims), passwordHash);
  if (result.kind === "disabled") {
    return mfaJson(200, { enabled: false });
  }
  if (result.kind === "required") {
    return mfaJson(403, { error: "mfa_required" });
  }
  if (result.kind === "not_enabled") {
    return mfaJson(409, { error: "mfa_not_enabled" });
  }
  if (result.kind === "password_changed") {
    return refused();
  }
  if (result.kind === "locked" || result.locked) {
    return limited();
  }
  return refused();
}

async function cancel(runtime: PortalRuntime, request: PortalRequest): Promise<PortalResponse> {
  const authenticated = await authenticatedUser(runtime, request);
  if (!authenticated) {
    return refused();
  }
  await cancelMfaSetup(runtime, authenticated.user);
  return mfaJson(200, { cancelled: true });
}
