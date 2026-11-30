import { describe, expect, it } from "vitest";
import { createHash, createHmac } from "node:crypto";
import {
  keyFingerprint,
  keyFingerprintOrNull,
  saltedKeyFingerprint,
  saltedKeyFingerprintOrNull,
} from "./fingerprint";

function expectedFingerprint(secret: string): string {
  const hex = createHash("sha256").update(secret, "utf8").digest("hex");
  return `sha256:${hex.slice(0, 12)}`;
}

describe("keyFingerprint", () => {
  it("is deterministic — same input, same output", () => {
    expect(keyFingerprint("sk-test-key")).toBe(keyFingerprint("sk-test-key"));
    expect(keyFingerprint("sk-test-key")).toBe(expectedFingerprint("sk-test-key"));
  });

  it("formats as sha256: plus the first 12 hex chars", () => {
    const fp = keyFingerprint("sk-test-key");
    expect(fp).toMatch(/^sha256:[0-9a-f]{12}$/);
    expect(fp.startsWith("sha256:")).toBe(true);
    expect(fp.slice("sha256:".length)).toHaveLength(12);
  });

  it("trims before hashing so surrounding whitespace does not change the digest", () => {
    expect(keyFingerprint("  sk-test-key  ")).toBe(keyFingerprint("sk-test-key"));
  });

  it("returns different prefixes for different keys", () => {
    expect(keyFingerprint("sk-alpha")).not.toBe(keyFingerprint("sk-beta"));
  });

  it("returns an empty string for empty or whitespace-only input", () => {
    expect(keyFingerprint("")).toBe("");
    expect(keyFingerprint("   ")).toBe("");
    expect(keyFingerprint("\n\t")).toBe("");
  });
});

describe("keyFingerprintOrNull", () => {
  it("returns null when the secret is missing or blank", () => {
    expect(keyFingerprintOrNull(undefined)).toBeNull();
    expect(keyFingerprintOrNull("")).toBeNull();
    expect(keyFingerprintOrNull("  ")).toBeNull();
  });

  it("returns the same prefix as keyFingerprint when a secret is present", () => {
    expect(keyFingerprintOrNull("sk-test-key")).toBe(keyFingerprint("sk-test-key"));
  });
});

describe("saltedKeyFingerprint", () => {
  const KEY_A = Buffer.from("a".repeat(64), "hex");
  const KEY_B = Buffer.from("b".repeat(64), "hex");

  it("emits key:<8 hex> via HMAC-SHA256(hmacKey, 'nultron-key-fp-v1:' + trimmed)", () => {
    const expected = `key:${createHmac("sha256", KEY_A).update("nultron-key-fp-v1:sk-test-key", "utf8").digest("hex").slice(0, 8)}`;
    expect(saltedKeyFingerprint("sk-test-key", KEY_A)).toBe(expected);
    expect(saltedKeyFingerprint("  sk-test-key  ", KEY_A)).toBe(expected);
    expect(saltedKeyFingerprint("sk-test-key", KEY_A)).toMatch(/^key:[0-9a-f]{8}$/);
  });

  it("produces different handles for the same secret under different HMAC keys", () => {
    expect(saltedKeyFingerprint("sk-test-key", KEY_A)).not.toBe(saltedKeyFingerprint("sk-test-key", KEY_B));
  });

  it("supports custom hexChars and returns empty/null for blank secrets", () => {
    expect(saltedKeyFingerprint("sk-test-key", KEY_A, 12)).toMatch(/^key:[0-9a-f]{12}$/);
    expect(saltedKeyFingerprint("", KEY_A)).toBe("");
    expect(saltedKeyFingerprint("   ", KEY_A)).toBe("");
    expect(saltedKeyFingerprintOrNull(undefined, KEY_A)).toBeNull();
    expect(saltedKeyFingerprintOrNull("", KEY_A)).toBeNull();
    expect(saltedKeyFingerprintOrNull("sk-test-key", KEY_A)).toBe(saltedKeyFingerprint("sk-test-key", KEY_A));
  });
});
