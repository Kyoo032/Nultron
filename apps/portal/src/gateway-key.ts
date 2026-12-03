/**
 * The write-only bearer key an operator issues for one user's assigned gateway endpoint
 * (DFIND-155): sealed at rest in `users.gateway_key_sealed` (migration 0018), opened only to emit
 * `gateway_key` in that user's `/auth/token` bodies.
 *
 * THE KEY. The portal's own AES-256-GCM envelope (the host's `encryptJson` idiom, copied, not
 * imported — rule 1). The wrapping key is HKDF-SHA256 over the signing key's PKCS#8 DER with an
 * empty salt and info `portal-gateway-key-v1`, 32 bytes: a purpose-separated key, so neither the
 * signing key itself nor any blob sealed for another purpose can open one of these. An ephemeral
 * dev signing key seals as well as a real one; a restart on a new ephemeral key simply opens
 * nothing, and the column is written again on the next `set-endpoint`.
 *
 * FAILURE IS A VALUE. `openGatewayKey` answers `null` for anything that does not open under this
 * key: a corrupt blob, a blob sealed by another portal or another signing key. The caller emits no
 * `gateway_key`, and the host fails closed to needs_key.
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import type { PortalKey } from "./jwt/keys";

const WRAP_INFO = "portal-gateway-key-v1";
const WRAP_BYTES = 32;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const LEGACY_PAYLOAD_VERSION = 1;
const AAD_PAYLOAD_VERSION = 2;

export type GatewayKeyContext = {
  readonly userId: string;
  readonly gatewayEndpoint: string;
};

function gatewayKeyAad(context: GatewayKeyContext): string {
  return `portal-gateway-key-v1:${context.userId}:${context.gatewayEndpoint}`;
}

const wrapCache = new WeakMap<PortalKey, Buffer>();

function cachedGatewayKeyWrap(key: PortalKey): Buffer {
  const cached = wrapCache.get(key);
  if (cached) {
    return cached;
  }
  const der = key.privateKey.export({ format: "der", type: "pkcs8" });
  const wrap = Buffer.from(hkdfSync("sha256", der, Buffer.alloc(0), WRAP_INFO, WRAP_BYTES));
  wrapCache.set(key, wrap);
  return wrap;
}

/** The key this portal seals and opens endpoint keys under. Returns a copy so callers cannot corrupt the cache. */
export function gatewayKeyWrap(key: PortalKey): Buffer {
  return Buffer.from(cachedGatewayKeyWrap(key));
}

type Envelope = { v: number; iv: string; tag: string; data: string };

function isEnvelope(value: unknown): value is Envelope {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    (record.v === LEGACY_PAYLOAD_VERSION || record.v === AAD_PAYLOAD_VERSION) &&
    typeof record.iv === "string" &&
    typeof record.tag === "string" &&
    typeof record.data === "string"
  );
}

let activeSealContext: GatewayKeyContext | undefined;

/**
 * Runs `fn` with the endpoint-key context `sealGatewayKey` binds when its caller does not pass one.
 *
 * This is the compatibility seam for `AccountDeps.sealEndpointKey`: the operator CLI's callback has
 * historically accepted only `(raw)` and forwards only that argument, so `accounts/operations.ts`
 * wraps its call here. The callback is synchronous, and the previous value is restored even when it
 * throws or itself enters a nested context.
 */
export function withGatewayKeySealContext<T>(context: GatewayKeyContext, fn: () => T): T {
  const previous = activeSealContext;
  activeSealContext = context;
  try {
    return fn();
  } finally {
    activeSealContext = previous;
  }
}

/** `{"v":1|2,"iv","tag","data"}` — what `users.gateway_key_sealed` holds. */
export function sealGatewayKey(raw: string, key: PortalKey, context?: GatewayKeyContext): string {
  const binding = context ?? activeSealContext;
  const wrap = cachedGatewayKeyWrap(key);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", wrap, iv, { authTagLength: AUTH_TAG_BYTES });
  if (binding) {
    cipher.setAAD(Buffer.from(gatewayKeyAad(binding), "utf8"));
  }
  const data = Buffer.concat([cipher.update(raw, "utf8"), cipher.final()]);
  const envelope: Envelope = {
    v: binding ? AAD_PAYLOAD_VERSION : LEGACY_PAYLOAD_VERSION,
    iv: iv.toString("base64url"),
    tag: cipher.getAuthTag().toString("base64url"),
    data: data.toString("base64url"),
  };
  return JSON.stringify(envelope);
}

function openEnvelope(envelope: Envelope, wrap: Buffer, aad?: string): string | null {
  const iv = Buffer.from(envelope.iv, "base64url");
  const tag = Buffer.from(envelope.tag, "base64url");
  const data = Buffer.from(envelope.data, "base64url");
  if (iv.length !== IV_BYTES || tag.length !== AUTH_TAG_BYTES) {
    return null;
  }
  try {
    const decipher = createDecipheriv("aes-256-gcm", wrap, iv, { authTagLength: AUTH_TAG_BYTES });
    if (aad !== undefined) {
      decipher.setAAD(Buffer.from(aad, "utf8"));
    }
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(data), decipher.final()]);
    const raw = plain.toString("utf8");
    return raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

/** The raw key, or null for anything that does not open as one under this portal key. Never throws. */
export function openGatewayKey(sealed: string, key: PortalKey, context?: GatewayKeyContext): string | null {
  let envelope: unknown;
  try {
    envelope = JSON.parse(sealed);
  } catch {
    return null;
  }
  if (!isEnvelope(envelope)) {
    return null;
  }
  const wrap = cachedGatewayKeyWrap(key);
  const aad = context ? gatewayKeyAad(context) : undefined;
  if (envelope.v === AAD_PAYLOAD_VERSION) {
    // v2 is the AAD marker: without the exact user and endpoint this envelope is not a key at all.
    return aad ? openEnvelope(envelope, wrap, aad) : null;
  }
  if (aad) {
    const bound = openEnvelope(envelope, wrap, aad);
    if (bound !== null) {
      return bound;
    }
  }
  // v1 rows predate context binding (the live migrated Pusat accounts). Only they may fall back to
  // an unbound open; v2 above never does, so a sealed key cannot move across users or endpoints.
  return openEnvelope(envelope, wrap);
}
