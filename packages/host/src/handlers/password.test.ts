import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ROUTER_IMPORT_BUDGET_MS } from "../__fixtures__/test-budgets";
import type { HostRequest, HostResult } from "../types";

const dataDir = mkdtempSync(join(tmpdir(), "agentforge-password-handlers-"));
process.env.AGENTFORGE_DATA_DIR = dataDir;
process.env.MEDIA_ROOT = join(dataDir, "media");
process.env.AGENTFORGE_RUNTIME = "stub";
process.env.AGENTFORGE_SECRETS_KEY = "7".repeat(64);
delete process.env.AGENTFORGE_SETTINGS_PATH;
delete process.env.DATABASE_URL;
delete process.env.OPENAI_API_KEY;
delete process.env.AGENTFORGE_SERVER;

const PORTAL = "https://portal.example.test";
const ACCESS_TOKEN = "fixture-password-portal-access-token";
const REFRESH_TOKEN = "fixture-password-portal-refresh-token";
const realFetch = globalThis.fetch;

type Dispatch = (request: HostRequest) => Promise<HostResult>;
type SessionRecord = import("../auth/session").SessionRecord;
type SessionStore = import("../auth/session-store").SessionStore;
type PortalRole = "owner" | "admin" | "member" | "auditor";
type PortalRefreshOutcome = import("../auth/portal-check").PortalRefreshOutcome;

let dispatch: Dispatch;
let store: SessionStore;
let refresh: { mockRestore(): void };

function request(session: SessionRecord, method: string, path: string, body?: unknown): HostRequest {
  return {
    method,
    path,
    query: {},
    params: {},
    headers: { cookie: `agentforge_session=${session.id}; __Host-agentforge_session=${session.id}` },
    ...(body === undefined ? {} : { body }),
  };
}

async function json(result: Promise<HostResult>): Promise<{ status: number; body: Record<string, unknown>; headers?: Record<string, string> }> {
  const response = await result;
  if (response.type !== "json") {
    throw new Error(`expected json, got ${response.type}`);
  }
  return { status: response.status, body: (response.body ?? {}) as Record<string, unknown>, headers: response.headers };
}

function portalJson(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
}

function mockPortal(handler: (url: string, init: RequestInit) => Response | Promise<Response>): void {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return handler(url, init ?? {});
  }) as typeof fetch;
}

function rotated(role: PortalRole | null = "owner"): PortalRefreshOutcome {
  return {
    kind: "rotated",
    tokens: { accessToken: ACCESS_TOKEN, refreshToken: REFRESH_TOKEN, deviceId: null },
    role,
  };
}

async function provision(role: PortalRole, label: string, userId?: string): Promise<SessionRecord> {
  const { db, ensurePortalOwner } = await import("@agentforge/db");
  const { createSession } = await import("../auth/session");
  const identity = {
    tenantId: `password-tenant-${label}`,
    orgId: `password-org-${label}`,
    userId: userId ?? `password-user-${label}`,
  };
  await ensurePortalOwner(db, { ...identity, role });
  const session = createSession(identity);
  await store.create(session);
  return session;
}

const VALID = {
  currentPassword: "fixture-current-password",
  newPassword: "fixture-new-password-1",
  confirmPassword: "fixture-new-password-1",
};

beforeAll(async () => {
  const auth = await import("../auth");
  auth.resetHostAuthForTests();
  store = auth.hostSessionStore();
  ({ dispatch } = await import("../router"));
}, ROUTER_IMPORT_BUDGET_MS);

beforeEach(async () => {
  vi.stubEnv("AGENTFORGE_SERVER", "1");
  vi.stubEnv("AGENTFORGE_PORTAL_URL", PORTAL);
  const auth = await import("../auth");
  refresh = vi.spyOn(auth.hostPortalCheck(), "refresh").mockResolvedValue(rotated()) as unknown as { mockRestore(): void };
  mockPortal(() => portalJson(200, { changed: true }));
});

afterEach(() => {
  refresh.mockRestore();
  globalThis.fetch = realFetch;
  vi.unstubAllEnvs();
});

afterAll(async () => {
  const auth = await import("../auth");
  auth.resetHostAuthForTests();
  const { sql } = await import("@agentforge/db");
  sql.close();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("POST /api/v1/settings/password", () => {
  it("answers 404 outside hosted server mode", async () => {
    vi.stubEnv("AGENTFORGE_SERVER", "");
    const session = await provision("owner", "local-owner");
    const response = await json(dispatch(request(session, "POST", "/api/v1/settings/password", VALID)));
    expect(response).toMatchObject({
      status: 404,
      body: { error: { code: "not_found", message: "Not available in local desk mode." } },
    });
  });

  it("answers 401 without a signed-in session", async () => {
    const response = await json(dispatch({
      method: "POST",
      path: "/api/v1/settings/password",
      query: {},
      params: {},
      headers: {},
      body: VALID,
    }));
    expect(response.status).toBe(401);
  });

  it("proxies the change to Portal with only the rotated access token and strips token-shaped fields", async () => {
    const session = await provision("owner", "proxy");
    const seenCalls: Array<{ url: string; init: RequestInit }> = [];
    mockPortal((url, init) => {
      seenCalls.push({ url, init });
      return portalJson(200, {
        changed: true,
        accessToken: "must-never-leave-host",
        nested: { refresh_token: "must-never-leave-host" },
      });
    });
    const response = await json(dispatch(request(session, "POST", "/api/v1/settings/password", VALID)));
    expect(response.status).toBe(200);
    expect(response.headers?.["cache-control"]).toBe("no-store");
    expect(response.body).toEqual({ changed: true, nested: {} });
    expect(JSON.stringify(response.body)).not.toContain("must-never-leave-host");

    expect(seenCalls).toHaveLength(1);
    const seen = seenCalls[0];
    if (!seen) throw new Error("Portal fetch was not captured");
    expect(seen.url).toBe(`${PORTAL}/auth/password/change`);
    expect(seen.init.method).toBe("POST");
    expect((seen.init.headers as Record<string, string>).authorization).toBe(`Bearer ${ACCESS_TOKEN}`);
    expect(seen.init.redirect).toBe("error");
    expect(JSON.parse(String(seen.init.body))).toEqual(VALID);
    expect(JSON.stringify(response.body)).not.toContain(ACCESS_TOKEN);
    expect(JSON.stringify(response.body)).not.toContain(REFRESH_TOKEN);
  });

  it("validates all three passwords before any Portal call", async () => {
    const session = await provision("owner", "validation");
    let calls = 0;
    mockPortal(() => {
      calls += 1;
      return portalJson(200, { changed: true });
    });
    for (const body of [
      {},
      { ...VALID, currentPassword: "" },
      { ...VALID, newPassword: 42 },
      { ...VALID, confirmPassword: "x".repeat(801) },
    ]) {
      const response = await json(dispatch(request(session, "POST", "/api/v1/settings/password", body)));
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ error: { code: "invalid_request" } });
    }
    expect(calls).toBe(0);
  });

  it.each([
    [401, { error: "session_required" }, 401, "session_required"],
    [403, { error: "password_refused" }, 403, "password_refused"],
    [403, { error: "password_mode_only" }, 403, "password_mode_only"],
    [403, { error: "password_factor_required" }, 403, "password_factor_required"],
    [403, { error: "password_factor_refused" }, 403, "password_factor_refused"],
    [400, { error: "password_invalid", reason: "too_short" }, 400, "password_too_short"],
    [400, { error: "password_invalid", reason: "mismatch" }, 400, "password_mismatch"],
    [400, { error: "password_invalid", reason: "unexpected" }, 400, "password_invalid"],
    [429, { error: "password_rate_limited" }, 429, "password_rate_limited"],
    [503, { error: "password_busy" }, 503, "password_busy"],
  ] as const)("maps Portal %s to %s without exposing tokens", async (portalStatus, payload, hostStatus, code) => {
    const session = await provision("owner", `error-${portalStatus}-${code}`);
    mockPortal(() => portalJson(portalStatus, payload));
    const response = await json(dispatch(request(session, "POST", "/api/v1/settings/password", VALID)));
    expect(response.status).toBe(hostStatus);
    expect(response.body).toMatchObject({ error: { code } });
    expect(JSON.stringify(response.body)).not.toContain(ACCESS_TOKEN);
    expect(JSON.stringify(response.body)).not.toContain(REFRESH_TOKEN);
  });

  it("keeps the host session usable after Portal refuses the current password", async () => {
    const session = await provision("owner", "wrong-current");
    mockPortal(() => portalJson(403, { error: "password_refused" }));
    const refused = await json(dispatch(request(session, "POST", "/api/v1/settings/password", VALID)));
    expect(refused.status).toBe(403);
    mockPortal(() => portalJson(200, { changed: true }));
    const second = await json(dispatch(request(session, "POST", "/api/v1/settings/password", VALID)));
    expect(second.status).toBe(200);
  });

  it("immediately revokes the person's other host browser sessions after a successful change", async () => {
    const userId = "password-user-revoke-others";
    const session = await provision("owner", "revokee-caller", userId);
    const other = await provision("owner", "revokee-other", userId);
    const stranger = await provision("owner", "revokee-stranger", "password-user-unrelated");
    const before = await store.find(other.id);
    expect(before?.revokedAt).toBeNull();

    const response = await json(dispatch(request(session, "POST", "/api/v1/settings/password", VALID)));
    expect(response.status).toBe(200);

    const after = await store.find(other.id);
    expect(after?.revokedAt).not.toBeNull();
    expect(await store.readRefreshSealed(other.id)).toBeNull();
    // The caller's own session and an unrelated user's session stay live.
    expect((await store.find(session.id))?.revokedAt).toBeNull();
    expect((await store.find(stranger.id))?.revokedAt).toBeNull();
  });

  it("rejects the person's other host sessions even when the local revocation cannot be written", async () => {
    const userId = "password-user-revoke-fails";
    const session = await provision("owner", "revoke-fails-caller", userId);
    const other = await provision("owner", "revoke-fails-other", userId);
    const auth = await import("../auth");
    await auth.hostTokenVault().put(other.id, {
      accessToken: "fixture-other-access-token",
      refreshToken: "fixture-other-refresh-token",
      deviceId: null,
    });
    const revoke = vi.spyOn(store, "revokeOtherSessionsForUser").mockRejectedValue(new Error("SQLITE_IOERR"));
    // The portal revoked every other portal session in the change's own transaction, so the other
    // session's refresh token is dead there.
    mockPortal((url) =>
      url.endsWith("/auth/token")
        ? portalJson(401, { error: "invalid_grant", reason: "session_revoked" })
        : portalJson(200, { changed: true }),
    );
    try {
      const response = await json(dispatch(request(session, "POST", "/api/v1/settings/password", VALID)));
      expect(response.status).toBe(200);
      expect(revoke).toHaveBeenCalled();
    } finally {
      revoke.mockRestore();
    }

    const afterwards = await json(dispatch(request(other, "GET", "/api/v1/settings/mfa")));
    expect(afterwards.status).toBe(401);
    expect(afterwards.body).toMatchObject({ error: { code: "session_revoked" } });
    expect((await store.find(other.id))?.revokedAt).not.toBeNull();
  });

  it("forwards an authenticator or recovery code to the portal", async () => {
    const session = await provision("owner", "factor-code");
    const bodies: unknown[] = [];
    mockPortal((_url, init) => {
      bodies.push(JSON.parse(String(init.body)));
      return portalJson(200, { changed: true });
    });
    const response = await json(dispatch(request(session, "POST", "/api/v1/settings/password", { ...VALID, code: "123456" })));
    expect(response.status).toBe(200);
    expect(bodies).toEqual([{ ...VALID, code: "123456" }]);

    const tooLong = await json(dispatch(request(session, "POST", "/api/v1/settings/password", { ...VALID, code: "1".repeat(65) })));
    expect(tooLong.status).toBe(400);
    expect(bodies).toHaveLength(1);
  });

  it("refuses service API-key actors with 403 before the proxy", async () => {
    const session = await provision("owner", "apikey", "apikey-password-service");
    let calls = 0;
    mockPortal(() => {
      calls += 1;
      return portalJson(200, { changed: true });
    });
    const response = await json(dispatch(request(session, "POST", "/api/v1/settings/password", VALID)));
    expect(response).toMatchObject({ status: 403, body: { error: { code: "forbidden" } } });
    expect(calls).toBe(0);
  });

  it.each(["owner", "admin", "member", "auditor"] as const)("allows the signed-in %s role", async (role) => {
    const session = await provision(role, `role-${role}`);
    const response = await json(dispatch(request(session, "POST", "/api/v1/settings/password", VALID)));
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ changed: true });
  });
});
