import { timingSafeEqual } from "node:crypto";
import {
  newRecoveryCodes,
  newTotpSecret,
  openTotp,
  recoveryCodeDigest,
  sealTotp,
  totpSetupKey,
  verifyTotp,
} from "../security/totp";
import type { PortalOps, User } from "../store/types";
import type { PortalRuntime } from "./context";
import { revokeWebSessions } from "./web-session";

const SETUP_TTL_MS = 10 * 60_000;
const LOCK_MS = 15 * 60_000;
const MAX_FAILURES = 5;

export type FactorResult =
  | { kind: "factor_required" }
  | { kind: "factor_invalid" }
  | { kind: "factor_disable_forbidden" }
  | { kind: "factor_setup"; setupKey: string }
  | { kind: "factor_enrolled"; recoveryCodes: readonly string[] };

export type FactorInput = {
  readonly code: string;
  readonly action?: "enroll" | "disable";
  readonly ip: string | null;
  readonly userAgent: string | null;
} & ({ readonly stepUp: true } | { readonly stepUp?: never; readonly passwordHash: Buffer });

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

function audit(ops: PortalOps, user: User, action: string, input: FactorInput) {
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
    const current = await ops.totp.get(user.id, true);
    if (!current) return { kind: "factor_invalid" };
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
      return { kind: "factor_setup", setupKey: totpSetupKey(seed) };
    }
    const seed = current.sealed && openTotp(current.sealed, runtime.keys, user.tenantId, user.id);
    if (!seed) {
      await audit(ops, user, "mfa.failed", input);
      return { kind: "factor_invalid" };
    }
    if (!input.code) {
      return active ? { kind: "factor_required" } : { kind: "factor_setup", setupKey: totpSetupKey(seed) };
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
