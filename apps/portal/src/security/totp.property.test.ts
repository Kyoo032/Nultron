import { describe, expect, it } from "vitest";
import { resolveKeyring } from "../jwt/keys";
import { newRecoveryCodes, newTotpSecret, openTotp, recoveryCodeDigest, sealTotp, totpCode, totpSetupKey, verifyTotp } from "./totp";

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
});
