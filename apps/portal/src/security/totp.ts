import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import type { Keyring, PortalKey } from "../jwt/keys";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const PERIOD_MS = 30_000;
const SECRET_BYTES = 20;

export function newTotpSecret(): Buffer {
  return randomBytes(SECRET_BYTES);
}

export function totpSetupKey(secret: Buffer): string {
  let out = "";
  let bits = 0;
  let pending = 0;
  for (const byte of secret) {
    pending = (pending << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(pending >>> bits) & 31];
    }
  }
  if (bits > 0) {
    out += ALPHABET[(pending << (5 - bits)) & 31];
  }
  return out;
}


export function formatSetupKey(setupKey: string): string {
  return setupKey.replace(/(.{4})(?=.)/g, "$1 ");
}

export function totpOtpAuthUri(issuer: string, accountName: string, setupKey: string): string {
  return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(accountName)}?secret=${setupKey}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

export function totpCode(secret: Buffer, counter: number): string {
  const frame = Buffer.alloc(8);
  frame.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac("sha1", secret).update(frame).digest();
  const truncated = mac.readUInt32BE(mac.readUInt8(mac.length - 1) & 15) & 0x7fff_ffff;
  return String(truncated % 1_000_000).padStart(6, "0");
}

export function verifyTotp(secret: Buffer, code: string, nowMs: number, lastCounter: number): number | null {
  const digits = code.replace(/\s+/g, "");
  if (!/^\d{6}$/.test(digits) || !Number.isSafeInteger(nowMs) || nowMs < 0) return null;
  const current = Math.floor(nowMs / PERIOD_MS);
  const proposed = Buffer.from(digits);
  let matched: number | null = null;
  for (const counter of [current - 1, current, current + 1]) {
    if (counter >= 0 && timingSafeEqual(proposed, Buffer.from(totpCode(secret, counter))) && counter > lastCounter) {
      matched = counter;
    }
  }
  return matched;
}

function wrappingKey(key: PortalKey, purpose = "portal-totp-v1"): Buffer {
  return Buffer.from(
    hkdfSync(
      "sha256",
      key.privateKey.export({ type: "pkcs8", format: "der" }),
      Buffer.alloc(0),
      purpose,
      32,
    ),
  );
}

function aad(tenantId: string, userId: string): Buffer {
  return Buffer.from(JSON.stringify(["portal-totp-v1", tenantId, userId]));
}

export function sealTotp(secret: Buffer, key: PortalKey, tenantId: string, userId: string): string {
  if (secret.length !== SECRET_BYTES) throw new Error("Invalid TOTP seed length");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", wrappingKey(key), iv, { authTagLength: 16 });
  cipher.setAAD(aad(tenantId, userId));
  const sealed = Buffer.concat([iv, cipher.update(secret), cipher.final(), cipher.getAuthTag()]);
  return `${key.kid}:${sealed.toString("base64url")}`;
}

export function openTotp(sealed: string, keys: Keyring, tenantId: string, userId: string): Buffer | null {
  const [kid, content, extra] = sealed.split(":");
  if (!kid || !content || extra !== undefined || !/^[A-Za-z0-9_-]+$/.test(content)) return null;
  const key = keys.byKid(kid);
  const bytes = Buffer.from(content, "base64url");
  if (!key || bytes.length !== 12 + SECRET_BYTES + 16) return null;
  try {
    const cipher = createDecipheriv("aes-256-gcm", wrappingKey(key), bytes.subarray(0, 12), { authTagLength: 16 });
    cipher.setAAD(aad(tenantId, userId));
    cipher.setAuthTag(bytes.subarray(-16));
    return Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]);
  } catch {
    return null;
  }
}

export function recoveryCodeDigest(code: string): string | null {
  const normalized = code.trim().toLowerCase().replaceAll("-", "");
  if (!/^[a-f0-9]{24}$/.test(normalized)) return null;
  return createHash("sha256").update(normalized).digest("hex");
}

export function newRecoveryCodes(): string[] {
  return Array.from({ length: 8 }, () =>
    Array.from({ length: 6 }, () => randomBytes(2).toString("hex")).join("-")
  );
}

const CHALLENGE_PURPOSE = "portal-mfa-challenge-v1";
const CHALLENGE_MAX_BYTES = 2048;

export interface MfaChallengePayload {
  readonly tenantId: string;
  readonly userId: string;
  readonly identifier: string;
  readonly passwordHash: Buffer;
  readonly sessionVersion: number;
  readonly expiresAt: number;
}

function challengeAad(binding: string): Buffer {
  return Buffer.from(JSON.stringify([CHALLENGE_PURPOSE, binding]));
}

export function sealMfaChallenge(payload: MfaChallengePayload, key: PortalKey, binding: string): string {
  const plaintext = Buffer.from(
    JSON.stringify({
      t: payload.tenantId,
      u: payload.userId,
      i: payload.identifier,
      h: payload.passwordHash.toString("hex"),
      v: payload.sessionVersion,
      e: payload.expiresAt,
    }),
    "utf8",
  );
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", wrappingKey(key, CHALLENGE_PURPOSE), iv, { authTagLength: 16 });
  cipher.setAAD(challengeAad(binding));
  const sealed = Buffer.concat([iv, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  return `${key.kid}:${sealed.toString("base64url")}`;
}

export function openMfaChallenge(
  token: string,
  keys: Keyring,
  binding: string,
  nowMs: number,
): MfaChallengePayload | null {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0 || token.length === 0 || token.length > CHALLENGE_MAX_BYTES) {
    return null;
  }
  const [kid, content, extra] = token.split(":");
  if (!kid || !content || extra !== undefined || !/^[A-Za-z0-9_-]+$/.test(content)) return null;
  const key = keys.byKid(kid);
  const bytes = Buffer.from(content, "base64url");
  if (!key || bytes.length < 12 + 2 + 16) return null;
  try {
    const cipher = createDecipheriv(
      "aes-256-gcm",
      wrappingKey(key, CHALLENGE_PURPOSE),
      bytes.subarray(0, 12),
      { authTagLength: 16 },
    );
    cipher.setAAD(challengeAad(binding));
    cipher.setAuthTag(bytes.subarray(-16));
    const plaintext = Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]).toString("utf8");
    const parsed = JSON.parse(plaintext) as Record<string, unknown>;
    if (
      typeof parsed.t !== "string" ||
      parsed.t.length === 0 ||
      typeof parsed.u !== "string" ||
      parsed.u.length === 0 ||
      typeof parsed.i !== "string" ||
      parsed.i.length === 0 ||
      typeof parsed.h !== "string" ||
      parsed.h.length === 0 ||
      parsed.h.length % 2 !== 0 ||
      !/^[a-f0-9]+$/i.test(parsed.h) ||
      typeof parsed.v !== "number" ||
      !Number.isSafeInteger(parsed.v) ||
      parsed.v < 1 ||
      typeof parsed.e !== "number" ||
      !Number.isSafeInteger(parsed.e) ||
      parsed.e <= nowMs
    ) {
      return null;
    }
    return Object.freeze({
      tenantId: parsed.t,
      userId: parsed.u,
      identifier: parsed.i,
      passwordHash: Buffer.from(parsed.h, "hex"),
      sessionVersion: parsed.v,
      expiresAt: parsed.e,
    });
  } catch {
    return null;
  }
}
