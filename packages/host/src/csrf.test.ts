import { afterEach, describe, expect, it } from "vitest";
import {
  ACTION_NONCE_MAX_ENTRIES,
  ACTION_NONCE_MAX_PER_SESSION,
  ACTION_NONCE_TTL_MS,
  checkCsrfToken,
  consumeActionNonce,
  CSRF_ACTION_NONCE_HEADER,
  CSRF_HEADER,
  CSRF_NONCE_PATH,
  CSRF_RESPONSE_HEADER,
  CSRF_SID_COOKIE,
  CSRF_SID_COOKIE_SECURE,
  CSRF_TOKEN_TTL_MS,
  csrfSidCookieName,
  csrfSidSetCookie,
  csrfTokenMatchesSession,
  mintActionNonce,
  mintCsrfSessionId,
  mintCsrfToken,
  mintCsrfTokenFor,
  readCsrfSidCookie,
  resetActionNoncesForTests,
} from "./csrf";

const LOCAL = { secure: false } as const;
const SECURE = { secure: true } as const;
const KEY = Buffer.alloc(32, 0x5a);

afterEach(() => {
  resetActionNoncesForTests();
});

describe("mintCsrfTokenFor (Synchronizer CSRF)", () => {
  it("mints <salt>.<iat>.<hmac> with base64url salt/signature and integer iat", () => {
    const now = 1_700_000_000_000;
    const token = mintCsrfTokenFor("session-1", KEY, now);
    expect(token).toMatch(/^[A-Za-z0-9_-]{22}\.1700000000\.[A-Za-z0-9_-]{43}$/);
  });

  it("never repeats a token across calls or within the same session", () => {
    const anon = new Set(Array.from({ length: 64 }, () => mintCsrfToken()));
    expect(anon.size).toBe(64);
    const bound = new Set(Array.from({ length: 64 }, () => mintCsrfTokenFor("session-1")));
    expect(bound.size).toBe(64);
  });
});

describe("csrfTokenMatchesSession", () => {
  const baseNow = 1_700_000_000_000;

  it("verifies a token against the session it was minted for within the 12h TTL", () => {
    const token = mintCsrfTokenFor("session-1", KEY, baseNow);
    expect(csrfTokenMatchesSession(token, "session-1", KEY, baseNow)).toBe(true);
    expect(csrfTokenMatchesSession(token, "session-1", KEY, baseNow + CSRF_TOKEN_TTL_MS)).toBe(true);
  });

  it("rejects an expired token past the 12h TTL", () => {
    const token = mintCsrfTokenFor("session-1", KEY, baseNow);
    expect(csrfTokenMatchesSession(token, "session-1", KEY, baseNow + CSRF_TOKEN_TTL_MS + 1000)).toBe(false);
  });

  it("rejects a future-dated token beyond clock skew", () => {
    const token = mintCsrfTokenFor("session-1", KEY, baseNow + 120_000);
    expect(csrfTokenMatchesSession(token, "session-1", KEY, baseNow)).toBe(false);
  });

  it("refuses a token minted for a different session", () => {
    const token = mintCsrfTokenFor("session-1", KEY, baseNow);
    expect(csrfTokenMatchesSession(token, "session-2", KEY, baseNow)).toBe(false);
  });

  it("refuses an anonymous token once bound to a session, and the reverse", () => {
    expect(csrfTokenMatchesSession(mintCsrfTokenFor(null, KEY, baseNow), "session-1", KEY, baseNow)).toBe(false);
    expect(csrfTokenMatchesSession(mintCsrfTokenFor("session-1", KEY, baseNow), null, KEY, baseNow)).toBe(false);
  });

  it("refuses malformed tokens without throwing", () => {
    for (const bad of ["", ".", "..", "nodot", "a.b", "a.b.c.d", "salt.notanumber.sig", ".123.sig", "salt.123."]) {
      expect(csrfTokenMatchesSession(bad, "session-1", KEY, baseNow)).toBe(false);
    }
    expect(csrfTokenMatchesSession(null, "session-1", KEY, baseNow)).toBe(false);
  });

  it("refuses a token whose signature or iat was tampered with", () => {
    const token = mintCsrfTokenFor("session-1", KEY, baseNow);
    const [salt, iat, sig] = token.split(".");
    expect(csrfTokenMatchesSession(`${salt}.${iat}.${"A".repeat(43)}`, "session-1", KEY, baseNow)).toBe(false);
    expect(csrfTokenMatchesSession(`${salt}.${Number(iat) + 1}.${sig}`, "session-1", KEY, baseNow)).toBe(false);
  });
});

describe("HttpOnly CSRF session-ID cookie helpers", () => {
  it("uses __Host-nultron_csrf_sid in secure mode and nultron_csrf_sid in local HTTP", () => {
    expect(csrfSidCookieName(SECURE)).toBe(CSRF_SID_COOKIE_SECURE);
    expect(csrfSidCookieName(LOCAL)).toBe(CSRF_SID_COOKIE);
    expect(CSRF_SID_COOKIE_SECURE).toBe("__Host-nultron_csrf_sid");
    expect(CSRF_SID_COOKIE).toBe("nultron_csrf_sid");
    expect(CSRF_HEADER).toBe("x-agentforge-csrf");
    expect(CSRF_RESPONSE_HEADER).toBe("X-CSRF-Token");
    expect(CSRF_ACTION_NONCE_HEADER).toBe("x-agentforge-action-nonce");
    expect(CSRF_NONCE_PATH).toBe("/api/v1/csrf/nonce");
  });

  it("always marks the CSRF session-ID cookie HttpOnly and SameSite=Lax, adding Secure in secure mode", () => {
    const sid = mintCsrfSessionId();
    expect(sid).toMatch(/^[A-Za-z0-9_-]{32}$/);

    const local = csrfSidSetCookie(sid, LOCAL);
    expect(local).toBe(`${CSRF_SID_COOKIE}=${sid}; Path=/; SameSite=Lax; HttpOnly`);
    expect(local).not.toContain("Secure");

    const secure = csrfSidSetCookie(sid, SECURE);
    expect(secure).toBe(`${CSRF_SID_COOKIE_SECURE}=${sid}; Path=/; SameSite=Lax; HttpOnly; Secure`);
    expect(secure.toLowerCase()).not.toContain("domain=");
  });

  it("reads only the mode's cookie and rejects malformed or short IDs", () => {
    const sidA = mintCsrfSessionId();
    const sidB = mintCsrfSessionId();
    const jar = { [CSRF_SID_COOKIE]: sidA, [CSRF_SID_COOKIE_SECURE]: sidB };
    expect(readCsrfSidCookie(jar, SECURE)).toBe(sidB);
    expect(readCsrfSidCookie(jar, LOCAL)).toBe(sidA);
    expect(readCsrfSidCookie({ [CSRF_SID_COOKIE]: sidA }, SECURE)).toBeUndefined();
    expect(readCsrfSidCookie({ [CSRF_SID_COOKIE]: "short" }, LOCAL)).toBeUndefined();
    expect(readCsrfSidCookie({ [CSRF_SID_COOKIE]: "bad value with spaces!!" }, LOCAL)).toBeUndefined();
  });
});

describe("checkCsrfToken", () => {
  const baseNow = 1_700_000_000_000;

  it("accepts a valid synchronizer token bound to the caller's HttpOnly session ID", () => {
    const token = mintCsrfTokenFor("sid-1", KEY, baseNow);
    expect(checkCsrfToken(token, "sid-1", KEY, baseNow)).toEqual({ ok: true });
  });

  it("reports csrf_missing when either the header token or the binding session ID is absent", () => {
    const token = mintCsrfTokenFor("sid-1", KEY, baseNow);
    expect(checkCsrfToken(undefined, "sid-1", KEY, baseNow).code).toBe("csrf_missing");
    expect(checkCsrfToken("   ", "sid-1", KEY, baseNow).code).toBe("csrf_missing");
    expect(checkCsrfToken(token, null, KEY, baseNow).code).toBe("csrf_missing");
    expect(checkCsrfToken(token, "", KEY, baseNow).code).toBe("csrf_missing");
  });

  it("reports csrf_invalid for another session's token, an expired token, or a wrong token without leaking it", () => {
    const token = mintCsrfTokenFor("sid-1", KEY, baseNow);
    const wrongSession = checkCsrfToken(token, "sid-2", KEY, baseNow);
    expect(wrongSession.ok).toBe(false);
    expect(wrongSession.code).toBe("csrf_invalid");
    expect(wrongSession.message).not.toContain(token);

    const expired = checkCsrfToken(token, "sid-1", KEY, baseNow + CSRF_TOKEN_TTL_MS + 1000);
    expect(expired.code).toBe("csrf_invalid");
  });
});

describe("single-use action nonces (mintActionNonce / consumeActionNonce)", () => {
  const baseNow = 1_700_000_000_000;

  it("mints a 2-minute nonce bound to a session and consumes it atomically once", () => {
    const { nonce, expiresAt } = mintActionNonce("sid-1", baseNow);
    expect(nonce).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(expiresAt).toBe(baseNow + ACTION_NONCE_TTL_MS);

    // Wrong session cannot consume it.
    expect(consumeActionNonce(nonce, "sid-2", baseNow + 1000).code).toBe("csrf_nonce_invalid");
    // Right session consumes it once.
    expect(consumeActionNonce(nonce, "sid-1", baseNow + 1000)).toEqual({ ok: true });
    // Replay is rejected.
    expect(consumeActionNonce(nonce, "sid-1", baseNow + 1001).code).toBe("csrf_nonce_invalid");
  });

  it("rejects missing and expired nonces", () => {
    expect(consumeActionNonce(undefined, "sid-1", baseNow).code).toBe("csrf_nonce_missing");
    expect(consumeActionNonce("   ", "sid-1", baseNow).code).toBe("csrf_nonce_missing");

    const { nonce } = mintActionNonce("sid-1", baseNow);
    expect(consumeActionNonce(nonce, "sid-1", baseNow + ACTION_NONCE_TTL_MS).code).toBe("csrf_nonce_invalid");
  });

  it("caps live nonces per session to ACTION_NONCE_MAX_PER_SESSION without evicting other sessions", () => {
    const victim = mintActionNonce("victim-sid", baseNow);
    const attackerFirst = mintActionNonce("attacker-sid", baseNow);
    for (let i = 0; i < ACTION_NONCE_MAX_PER_SESSION * 5; i += 1) {
      mintActionNonce("attacker-sid", baseNow);
    }
    // Attacker's oldest nonce was evicted by its own per-session cap.
    expect(consumeActionNonce(attackerFirst.nonce, "attacker-sid", baseNow + 1000).code).toBe("csrf_nonce_invalid");
    // Victim's live nonce remains untouched.
    expect(consumeActionNonce(victim.nonce, "victim-sid", baseNow + 1000)).toEqual({ ok: true });
  });

  it("bounds global in-memory nonces to ACTION_NONCE_MAX_ENTRIES across sessions by evicting the oldest entry", () => {
    const first = mintActionNonce("sid-0", baseNow);
    for (let i = 1; i <= ACTION_NONCE_MAX_ENTRIES; i += 1) {
      mintActionNonce(`sid-${i}`, baseNow);
    }
    expect(consumeActionNonce(first.nonce, "sid-0", baseNow + 1000).code).toBe("csrf_nonce_invalid");
  });

  it("refuses to mint or consume nonces for empty or missing session IDs", () => {
    expect(() => mintActionNonce("", baseNow)).toThrow();
    expect(() => mintActionNonce("   ", baseNow)).toThrow();
    expect(() => mintActionNonce(null, baseNow)).toThrow();

    const { nonce } = mintActionNonce("sid-1", baseNow);
    expect(consumeActionNonce(nonce, "", baseNow + 1000).code).toBe("csrf_nonce_invalid");
    expect(consumeActionNonce(nonce, null, baseNow + 1000).code).toBe("csrf_nonce_invalid");
    // Failed consumption with empty session ID does not burn the valid nonce.
    expect(consumeActionNonce(nonce, "sid-1", baseNow + 1000)).toEqual({ ok: true });
  });
});
