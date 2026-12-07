import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ROUTER_IMPORT_BUDGET_MS } from "../__fixtures__/test-budgets";
import type { HostRequest, HostResult } from "../types";

const dataDir = mkdtempSync(join(tmpdir(), "agentforge-mfa-handlers-"));
process.env.AGENTFORGE_DATA_DIR = dataDir;
process.env.MEDIA_ROOT = join(dataDir, "media");
process.env.AGENTFORGE_RUNTIME = "stub";
process.env.AGENTFORGE_SECRETS_KEY = "6".repeat(64);
delete process.env.AGENTFORGE_SETTINGS_PATH;
delete process.env.DATABASE_URL;
delete process.env.OPENAI_API_KEY;
delete process.env.AGENTFORGE_SERVER;

const PORTAL = "https://portal.example.test";
const ACCESS_TOKEN = "fixture-portal-access-token";
const REFRESH_TOKEN = "fixture-portal-refresh-token";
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

function rotated(role: "owner" | "admin" | "member" | "auditor" | null = "owner"): PortalRefreshOutcome {
  return {
    kind: "rotated",
    tokens: { accessToken: ACCESS_TOKEN, refreshToken: REFRESH_TOKEN, deviceId: null },
    role,
  };
}

async function provision(role: PortalRole, label: string): Promise<SessionRecord> {
  const { db, ensurePortalOwner } = await import("@agentforge/db");
  const { createSession } = await import("../auth/session");
  const identity = {
    tenantId: `mfa-tenant-${label}`,
    orgId: `mfa-org-${label}`,
    userId: `mfa-user-${label}`,
  };
  await ensurePortalOwner(db, { ...identity, role });
  const session = createSession(identity);
  await store.create(session);
  return session;
}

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
  mockPortal(() => portalJson(200, {
    enabled: false,
    required: false,
    canEnroll: true,
    pending: false,
    signInMode: "password",
    recoveryCodesRemaining: 0,
  }));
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

describe("settings MFA routes", () => {
  it("answers 404 outside hosted server mode", async () => {
    vi.stubEnv("AGENTFORGE_SERVER", "");
    const session = await provision("owner", "local-owner");
    const response = await json(dispatch(request(session, "GET", "/api/v1/settings/mfa")));
    expect(response).toMatchObject({
      status: 404,
      body: { error: { code: "not_found", message: "Not available in local desk mode." } },
    });
  });

  it("answers 401 without a signed-in session", async () => {
    const response = await json(dispatch({
      method: "GET",
      path: "/api/v1/settings/mfa",
      query: {},
      params: {},
      headers: {},
    }));
    expect(response.status).toBe(401);
  });

  it("refuses service API-key actors with 403 before the proxy", async () => {
    const { db, ensurePortalOwner } = await import("@agentforge/db");
    const { createSession } = await import("../auth/session");
    const identity = { tenantId: "mfa-tenant-apikey", orgId: "mfa-org-apikey", userId: "apikey-mfa-service" };
    await ensurePortalOwner(db, { ...identity, role: "owner" });
    const session = createSession(identity);
    await store.create(session);
    let calls = 0;
    mockPortal(() => {
      calls += 1;
      return portalJson(200, {});
    });
    const response = await json(dispatch(request(session, "GET", "/api/v1/settings/mfa")));
    expect(response).toMatchObject({ status: 403, body: { error: { code: "forbidden" } } });
    expect(calls).toBe(0);
  });

  it.each(["owner", "admin", "member", "auditor"] as const)("allows the signed-in %s role", async (role) => {
    const session = await provision(role, `role-${role}`);
    const response = await json(dispatch(request(session, "GET", "/api/v1/settings/mfa")));
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ enabled: false, canEnroll: true, signInMode: "password" });
    expect(response.headers?.["cache-control"]).toBe("no-store");
  });

  it("proxies GET /settings/mfa with only the rotated access token", async () => {
    const session = await provision("owner", "proxy-get");
    const seenCalls: Array<{ url: string; init: RequestInit }> = [];
    mockPortal((url, init) => {
      seenCalls.push({ url, init });
      return portalJson(200, {
        enabled: true,
        required: false,
        canEnroll: false,
        pending: false,
        signInMode: "password",
        recoveryCodesRemaining: 6,
        accessToken: "must-never-leave-host",
        nested: { refresh_token: "must-never-leave-host" },
      });
    });
    const response = await json(dispatch(request(session, "GET", "/api/v1/settings/mfa")));
    expect(response.status).toBe(200);
    expect(seenCalls).toHaveLength(1);
    const seen = seenCalls[0];
    if (!seen) throw new Error("Portal fetch was not captured");
    expect(seen.url).toBe(`${PORTAL}/auth/mfa`);
    expect(seen.init.method).toBe("GET");
    expect((seen.init.headers as Record<string, string>).authorization).toBe(`Bearer ${ACCESS_TOKEN}`);
    expect(seen.init.redirect).toBe("error");
    expect(response.body).toMatchObject({ enabled: true, recoveryCodesRemaining: 6 });
    expect(JSON.stringify(response.body)).not.toContain("must-never-leave-host");
    expect(JSON.stringify(response.body)).not.toContain(ACCESS_TOKEN);
    expect(JSON.stringify(response.body)).not.toContain(REFRESH_TOKEN);
  });

  it("proxies setup, confirm, cancel, and disable to the frozen Portal endpoints", async () => {
    const session = await provision("owner", "proxy-flow");
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    mockPortal((url, init) => {
      calls.push({ url, method: init.method ?? "GET", body: typeof init.body === "string" ? JSON.parse(init.body) : null });
      if (url.endsWith("/setup")) {
        return portalJson(200, {
          setupKey: "ABCDEF234567",
          formattedSetupKey: "ABCD EF23 4567",
          otpauthUri: "otpauth://totp/example",
          issuer: "Nultron",
          accountName: "owner@example.test",
          qrModules: ["101", "010", "101"],
          expiresAt: "2026-12-07T00:10:00.000Z",
        });
      }
      if (url.endsWith("/confirm")) return portalJson(200, { enabled: true, recoveryCodes: ["abcd-1234"], recoveryCodesRemaining: 8 });
      if (url.endsWith("/cancel")) return portalJson(200, { cancelled: true });
      return portalJson(200, { enabled: false });
    });

    const setup = await json(dispatch(request(session, "POST", "/api/v1/settings/mfa/setup", { password: "fixture-password" })));
    expect(setup.status).toBe(200);
    expect(setup.body).toMatchObject({ setupKey: "ABCDEF234567", qrModules: ["101", "010", "101"] });
    const confirm = await json(dispatch(request(session, "POST", "/api/v1/settings/mfa/confirm", { code: "123456" })));
    expect(confirm.status).toBe(200);
    expect(confirm.body).toMatchObject({ enabled: true, recoveryCodesRemaining: 8 });
    const cancel = await json(dispatch(request(session, "POST", "/api/v1/settings/mfa/cancel", {})));
    expect(cancel.status).toBe(200);
    expect(cancel.body).toEqual({ cancelled: true });
    const disable = await json(dispatch(request(session, "POST", "/api/v1/settings/mfa/disable", { password: "fixture-password", code: "abcd-1234" })));
    expect(disable.status).toBe(200);
    expect(disable.body).toEqual({ enabled: false });

    expect(calls.map((call) => `${call.method} ${call.url.replace(PORTAL, "")}`)).toEqual([
      "POST /auth/mfa/setup",
      "POST /auth/mfa/confirm",
      "POST /auth/mfa/cancel",
      "POST /auth/mfa/disable",
    ]);
    expect(calls[0]?.body).toEqual({ password: "fixture-password" });
    expect(calls[1]?.body).toEqual({ code: "123456" });
    expect(calls[2]?.body).toEqual({});
    expect(calls[3]?.body).toEqual({ password: "fixture-password", code: "abcd-1234" });
  });

  it.each([
    [400, "mfa_invalid", 400],
    [401, "session_required", 401],
    [403, "mfa_refused", 403],
    [403, "mfa_required", 403],
    [403, "mfa_password_mode_only", 403],
    [409, "mfa_already_enabled", 409],
    [429, "mfa_rate_limited", 429],
    [503, "mfa_busy", 503],
  ] as const)("maps Portal POST %s (%s) to host status %s", async (portalStatus, code, hostStatus) => {
    const session = await provision("owner", `error-${portalStatus}-${code}`);
    mockPortal(() => portalJson(portalStatus, { error: code }));
    const response = await json(dispatch(request(session, "POST", "/api/v1/settings/mfa/setup", {})));
    expect(response.status).toBe(hostStatus);
    expect(response.body).toMatchObject({ error: { code } });
    expect(JSON.stringify(response.body)).not.toContain(ACCESS_TOKEN);
  });

  it("keeps 401 on GET and POST cancel when Portal rejects the session and strips spaces from 6-digit codes", async () => {
    const session = await provision("owner", "get-401-and-spaces");
    mockPortal(() => portalJson(401, { error: "session_required" }));
    const getRes = await json(dispatch(request(session, "GET", "/api/v1/settings/mfa")));
    expect(getRes.status).toBe(401);
    const cancelRes = await json(dispatch(request(session, "POST", "/api/v1/settings/mfa/cancel", {})));
    expect(cancelRes.status).toBe(401);

    let forwardedCode: unknown = null;
    mockPortal((_url, init) => {
      forwardedCode = JSON.parse(String(init.body)).code;
      return portalJson(200, { enabled: true, recoveryCodes: [], recoveryCodesRemaining: 8 });
    });
    const confirmRes = await json(dispatch(request(session, "POST", "/api/v1/settings/mfa/confirm", { code: "123 456" })));
    expect(confirmRes.status).toBe(200);
    expect(forwardedCode).toBe("123456");
  });

  it("validates codes and passwords before any Portal call", async () => {
    const session = await provision("owner", "validation");
    let calls = 0;
    mockPortal(() => {
      calls += 1;
      return portalJson(200, {});
    });
    for (const [path, body] of [
      ["/api/v1/settings/mfa/setup", { password: 42 }],
      ["/api/v1/settings/mfa/confirm", { code: "12345" }],
      ["/api/v1/settings/mfa/disable", { code: "not a valid code!" }],
    ] as const) {
      const response = await json(dispatch(request(session, "POST", path, body)));
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ error: { code: "invalid_request" } });
    }
    expect(calls).toBe(0);
  });
});
