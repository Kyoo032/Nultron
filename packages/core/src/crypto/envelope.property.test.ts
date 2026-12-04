import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { decryptJson, encryptJson, type EncryptedEnvelope } from "./envelope";

function withoutNegativeZero(value: unknown): unknown {
  if (Object.is(value, -0)) {
    return 0;
  }
  if (Array.isArray(value)) {
    return value.map(withoutNegativeZero);
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withoutNegativeZero(item)]));
  }
  return value;
}

const jsonValue = fc.jsonValue().map(withoutNegativeZero);
const keyBytes = fc.uint8Array({ minLength: 32, maxLength: 32 }).map((bytes) => Buffer.from(bytes));
const optionalText = fc.option(fc.string(), { nil: undefined });

describe("AES-GCM envelope properties", () => {
  it("round-trips arbitrary JSON values, keys, optional AAD and key ids", () => {
    fc.assert(
      fc.property(jsonValue, keyBytes, optionalText, optionalText, (value, key, aad, kid) => {
        const envelope = encryptJson(value, key, { aad, kid });
        expect(decryptJson(envelope, key, { aad })).toEqual(value);
      }),
      { numRuns: 50 },
    );
  });

  it("rejects every truncated or overlong auth tag length from 0 through 32 except 16", () => {
    fc.assert(
      fc.property(jsonValue, keyBytes, (value, key) => {
        const envelope = encryptJson(value, key);
        for (let length = 0; length <= 32; length += 1) {
          if (length === 16) {
            continue;
          }
          const tampered: EncryptedEnvelope = { ...envelope, tag: Buffer.alloc(length, 1).toString("base64") };
          expect(() => decryptJson(tampered, key)).toThrow(/auth tag length/);
        }
      }),
      { numRuns: 20 },
    );
  });

  it("rejects every IV length from 0 through 32 except the 96-bit length 12", () => {
    fc.assert(
      fc.property(jsonValue, keyBytes, (value, key) => {
        const envelope = encryptJson(value, key);
        for (let length = 0; length <= 32; length += 1) {
          if (length === 12) {
            continue;
          }
          const tampered: EncryptedEnvelope = { ...envelope, n: Buffer.alloc(length, 1).toString("base64") };
          expect(() => decryptJson(tampered, key)).toThrow(/IV length/);
        }
      }),
      { numRuns: 20 },
    );
  });

  it("rejects any single-bit flip in the nonce, ciphertext or auth tag", () => {
    fc.assert(
      fc.property(
        jsonValue,
        keyBytes,
        fc.constantFrom("n", "ct", "tag"),
        fc.integer({ min: 0, max: 7 }),
        fc.nat(),
        (value, key, field, bit, position) => {
          const envelope = encryptJson(value, key);
          const bytes = Buffer.from(envelope[field], "base64");
          bytes[position % bytes.length] ^= 1 << bit;
          const tampered: EncryptedEnvelope = { ...envelope, [field]: bytes.toString("base64") };
          expect(() => decryptJson(tampered, key)).toThrow();
        },
      ),
      { numRuns: 50 },
    );
  });

  it("rejects any AAD mismatch", () => {
    const distinctText = fc
      .tuple(fc.string(), fc.string())
      .filter(([sealed, opened]) => sealed !== opened && sealed.length > 0 && opened.length > 0);
    fc.assert(
      fc.property(jsonValue, keyBytes, distinctText, (value, key, [sealedAad, openedAad]) => {
        const envelope = encryptJson(value, key, { aad: sealedAad });
        expect(() => decryptJson(envelope, key, { aad: openedAad })).toThrow();
        expect(() => decryptJson(envelope, key)).toThrow();
      }),
      { numRuns: 40 },
    );
  });
});
