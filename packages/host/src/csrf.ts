import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Synchronizer-token CSRF + single-use action nonces for the HTTP adapter (SEC-04, SEC-11).
 *
 * The JS-readable double-submit cookie (`agentforge_csrf`) is retired. Instead:
 *   1. The caller is identified by an `HttpOnly; SameSite=Lax` cookie (with `Secure` and `__Host-`
 *      prefix whenever `serverMode || NODE_ENV === "production"`): the Portal session cookie in
 *      server mode, the PreviewGate session cookie when PreviewGate is mounted, or a dedicated
 *      `HttpOnly` CSRF session-ID cookie (`__Host-nultron_csrf_sid` / `nultron_csrf_sid`) otherwise.
 *   2. On `GET /api/v1/*`, the host mints a time-bounded synchronizer token
 *      `${salt}.${iat}.${HMAC(key, sessionId.salt.iat)}` (12-hour TTL) and delivers it in the
 *      `X-CSRF-Token` response header — never in `document.cookie`.
 *   3. `apps/web/lib/api-client.ts` keeps the latest token in module memory and echoes it in
 *      `x-agentforge-csrf` on every mutating call.
 *   4. Sensitive mutations additionally require a single-use 2-minute action nonce obtained from
 *      `POST /api/v1/csrf/nonce` and presented in `x-agentforge-action-nonce`.
 */

/** Request header the renderer echoes the synchronizer token in on every mutating call. */
export const CSRF_HEADER = "x-agentforge-csrf";

/** Response header delivering a fresh synchronizer token on safe `/api` reads. */
export const CSRF_RESPONSE_HEADER = "X-CSRF-Token";

/** Request header carrying a single-use action nonce on sensitive mutations. */
export const CSRF_ACTION_NONCE_HEADER = "x-agentforge-action-nonce";

/** Endpoint handled inside the HTTP adapter to mint a single-use sensitive-action nonce. */
export const CSRF_NONCE_PATH = "/api/v1/csrf/nonce";

/** HttpOnly cookie binding synchronizer CSRF tokens when no Portal or PreviewGate session cookie exists (HTTPS). */
export const CSRF_SID_COOKIE_SECURE = "__Host-nultron_csrf_sid";

/** HttpOnly cookie binding synchronizer CSRF tokens on plain HTTP loopback dev. */
export const CSRF_SID_COOKIE = "nultron_csrf_sid";

/**
 * @deprecated Retired JS-readable double-submit cookie name; never minted, set, or read on the wire.
 * Retained only so unmigrated external test imports continue compiling until cleaned up.
 */
export const CSRF_COOKIE_SECURE = "__Host-agentforge_csrf";

/** Synchronizer token lifetime (12 hours, matching hosted session idle lifetime). */
export const CSRF_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

/** Allowed future clock skew when validating token `iat`. */
const MAX_CLOCK_SKEW_MS = 60 * 1000;

/** Single-use action nonce lifetime (2 minutes). */
export const ACTION_NONCE_TTL_MS = 2 * 60 * 1000;

/** Hard cap on live in-memory action nonces to prevent memory exhaustion. */
export const ACTION_NONCE_MAX_ENTRIES = 2000;

/** Per-session cap on live action nonces so one caller cannot evict another tenant's nonces. */
export const ACTION_NONCE_MAX_PER_SESSION = 20;

/** Salt in the synchronizer token, so two tokens for one session still differ. */
const SALT_BYTES = 16;

/** Opaque HttpOnly CSRF session-ID byte length (192 bits). */
const CSRF_SID_BYTES = 24;

/** Single-use action nonce byte length (192 bits). */
const ACTION_NONCE_BYTES = 24;

/** Shape check for opaque CSRF session IDs read from cookies. */
const CSRF_SID_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

/**
 * The HMAC key. Process-lifetime randomness: a token only has to outlive the process that minted
 * it, and every `/api` GET returns a fresh `X-CSRF-Token` so a restart re-primes cleanly.
 */
let signingKey: Buffer | null = null;

function csrfSigningKey(): Buffer {
  signingKey ??= randomBytes(32);
  return signingKey;
}

/** Tests only: forget the process key so the next mint starts a new one. */
export function resetCsrfSigningKeyForTests(): void {
  signingKey = null;
}

function sign(sessionId: string, salt: string, iat: string, key: Buffer): string {
  return createHmac("sha256", key).update(`${sessionId}.${salt}.${iat}`).digest("base64url");
}

const MISSING_MESSAGE = "Missing CSRF token";
const INVALID_MESSAGE = "CSRF token does not match this session";
const NONCE_MISSING_MESSAGE = "Missing action confirmation nonce";
const NONCE_INVALID_MESSAGE = "Action confirmation nonce is invalid or already used";

/**
 * Selects `Secure` + `__Host-` prefix for the HttpOnly CSRF session-ID cookie.
 * `secure: true` whenever `serverMode || NODE_ENV === "production"`.
 */
export type CsrfMode = { readonly secure: boolean };

export type CsrfErrorCode = "csrf_missing" | "csrf_invalid";

export type CsrfCheck =
  | { readonly ok: true; readonly code?: undefined; readonly message?: undefined }
  | { readonly ok: false; readonly code: CsrfErrorCode; readonly message: string };

export type ActionNonceErrorCode = "csrf_nonce_missing" | "csrf_nonce_invalid";

export type ActionNonceCheck =
  | { readonly ok: true; readonly code?: undefined; readonly message?: undefined }
  | { readonly ok: false; readonly code: ActionNonceErrorCode; readonly message: string };

/** Mints a fresh opaque identifier for the `HttpOnly` CSRF session-ID cookie. */
export function mintCsrfSessionId(): string {
  return randomBytes(CSRF_SID_BYTES).toString("base64url");
}

/** The HttpOnly CSRF session-ID cookie name for this mode; the other mode's name is ignored. */
export function csrfSidCookieName(mode: CsrfMode): string {
  return mode.secure ? CSRF_SID_COOKIE_SECURE : CSRF_SID_COOKIE;
}

/** Reads this mode's HttpOnly CSRF session-ID cookie, or undefined when absent or malformed. */
export function readCsrfSidCookie(cookies: Readonly<Record<string, string>>, mode: CsrfMode): string | undefined {
  const value = cookies[csrfSidCookieName(mode)]?.trim();
  return value && CSRF_SID_PATTERN.test(value) ? value : undefined;
}

/**
 * The `Set-Cookie` value for an opaque CSRF session-ID cookie.
 * Always `HttpOnly`, `Path=/`, `SameSite=Lax`, with `Secure` and `__Host-` when `mode.secure`.
 * Never writes `Domain` (required by `__Host-`).
 */
export function csrfSidSetCookie(sessionId: string, mode: CsrfMode): string {
  const attributes = [`${csrfSidCookieName(mode)}=${encodeURIComponent(sessionId)}`, "Path=/", "SameSite=Lax", "HttpOnly"];
  return mode.secure ? [...attributes, "Secure"].join("; ") : attributes.join("; ");
}

/**
 * Mints a time-bounded synchronizer CSRF token `${salt}.${iat}.${hmac}` bound to `sessionId`.
 */
export function mintCsrfTokenFor(
  sessionId: string | null | undefined,
  key: Buffer = csrfSigningKey(),
  now: number = Date.now(),
): string {
  const salt = randomBytes(SALT_BYTES).toString("base64url");
  const iat = String(Math.floor(now / 1000));
  return `${salt}.${iat}.${sign(sessionId ?? "", salt, iat, key)}`;
}

/** Mints a token bound to the empty session ID (helper for unit tests). */
export function mintCsrfToken(now: number = Date.now()): string {
  return mintCsrfTokenFor(null, csrfSigningKey(), now);
}

/**
 * Verifies that `token` carries this process's HMAC over `sessionId` and is within the 12-hour TTL.
 */
export function csrfTokenMatchesSession(
  token: string | null | undefined,
  sessionId: string | null | undefined,
  key: Buffer = csrfSigningKey(),
  now: number = Date.now(),
): boolean {
  const parts = token?.trim().split(".");
  if (parts?.length !== 3) {
    return false;
  }
  const [salt, iatStr, signature] = parts;
  if (!salt || !iatStr || !signature || !/^\d+$/.test(iatStr)) {
    return false;
  }
  const iatSeconds = Number.parseInt(iatStr, 10);
  if (!Number.isSafeInteger(iatSeconds)) {
    return false;
  }
  const issuedAtMs = iatSeconds * 1000;
  if (now - issuedAtMs > CSRF_TOKEN_TTL_MS || issuedAtMs - now > MAX_CLOCK_SKEW_MS) {
    return false;
  }
  return equalsInConstantTime(signature, sign(sessionId ?? "", salt, iatStr, key));
}

/**
 * Validates the synchronizer token presented in `x-agentforge-csrf` against the caller's
 * `HttpOnly` binding session ID (Portal session, PreviewGate session, or `nultron_csrf_sid`).
 */
export function checkCsrfToken(
  headerToken: string | null | undefined,
  sessionId: string | null | undefined,
  key: Buffer = csrfSigningKey(),
  now: number = Date.now(),
): CsrfCheck {
  const header = headerToken?.trim();
  const sid = sessionId?.trim();
  if (!header || !sid) {
    return { ok: false, code: "csrf_missing", message: MISSING_MESSAGE };
  }
  if (!csrfTokenMatchesSession(header, sid, key, now)) {
    return { ok: false, code: "csrf_invalid", message: INVALID_MESSAGE };
  }
  return { ok: true };
}

type ActionNonceEntry = {
  readonly sessionId: string;
  readonly expiresAt: number;
};

const actionNonces = new Map<string, ActionNonceEntry>();

/** Tests only: clear every outstanding single-use action nonce. */
export function resetActionNoncesForTests(): void {
  actionNonces.clear();
}

/**
 * Mints a single-use 2-minute action nonce bound to `sessionId` for sensitive mutations.
 * Stored in a bounded in-memory Map (`ACTION_NONCE_MAX_PER_SESSION = 20`,
 * `ACTION_NONCE_MAX_ENTRIES = 2000`).
 */
export function mintActionNonce(
  sessionId: string | null | undefined,
  now: number = Date.now(),
): { readonly nonce: string; readonly expiresAt: number } {
  for (const [key, entry] of actionNonces) {
    if (entry.expiresAt <= now) {
      actionNonces.delete(key);
    }
  }
  const sid = sessionId ?? "";
  const sessionKeys: string[] = [];
  for (const [key, entry] of actionNonces) {
    if (entry.sessionId === sid) {
      sessionKeys.push(key);
    }
  }
  while (sessionKeys.length >= ACTION_NONCE_MAX_PER_SESSION) {
    const oldestForSession = sessionKeys.shift();
    if (oldestForSession !== undefined) {
      actionNonces.delete(oldestForSession);
    }
  }
  if (actionNonces.size >= ACTION_NONCE_MAX_ENTRIES) {
    const oldest = actionNonces.keys().next().value;
    if (oldest !== undefined) {
      actionNonces.delete(oldest);
    }
  }
  const nonce = randomBytes(ACTION_NONCE_BYTES).toString("base64url");
  const expiresAt = now + ACTION_NONCE_TTL_MS;
  actionNonces.set(nonce, { sessionId: sid, expiresAt });
  return { nonce, expiresAt };
}

/**
 * Verifies and atomically consumes a single-use action nonce bound to `sessionId`.
 */
export function consumeActionNonce(
  nonce: string | null | undefined,
  sessionId: string | null | undefined,
  now: number = Date.now(),
): ActionNonceCheck {
  const trimmed = nonce?.trim();
  if (!trimmed) {
    return { ok: false, code: "csrf_nonce_missing", message: NONCE_MISSING_MESSAGE };
  }
  const entry = actionNonces.get(trimmed);
  if (!entry) {
    return { ok: false, code: "csrf_nonce_invalid", message: NONCE_INVALID_MESSAGE };
  }
  if (entry.expiresAt <= now) {
    actionNonces.delete(trimmed);
    return { ok: false, code: "csrf_nonce_invalid", message: NONCE_INVALID_MESSAGE };
  }
  if (!equalsInConstantTime(entry.sessionId, sessionId ?? "")) {
    return { ok: false, code: "csrf_nonce_invalid", message: NONCE_INVALID_MESSAGE };
  }
  actionNonces.delete(trimmed);
  return { ok: true };
}

/** `timingSafeEqual` throws on a length mismatch, so the lengths are compared first. */
function equalsInConstantTime(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}
