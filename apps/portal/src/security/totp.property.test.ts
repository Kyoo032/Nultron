import { describe, expect, it } from "vitest";
import { resolveKeyring } from "../jwt/keys";
import {
  newRecoveryCodes,
  newTotpSecret,
  openMfaChallenge,
  openTotp,
  recoveryCodeDigest,
  sealMfaChallenge,
  sealTotp,
  totpCode,
  totpSetupKey,
  verifyTotp,
} from "./totp";

describe("TOTP and recovery material", () => {
  const secret = Buffer.from("12345678901234567890");

  it("matches the RFC 6238 SHA-1 vectors truncated to the six digits on the form", () => {
    for (const [seconds, code] of [[59, "287082"], [1111111109, "081804"], [1111111111, "050471"], [1234567890, "005924"], [2000000000, "279037"]] as const) {
      expect(totpCode(secret, Math.floor(seconds / 30))).toBe(code);
    }
    expect(totpSetupKey(secret)).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
  });

  it("accepts only the clock window and will not reuse any accepted counter", () => {
    for (let counter = 10; counter < 100; counter += 1) {
      const code = totpCode(secret, counter);
      expect(verifyTotp(secret, code, counter * 30_000, counter - 1)).toBe(counter);
      expect(verifyTotp(secret, code, counter * 30_000, counter + 1)).toBeNull();
    }
    expect(verifyTotp(secret, totpCode(secret, 100), 90 * 30_000, -1)).toBeNull();
  });

  it("binds an authenticated envelope to the tenant and user and rejects tampering", () => {
    const keys = resolveKeyring({ production: false, signingKey: Buffer.alloc(32, 1) });
    const key = newTotpSecret();
    const boxed = sealTotp(key, keys.current, "tenant", "person");
    expect(openTotp(boxed, keys, "tenant", "person")).toEqual(key);
    expect(openTotp(boxed, keys, "other", "person")).toBeNull();
    expect(openTotp(boxed, keys, "tenant", "other")).toBeNull();
    expect(openTotp(boxed, keys, "tenant", "person-other")).toBeNull();
    expect(openTotp(boxed + "aa", keys, "tenant", "person")).toBeNull();
  });

  it("generates distinct high-entropy recovery values that are never their stored digest", () => {
    const codes = newRecoveryCodes();
    expect(new Set(codes).size).toBe(8);
    for (const code of codes) {
      expect(recoveryCodeDigest(code)).toMatch(/^[a-f0-9]{64}$/);
      expect(recoveryCodeDigest(code.toUpperCase().replaceAll("-", ""))).toBe(recoveryCodeDigest(code));
    }
    expect(recoveryCodeDigest("123456")).toBeNull();
  });

  it("accepts spaced six-digit codes without accepting non-digit garbage", () => {
    const code = totpCode(secret, 42);
    expect(verifyTotp(secret, `${code.slice(0, 3)} ${code.slice(3)}`, 42 * 30_000, -1)).toBe(42);
    expect(verifyTotp(secret, `${code.slice(0, 3)}-${code.slice(3)}`, 42 * 30_000, -1)).toBeNull();
  });

  it("binds MFA sign-in challenges to their OAuth flow, signing keyring, and expiry", () => {
    const keys = resolveKeyring({ production: false, signingKey: Buffer.alloc(32, 7) });
    const otherKeys = resolveKeyring({ production: false, signingKey: Buffer.alloc(32, 9) });
    const payload = {
      tenantId: "tenant-1",
      userId: "user-nultron",
      identifier: "nultron",
      passwordHash: Buffer.from("0123456789abcdef0123456789abcdef", "hex"),
      sessionVersion: 1,
      expiresAt: 1_700_000_300_000,
    };
    const binding = JSON.stringify(["/authorize/password", "tenant-1", [["client_id", "c1"], ["state", "s1"]]]);
    const otherBinding = JSON.stringify(["/authorize/password", "tenant-1", [["client_id", "c1"], ["state", "s2"]]]);

    const token = sealMfaChallenge(payload, keys.current, binding);
    expect(openMfaChallenge(token, keys, binding, 1_700_000_000_000)).toEqual(payload);
    expect(openMfaChallenge(token, keys, otherBinding, 1_700_000_000_000)).toBeNull();
    expect(openMfaChallenge(token, otherKeys, binding, 1_700_000_000_000)).toBeNull();
    expect(openMfaChallenge(token, keys, binding, payload.expiresAt)).toBeNull();
    expect(openMfaChallenge(token, keys, binding, payload.expiresAt + 1)).toBeNull();
    expect(openMfaChallenge(`${token.slice(0, -2)}AA`, keys, binding, 1_700_000_000_000)).toBeNull();
  });
});
