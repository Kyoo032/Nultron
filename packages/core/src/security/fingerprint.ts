import { createHash, createHmac } from "node:crypto";

/**
 * Short, non-secret handle for a saved key. SHA-256 of the trimmed secret,
 * then `sha256:` plus the first 12 hex chars. Empty / whitespace → "".
 * Used for internal per-endpoint slot-tag isolation; wire responses use
 * `saltedKeyFingerprint` below.
 */
export function keyFingerprint(secret: string): string {
  const trimmed = secret.trim();
  if (!trimmed) {
    return "";
  }
  const hex = createHash("sha256").update(trimmed, "utf8").digest("hex");
  return `sha256:${hex.slice(0, 12)}`;
}

/** `keyFingerprint` or `null` when the secret is missing or blank. */
export function keyFingerprintOrNull(secret: string | undefined): string | null {
  if (typeof secret !== "string") {
    return null;
  }
  return keyFingerprint(secret) || null;
}

/**
 * Keyed (salted) non-secret handle for a saved key, safe to return on the wire (SEC-13).
 * Emits `key:<hexChars hex>` via `HMAC-SHA256(hmacKey, "nultron-key-fp-v1:" + trimmed)`.
 * Empty / whitespace → "".
 */
export function saltedKeyFingerprint(
  secret: string,
  hmacKey: Buffer | Uint8Array | string,
  hexChars = 8,
): string {
  const trimmed = secret.trim();
  if (!trimmed) {
    return "";
  }
  const width = Math.max(1, Math.min(64, Math.trunc(hexChars)));
  const hex = createHmac("sha256", hmacKey).update(`nultron-key-fp-v1:${trimmed}`, "utf8").digest("hex");
  return `key:${hex.slice(0, width)}`;
}

/** `saltedKeyFingerprint` or `null` when the secret is missing or blank. */
export function saltedKeyFingerprintOrNull(
  secret: string | undefined,
  hmacKey: Buffer | Uint8Array | string,
  hexChars = 8,
): string | null {
  if (typeof secret !== "string") {
    return null;
  }
  return saltedKeyFingerprint(secret, hmacKey, hexChars) || null;
}
