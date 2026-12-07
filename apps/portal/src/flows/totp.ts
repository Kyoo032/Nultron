import { timingSafeEqual } from "node:crypto";
import { encodeQrMatrix } from "../security/qr";
import {
  formatSetupKey,
  newRecoveryCodes,
  newTotpSecret,
  openTotp,
  recoveryCodeDigest,
  sealTotp,
  totpOtpAuthUri,
  totpSetupKey,
  verifyTotp,
} from "../security/totp";
import type { AccessClaims } from "../jwt/sign";
import type { PortalOps, User } from "../store/types";
import type { StoredTotp } from "../store/postgres/totp";
import type { PortalRuntime } from "./context";
import { mustChangePasswordFirst, revokeWebSessions, ssoStandsInForChange } from "./web-session";

const SETUP_TTL_MS = 10 * 60_000;
const LOCK_MS = 15 * 60_000;
const MAX_FAILURES = 5;

export type FactorResult =
  | { kind: "factor_required" }
  | { kind: "factor_invalid" }
  | { kind: "factor_disable_forbidden" }
  | { kind: "factor_setup"; setupKey: string; otpauthUri: string; qrModules: readonly string[] }
  | { kind: "factor_enrolled"; recoveryCodes: readonly string[] };

export type FactorInput = {
  readonly code: string;
  readonly action?: "enroll" | "disable";
  readonly ip: string | null;
  readonly userAgent: string | null;
} & ({ readonly stepUp: true } | { readonly stepUp?: never; readonly passwordHash: Buffer });

function encodeQrSafe(otpauthUri: string): readonly string[] {
  try {
    return encodeQrMatrix(otpauthUri);
  } catch (error) {
    if (error instanceof RangeError) {
      return Object.freeze([]);
    }
    throw error;
  }
}

function setupFactor(user: User, seed: Buffer): Extract<FactorResult, { kind: "factor_setup" }> {
  const setupKey = totpSetupKey(seed);
  const otpauthUri = totpOtpAuthUri("Nultron", user.email, setupKey);
  return { kind: "factor_setup", setupKey, otpauthUri, qrModules: encodeQrSafe(otpauthUri) };
}

export function requiresTotp(runtime: PortalRuntime, user: User): boolean {
  const policy = runtime.config.mfaRequired;
  return (
    ((policy === "owners" || policy === "administrators") && user.role === "owner") ||
    (policy === "administrators" && user.role === "admin")
  );
}

function recoveryIndex(digests: readonly string[], code: string): number {
  const digest = recoveryCodeDigest(code);
  if (!digest) return -1;
  const actual = Buffer.from(digest);
  return digests.findIndex((candidate) => candidate.length === actual.length && timingSafeEqual(Buffer.from(candidate), actual));
}

function audit(ops: PortalOps, user: User, action: string, input: { readonly ip: string | null; readonly userAgent: string | null }) {
  return ops.audit.append({
    tenantId: user.tenantId,
    orgId: user.orgId,
    actorKind: action === "mfa.failed" ? "system" : "user",
    actorUserId: action === "mfa.failed" ? undefined : user.id,
    action,
    targetKind: "user",
    targetId: user.id,
    ip: input.ip,
    userAgent: input.userAgent,
  });
}

export async function checkPasswordFactor(
  runtime: PortalRuntime,
  user: User,
  input: FactorInput,
): Promise<FactorResult | "proved" | null> {
  return runtime.store.tx(user.tenantId, async (ops) => {
    if (!input.stepUp && !(await ops.credentials.matchesStoredHash(user.id, input.passwordHash, true))) {
      return { kind: "factor_invalid" };
    }
    const current = (await ops.totp.get(user.id, true)) ?? EMPTY_TOTP;
    const now = runtime.clock.now().getTime();
    const required = requiresTotp(runtime, user);
    const active = current.sealed !== null && current.pendingUntil === null;
    if (input.stepUp && !active) return { kind: "factor_invalid" };
    if (input.action === "disable" && required) return { kind: "factor_disable_forbidden" };
    if (!active && !required && input.action !== "enroll") return null;
    if (current.lockedUntil && current.lockedUntil.getTime() > now) {
      runtime.log.warn("portal_mfa_auth_refused", {
        outcome: "locked",
        ip: input.ip,
        userAgent: input.userAgent,
        at: runtime.clock.now().toISOString(),
      });
      return { kind: "factor_invalid" };
    }

    if (!active && runtime.keys.ephemeral) {
      runtime.log.warn("portal_mfa_enrollment_requires_signing_key");
      return { kind: "factor_invalid" };
    }
    if (!active && (!current.sealed || !current.pendingUntil || current.pendingUntil.getTime() <= now)) {
      const seed = newTotpSecret();
      await ops.totp.put(user.id, {
        sealed: sealTotp(seed, runtime.keys.current, user.tenantId, user.id),
        pendingUntil: new Date(now + SETUP_TTL_MS),
        lastCounter: -1,
        recoveryDigests: [],
        failures: 0,
        lockedUntil: null,
      });
      return setupFactor(user, seed);
    }
    const seed = current.sealed && openTotp(current.sealed, runtime.keys, user.tenantId, user.id);
    if (!seed) {
      await audit(ops, user, "mfa.failed", input);
      return { kind: "factor_invalid" };
    }
    if (!input.code) {
      return active ? { kind: "factor_required" } : setupFactor(user, seed);
    }
    const counter = verifyTotp(seed, input.code, now, current.lastCounter);
    const recovery = active && !input.stepUp ? recoveryIndex(current.recoveryDigests, input.code) : -1;
    if (counter === null && recovery < 0) {
      const failures = (current.lockedUntil ? 0 : current.failures) + 1;
      await ops.totp.put(user.id, {
        ...current,
        failures,
        lockedUntil: failures >= MAX_FAILURES ? new Date(now + LOCK_MS) : null,
      });
      await audit(ops, user, "mfa.failed", input);
      return { kind: "factor_invalid" };
    }

    const revoke = async () => {
      await ops.sessions.revokeAllForUser(user.id, "session_revoked");
      await revokeWebSessions(ops, { tenantId: user.tenantId, orgId: user.orgId, userId: user.id, ip: input.ip });
    };
    if (!active && counter !== null) {
      const recoveryCodes = newRecoveryCodes();
      await ops.totp.put(user.id, {
        ...current,
        pendingUntil: null,
        lastCounter: counter,
        recoveryDigests: recoveryCodes.flatMap((code) => recoveryCodeDigest(code) ?? []),
        failures: 0,
        lockedUntil: null,
      });
      await revoke();
      await audit(ops, user, "mfa.enrolled", input);
      return { kind: "factor_enrolled", recoveryCodes };
    }
    const disable = input.action === "disable";
    await ops.totp.put(user.id, {
      ...current,
      sealed: disable ? null : sealTotp(seed, runtime.keys.current, user.tenantId, user.id),
      lastCounter: disable ? -1 : (counter ?? current.lastCounter),
      recoveryDigests: disable ? [] : current.recoveryDigests.filter((_, index) => index !== recovery),
      failures: 0,
      lockedUntil: null,
    });
    if (disable) {
      await revoke();
      await audit(ops, user, "mfa.disabled", input);
    } else if (recovery >= 0) {
      await audit(ops, user, "mfa.recovered", input);
    }
    return disable ? null : "proved";
  });
}


// ---------------------------------------------------------------------------
// Authenticated in-app management
// ---------------------------------------------------------------------------

const EMPTY_TOTP: StoredTotp = Object.freeze({
  sealed: null,
  pendingUntil: null,
  lastCounter: -1,
  recoveryDigests: Object.freeze([]),
  failures: 0,
  lockedUntil: null,
});

export interface MfaManageInput {
  readonly ip: string | null;
  readonly userAgent: string | null;
  /** The access-token session to keep alive while every other live session is revoked. */
  readonly sessionId: string;
}

function activeTotp(state: StoredTotp): boolean {
  return state.sealed !== null && state.pendingUntil === null;
}

function pendingTotp(state: StoredTotp, now: number): boolean {
  return state.sealed !== null && state.pendingUntil !== null && state.pendingUntil.getTime() > now;
}

async function readState(ops: PortalOps, userId: string, lock = false): Promise<StoredTotp> {
  return (await ops.totp.get(userId, lock)) ?? EMPTY_TOTP;
}

async function revokeOtherSessions(ops: PortalOps, user: User, input: MfaManageInput): Promise<void> {
  for (const other of await ops.sessions.listLiveForUser(user.id)) {
    if (other.id !== input.sessionId) {
      await ops.sessions.revoke(other.id, "session_revoked");
    }
  }
  await revokeWebSessions(ops, { tenantId: user.tenantId, orgId: user.orgId, userId: user.id, ip: input.ip });
}

export interface MfaStatusBody {
  readonly enabled: boolean;
  readonly required: boolean;
  readonly canEnroll: boolean;
  readonly pending: boolean;
  readonly signInMode: "code" | "password";
  readonly recoveryCodesRemaining: number;
}

export async function liveMfaUserInTx(
  runtime: PortalRuntime,
  ops: PortalOps,
  claims: AccessClaims,
): Promise<User | null> {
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
  if ((await mustChangePasswordFirst(runtime, ops, user.id)) && !(await ssoStandsInForChange(ops, user))) {
    return null;
  }
  return user;
}

export async function liveMfaUser(runtime: PortalRuntime, claims: AccessClaims): Promise<User | null> {
  return runtime.store.tx(claims.tid, (ops) => liveMfaUserInTx(runtime, ops, claims));
}

export async function readMfaStatus(runtime: PortalRuntime, user: User): Promise<MfaStatusBody> {
  return runtime.store.tx(user.tenantId, async (ops) => {
    const current = await readState(ops, user.id);
    const enabled = activeTotp(current);
    const passwordSignIn = runtime.config.signInMode === "password";
    const canUsePassword =
      passwordSignIn &&
      (await ops.credentials.findByUserId(user.id)) !== null &&
      !(await ssoStandsInForChange(ops, user));
    return Object.freeze({
      enabled,
      required: requiresTotp(runtime, user),
      canEnroll: !enabled && !runtime.keys.ephemeral && canUsePassword,
      pending: pendingTotp(current, runtime.clock.now().getTime()),
      signInMode: runtime.config.signInMode,
      recoveryCodesRemaining: enabled ? current.recoveryDigests.length : 0,
    });
  });
}

export type MfaSetupResult =
  | {
      readonly kind: "setup";
      readonly setupKey: string;
      readonly formattedSetupKey: string;
      readonly otpauthUri: string;
      readonly issuer: string;
      readonly accountName: string;
      readonly qrModules: readonly string[];
      readonly expiresAt: string;
    }
  | { readonly kind: "already_enabled" }
  | { readonly kind: "password_mode_only" }
  | { readonly kind: "signing_key_required" }
  | { readonly kind: "password_changed" }
  | { readonly kind: "unauthorized" }
  | { readonly kind: "locked" };

export async function beginMfaSetup(
  runtime: PortalRuntime,
  user: User,
  passwordHash?: Buffer,
  claims?: AccessClaims,
): Promise<MfaSetupResult> {
  if (runtime.config.signInMode !== "password") {
    return { kind: "password_mode_only" as const };
  }
  return runtime.store.tx(user.tenantId, async (ops) => {
    const freshUser = claims ? await liveMfaUserInTx(runtime, ops, claims) : user;
    if (!freshUser || freshUser.id !== user.id) {
      return { kind: "unauthorized" as const };
    }
    if (await ssoStandsInForChange(ops, freshUser)) {
      return { kind: "password_mode_only" as const };
    }
    if (!passwordHash || !(await ops.credentials.matchesStoredHash(freshUser.id, passwordHash, true))) {
      return { kind: "password_changed" as const };
    }
    const current = await readState(ops, freshUser.id, true);
    if (activeTotp(current)) {
      return { kind: "already_enabled" as const };
    }
    if (isLocked(current, runtime.clock.now().getTime())) {
      return { kind: "locked" as const };
    }
    if (runtime.keys.ephemeral) {
      return { kind: "signing_key_required" as const };
    }
    const now = runtime.clock.now().getTime();
    const seed = newTotpSecret();
    const expiresAt = new Date(now + SETUP_TTL_MS);
    const lockExpired = current.lockedUntil !== null && current.lockedUntil.getTime() <= now;
    await ops.totp.put(freshUser.id, {
      sealed: sealTotp(seed, runtime.keys.current, freshUser.tenantId, freshUser.id),
      pendingUntil: expiresAt,
      lastCounter: -1,
      recoveryDigests: [],
      failures: lockExpired ? 0 : current.failures,
      lockedUntil: lockExpired ? null : current.lockedUntil,
    });
    const factor = setupFactor(freshUser, seed);
    return {
      kind: "setup" as const,
      setupKey: factor.setupKey,
      formattedSetupKey: formatSetupKey(factor.setupKey),
      otpauthUri: factor.otpauthUri,
      issuer: "Nultron",
      accountName: freshUser.email,
      qrModules: factor.qrModules,
      expiresAt: expiresAt.toISOString(),
    };
  });
}

async function recordMfaFailure(
  ops: PortalOps,
  user: User,
  current: StoredTotp,
  input: MfaManageInput,
  now: number,
): Promise<boolean> {
  const failures = (current.lockedUntil ? 0 : current.failures) + 1;
  const lockedUntil = failures >= MAX_FAILURES ? new Date(now + LOCK_MS) : null;
  await ops.totp.put(user.id, { ...current, failures, lockedUntil });
  await audit(ops, user, "mfa.failed", input);
  return lockedUntil !== null;
}

function isLocked(current: StoredTotp, now: number): boolean {
  return current.lockedUntil !== null && current.lockedUntil.getTime() > now;
}

export type MfaConfirmResult =
  | { readonly kind: "confirmed"; readonly recoveryCodes: readonly string[] }
  | { readonly kind: "already_enabled" }
  | { readonly kind: "setup_expired" }
  | { readonly kind: "unauthorized" }
  | { readonly kind: "locked" }
  | { readonly kind: "refused"; readonly locked: boolean };

export async function confirmMfaSetup(
  runtime: PortalRuntime,
  user: User,
  code: string,
  input: MfaManageInput,
  claims?: AccessClaims,
): Promise<MfaConfirmResult> {
  return runtime.store.tx(user.tenantId, async (ops) => {
    const freshUser = claims ? await liveMfaUserInTx(runtime, ops, claims) : user;
    if (!freshUser || freshUser.id !== user.id) {
      return { kind: "unauthorized" as const };
    }
    const current = await readState(ops, freshUser.id, true);
    if (activeTotp(current)) {
      return { kind: "already_enabled" as const };
    }
    const now = runtime.clock.now().getTime();
    if (!current.sealed || current.pendingUntil === null || current.pendingUntil.getTime() <= now) {
      return { kind: "setup_expired" as const };
    }
    if (isLocked(current, now)) {
      return { kind: "locked" as const };
    }
    const seed = openTotp(current.sealed, runtime.keys, freshUser.tenantId, freshUser.id);
    const counter = seed ? verifyTotp(seed, code, now, current.lastCounter) : null;
    if (counter === null) {
      return { kind: "refused" as const, locked: await recordMfaFailure(ops, freshUser, current, input, now) };
    }

    const recoveryCodes = newRecoveryCodes();
    await ops.totp.put(freshUser.id, {
      ...current,
      pendingUntil: null,
      lastCounter: counter,
      recoveryDigests: recoveryCodes.flatMap((value) => recoveryCodeDigest(value) ?? []),
      failures: 0,
      lockedUntil: null,
    });
    await revokeOtherSessions(ops, freshUser, input);
    await audit(ops, freshUser, "mfa.enrolled", input);
    return { kind: "confirmed" as const, recoveryCodes };
  });
}

export type MfaDisableResult =
  | { readonly kind: "disabled" }
  | { readonly kind: "required" }
  | { readonly kind: "not_enabled" }
  | { readonly kind: "password_changed" }
  | { readonly kind: "unauthorized" }
  | { readonly kind: "locked" }
  | { readonly kind: "refused"; readonly locked: boolean };

export async function disableMfa(
  runtime: PortalRuntime,
  user: User,
  code: string,
  input: MfaManageInput,
  passwordHash?: Buffer,
  claims?: AccessClaims,
): Promise<MfaDisableResult> {
  return runtime.store.tx(user.tenantId, async (ops) => {
    const freshUser = claims ? await liveMfaUserInTx(runtime, ops, claims) : user;
    if (!freshUser || freshUser.id !== user.id) {
      return { kind: "unauthorized" as const };
    }
    if (requiresTotp(runtime, freshUser)) {
      return { kind: "required" as const };
    }
    if (passwordHash && !(await ops.credentials.matchesStoredHash(freshUser.id, passwordHash, true))) {
      return { kind: "password_changed" as const };
    }
    const current = await readState(ops, freshUser.id, true);
    if (!activeTotp(current)) {
      return { kind: "not_enabled" as const };
    }
    const now = runtime.clock.now().getTime();
    if (isLocked(current, now)) {
      return { kind: "locked" as const };
    }
    const seed = current.sealed ? openTotp(current.sealed, runtime.keys, freshUser.tenantId, freshUser.id) : null;
    const counter = seed ? verifyTotp(seed, code, now, current.lastCounter) : null;
    const recovery = recoveryIndex(current.recoveryDigests, code);
    if (counter === null && recovery < 0) {
      return { kind: "refused" as const, locked: await recordMfaFailure(ops, freshUser, current, input, now) };
    }

    await ops.totp.put(freshUser.id, {
      sealed: null,
      pendingUntil: null,
      lastCounter: -1,
      recoveryDigests: [],
      failures: 0,
      lockedUntil: null,
    });
    await revokeOtherSessions(ops, freshUser, input);
    if (recovery >= 0) {
      await audit(ops, freshUser, "mfa.recovered", input);
    }
    await audit(ops, freshUser, "mfa.disabled", input);
    return { kind: "disabled" as const };
  });
}

export async function cancelMfaSetup(
  runtime: PortalRuntime,
  user: User,
  claims?: AccessClaims,
): Promise<"cancelled" | "unauthorized"> {
  return runtime.store.tx(user.tenantId, async (ops) => {
    const freshUser = claims ? await liveMfaUserInTx(runtime, ops, claims) : user;
    if (!freshUser || freshUser.id !== user.id) {
      return "unauthorized" as const;
    }
    const current = await readState(ops, freshUser.id, true);
    if (current.pendingUntil === null) {
      return "cancelled" as const;
    }
    await ops.totp.put(freshUser.id, {
      ...current,
      sealed: null,
      pendingUntil: null,
      lastCounter: -1,
      recoveryDigests: [],
    });
    return "cancelled" as const;
  });
}
