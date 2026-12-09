/**
 * Formal invariant & property suite for hosted assigned-endpoint self-service gateway keys
 * (SR-216 / SR-290 / SR-297, Option 1a).
 *
 * Drives the real host `dispatch`, SQLite `auth_sessions`, sealed `settings` store, `rotateWrapKey`,
 * and real loopback HTTP stand-ins for the default gateway, two operator-assigned gateways, and
 * the Portal (`/auth/token` + `/auth/step-up`). Also runs a TypeScript AST scan over
 * `packages/host/src/**` so every `withAssignedGatewayEndpoint` call binds its paired key.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { wrappingKeyFromSecret } from "@agentforge/core";
import fc from "fast-check";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const tempDir = mkdtempSync(join(tmpdir(), "agentforge-gw-key-isolation-"));
const WRAP_KEY_A = "8e3b1f5c9a7d4206b4e8c1a3d5f70924e6b8a2c4f0d1e3a5c7b9d2f4e6a8c012";
const WRAP_KEY_B = "1c5a9e3b7d2f4086a1c3e5b7d9f20468c0e2a4b6d8f1c3e5a7b9d0f2e4a6c834";

const originalEnv = {
  AGENTFORGE_DATA_DIR: process.env.AGENTFORGE_DATA_DIR,
  AGENTFORGE_DB_PATH: process.env.AGENTFORGE_DB_PATH,
  AGENTFORGE_SERVER: process.env.AGENTFORGE_SERVER,
  AGENTFORGE_SECRETS_KEY: process.env.AGENTFORGE_SECRETS_KEY,
  AGENTFORGE_RUNTIME: process.env.AGENTFORGE_RUNTIME,
  AGENTFORGE_GATEWAY_URL: process.env.AGENTFORGE_GATEWAY_URL,
  AGENTFORGE_PORTAL_URL: process.env.AGENTFORGE_PORTAL_URL,
  AGENTFORGE_GATEWAY_NAMES: process.env.AGENTFORGE_GATEWAY_NAMES,
  DATABASE_URL: process.env.DATABASE_URL,
  OPENAI_API_KEY: process.env.OPENAI_API_KEY,
};

type GatewayHit = { readonly path: string; readonly auth: string | undefined };
type MockGateway = {
  readonly baseUrl: string;
  readonly accepted: Set<string>;
  readonly hits: GatewayHit[];
  close(): Promise<void>;
};

async function startMockGateway(initialKeys: string[], modelId: string): Promise<MockGateway> {
  const accepted = new Set(initialKeys);
  const hits: GatewayHit[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const auth = req.headers.authorization;
    hits.push({ path: req.url ?? "", auth });
    if (req.url === "/v1/models") {
      const token = auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length) : "";
      if (token && accepted.has(token)) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: modelId, object: "model" }] }));
      } else {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Invalid key" } }));
      }
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    accepted,
    hits,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

type PortalUserState = {
  tenantId: string;
  orgId: string;
  userId: string;
  role: "owner" | "admin" | "member";
  gatewayEndpoint: string | null;
  gatewayKey: string | null;
};

type MockPortal = {
  readonly baseUrl: string;
  readonly usersByRefresh: Map<string, PortalUserState>;
  readonly validPassword: string;
  close(): Promise<void>;
};

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

async function startMockPortal(): Promise<MockPortal> {
  const usersByRefresh = new Map<string, PortalUserState>();
  const validPassword = "CorrectHorseBatteryStaple!";
  let counter = 0;

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const body = await readJsonBody(req);
    if (req.method === "POST" && req.url === "/auth/token") {
      const refresh = typeof body.refresh_token === "string" ? body.refresh_token : "";
      const state = usersByRefresh.get(refresh);
      if (!state) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_grant", reason: "refresh_expired" }));
        return;
      }
      counter += 1;
      const nextRefresh = `rt_${state.userId}_${counter}`;
      usersByRefresh.set(nextRefresh, state);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          access_token: `at_${state.userId}_${counter}`,
          refresh_token: nextRefresh,
          token_type: "Bearer",
          expires_in: 900,
          refresh_expires_in: 86400,
          session_id: `ps_${state.userId}`,
          device_id: typeof body.device_id === "string" ? body.device_id : `dev_${state.userId}`,
          user_id: state.userId,
          org_id: state.orgId,
          tenant_id: state.tenantId,
          role: state.role,
          gateway_endpoint: state.gatewayEndpoint,
          gateway_key: state.gatewayKey,
        }),
      );
      return;
    }
    if (req.method === "POST" && req.url === "/auth/step-up") {
      if (body.password === validPassword && typeof body.action === "string") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, action: body.action }));
      } else {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "step_up_refused" }));
      }
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    usersByRefresh,
    validPassword,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

let defaultGw: MockGateway;
let assignedGwA: MockGateway;
let assignedGwB: MockGateway;
let mockPortal: MockPortal;

const TOKO_ORG_KEY = "sk-default-gateway-org-key-0001";
const PUSAT_PORTAL_KEY_1 = "sk-pusat-portal-issued-key-0001";
const PUSAT_PORTAL_KEY_2 = "sk-pusat-portal-issued-key-0002";
const PUSAT_SELF_KEY_1 = "sk-pusat-user-self-serve-key-0001";
const PUSAT_SELF_KEY_2 = "sk-pusat-user-self-serve-key-0002";
const PUSAT_RACED_KEY = "sk-pusat-user-raced-key-0003";
const OTHER_EP_KEY = "sk-other-endpoint-key-0001";

const TENANT_ID = "tnt_isolation_test";
const ORG_SHARED = "org_shared_company";
const ORG_PUSAT_FRESH = "org_pusat02";
const ORG_PUSAT_MIGRATED = "org_pusat01";

const USER_BOB_DEFAULT = "usr_bob_toko";
const USER_ALICE_ASSIGNED = "usr_alice_pusat";
const USER_CAROL_SAME_ORG = "usr_carol_pusat";
const USER_PUSAT_FRESH = "usr_pusat02";
const USER_PUSAT_MIGRATED = "usr_pusat01";
const USER_PUSAT_RACE = "usr_pusat_race";

let dbModule: typeof import("@agentforge/db");
let routerModule: typeof import("./router");
let authModule: typeof import("./auth");
let settingsStoreModule: typeof import("./settings-store");
let wrapRotationModule: typeof import("./wrap-key-rotation");
let cookieName: string;

const sessionsByUser = new Map<string, string>();
let clockMs = Date.now();

async function mintHostedSession(state: PortalUserState): Promise<string> {
  await dbModule.ensurePortalOwner(dbModule.db, {
    tenantId: state.tenantId,
    orgId: state.orgId,
    userId: state.userId,
    role: state.role,
  });
  const refresh = `rt_init_${state.userId}_${clockMs}`;
  mockPortal.usersByRefresh.set(refresh, state);
  const session = authModule.createSession({
    tenantId: state.tenantId,
    orgId: state.orgId,
    userId: state.userId,
    gatewayEndpoint: state.gatewayEndpoint,
    now: clockMs,
  });
  const vault = authModule.hostTokenVault();
  const store = authModule.hostSessionStore();
  const secrets = authModule.createSessionSecrets(() => wrappingKeyFromSecret(process.env.AGENTFORGE_SECRETS_KEY!));
  const sealedRefresh = secrets.seal(session.id, { refreshToken: refresh, deviceId: `dev_${state.userId}` });
  await store.create(session, sealedRefresh, state.gatewayKey);
  await vault.put(session.id, {
    refreshToken: refresh,
    accessToken: `at_init_${state.userId}`,
    deviceId: `dev_${state.userId}`,
  });
  sessionsByUser.set(state.userId, session.id);
  return session.id;
}

async function api(
  userId: string,
  method: string,
  path: string,
  body?: unknown,
  opts?: { now?: number; workspaceId?: string },
): Promise<{ status: number; body: Record<string, unknown> }> {
  const sessionId = sessionsByUser.get(userId);
  if (!sessionId) throw new Error(`No session for ${userId}`);
  const result = await routerModule.dispatch(
    {
      method,
      path,
      query: {},
      params: {},
      headers: { cookie: `${cookieName}=${sessionId}` },
      workspaceId: opts?.workspaceId,
      body,
    },
    { serverMode: true, now: () => opts?.now ?? clockMs },
  );
  if (result.type !== "json") throw new Error(`Expected json response for ${method} ${path}, got ${result.type}`);
  return { status: result.status, body: result.body as Record<string, unknown> };
}

function gatewayOf(body: Record<string, unknown>): {
  status: string;
  allowed: boolean;
  endpoint: string;
  endpointLocked: boolean;
} {
  return body.gateway as { status: string; allowed: boolean; endpoint: string; endpointLocked: boolean };
}

beforeAll(async () => {
  defaultGw = await startMockGateway([TOKO_ORG_KEY], "toko-model");
  assignedGwA = await startMockGateway(
    [PUSAT_PORTAL_KEY_1, PUSAT_PORTAL_KEY_2, PUSAT_SELF_KEY_1, PUSAT_SELF_KEY_2, PUSAT_RACED_KEY],
    "pusat-model",
  );
  assignedGwB = await startMockGateway([OTHER_EP_KEY], "other-ep-model");
  mockPortal = await startMockPortal();

  process.env.AGENTFORGE_DATA_DIR = tempDir;
  process.env.AGENTFORGE_DB_PATH = join(tempDir, "host.db");
  process.env.AGENTFORGE_SERVER = "1";
  process.env.AGENTFORGE_SECRETS_KEY = WRAP_KEY_A;
  process.env.AGENTFORGE_GATEWAY_URL = defaultGw.baseUrl;
  process.env.AGENTFORGE_PORTAL_URL = mockPortal.baseUrl;
  process.env.AGENTFORGE_GATEWAY_NAMES = JSON.stringify({
    [assignedGwA.baseUrl]: "Assigned Pusat",
    [assignedGwB.baseUrl]: "Assigned Beta",
  });
  delete process.env.AGENTFORGE_RUNTIME;
  delete process.env.DATABASE_URL;
  delete process.env.OPENAI_API_KEY;

  dbModule = await import("@agentforge/db");
  routerModule = await import("./router");
  authModule = await import("./auth");
  settingsStoreModule = await import("./settings-store");
  wrapRotationModule = await import("./wrap-key-rotation");
  cookieName = authModule.sessionCookieName({ secure: true });

  await mintHostedSession({
    tenantId: TENANT_ID,
    orgId: ORG_SHARED,
    userId: USER_BOB_DEFAULT,
    role: "owner",
    gatewayEndpoint: null,
    gatewayKey: null,
  });
  await mintHostedSession({
    tenantId: TENANT_ID,
    orgId: ORG_SHARED,
    userId: USER_ALICE_ASSIGNED,
    role: "owner",
    gatewayEndpoint: assignedGwA.baseUrl,
    gatewayKey: null,
  });
  await mintHostedSession({
    tenantId: TENANT_ID,
    orgId: ORG_SHARED,
    userId: USER_CAROL_SAME_ORG,
    role: "owner",
    gatewayEndpoint: assignedGwA.baseUrl,
    gatewayKey: null,
  });
  await mintHostedSession({
    tenantId: TENANT_ID,
    orgId: ORG_PUSAT_FRESH,
    userId: USER_PUSAT_FRESH,
    role: "owner",
    gatewayEndpoint: assignedGwA.baseUrl,
    gatewayKey: null,
  });
  await mintHostedSession({
    tenantId: TENANT_ID,
    orgId: ORG_PUSAT_MIGRATED,
    userId: USER_PUSAT_MIGRATED,
    role: "owner",
    gatewayEndpoint: assignedGwA.baseUrl,
    gatewayKey: PUSAT_PORTAL_KEY_1,
  });
  await mintHostedSession({
    tenantId: TENANT_ID,
    orgId: ORG_PUSAT_FRESH,
    userId: USER_PUSAT_RACE,
    role: "owner",
    gatewayEndpoint: assignedGwA.baseUrl,
    gatewayKey: null,
  });

  // Seed Bob's default-gateway org key via the real POST /api/v1/settings path.
  const bobSave = await api(USER_BOB_DEFAULT, "POST", "/api/v1/settings", { openaiApiKey: TOKO_ORG_KEY, password: mockPortal.validPassword });
  expect(bobSave.status).toBe(200);
});

afterAll(async () => {
  await Promise.allSettled([defaultGw?.close(), assignedGwA?.close(), assignedGwB?.close(), mockPortal?.close()]);
  try {
    dbModule?.sql?.close();
  } catch {
    // ignore
  }
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    // ignore
  }
});

describe("hosted assigned-endpoint self-service gateway key invariants (SR-297 / Option 1a)", () => {
  it("I1+I2: fresh Pusat user (no portal key) probes ONLY Pusat, never Toko, and opens the gate with first-key waiver", async () => {
    const defaultHitsBefore = defaultGw.hits.length;
    const assignedHitsBefore = assignedGwA.hits.length;

    const before = await api(USER_PUSAT_FRESH, "GET", "/api/v1/settings");
    expect(before.status).toBe(200);
    expect(gatewayOf(before.body)).toMatchObject({
      status: "needs_key",
      allowed: false,
      endpoint: assignedGwA.baseUrl,
    });
    expect(before.body.hasOpenai).toBe(false);
    expect(before.body.runtime).toBe("stub");

    // First-key onboarding paste: NO step-up proof required, NO confirmKeyReplace required.
    const saved = await api(USER_PUSAT_FRESH, "POST", "/api/v1/settings", {
      openaiApiKey: PUSAT_SELF_KEY_1,
      password: mockPortal.validPassword,
    });
    expect(saved.status).toBe(200);
    expect(gatewayOf(saved.body)).toMatchObject({
      status: "ok",
      allowed: true,
      endpoint: assignedGwA.baseUrl,
    });
    expect(saved.body.hasOpenai).toBe(true);
    expect(saved.body.runtime).toBe("ai");
    expect(typeof saved.body.openaiKeyFingerprint).toBe("string");

    // Default gateway (Toko Token) MUST NOT have received the Pusat key.
    const newDefaultHits = defaultGw.hits.slice(defaultHitsBefore);
    expect(newDefaultHits.some((h) => h.auth === `Bearer ${PUSAT_SELF_KEY_1}`)).toBe(false);
    expect(newDefaultHits).toEqual([]);

    // Assigned gateway (Pusat Token) received the probe with the Pusat key.
    const newAssignedHits = assignedGwA.hits.slice(assignedHitsBefore);
    expect(newAssignedHits.some((h) => h.path === "/v1/models" && h.auth === `Bearer ${PUSAT_SELF_KEY_1}`)).toBe(true);

    // Subsequent GET /api/v1/settings and POST /api/v1/settings/gateway/check remain ok with that key.
    const after = await api(USER_PUSAT_FRESH, "GET", "/api/v1/settings");
    expect(after.status).toBe(200);
    expect(gatewayOf(after.body)).toMatchObject({ status: "ok", allowed: true, endpoint: assignedGwA.baseUrl });
    expect(after.body.hasOpenai).toBe(true);
    expect(after.body.runtime).toBe("ai");

    const recheck = await api(USER_PUSAT_FRESH, "POST", "/api/v1/settings/gateway/check");
    expect(recheck.status).toBe(200);
    expect(gatewayOf(recheck.body)).toMatchObject({ status: "ok", allowed: true, endpoint: assignedGwA.baseUrl });
  });

  it("I3+I4: org Toko key never leaks to assigned endpoint, and coworkers on the same org + same assigned endpoint stay strictly isolated", async () => {
    const defaultHitsBefore = defaultGw.hits.length;
    const assignedHitsBefore = assignedGwA.hits.length;

    // Carol is in ORG_SHARED (where Bob has TOKO_ORG_KEY saved), assigned to assignedGwA with no key.
    const carolBefore = await api(USER_CAROL_SAME_ORG, "GET", "/api/v1/settings");
    expect(carolBefore.status).toBe(200);
    expect(gatewayOf(carolBefore.body)).toMatchObject({
      status: "needs_key",
      allowed: false,
      endpoint: assignedGwA.baseUrl,
    });
    expect(carolBefore.body.hasOpenai).toBe(false);
    expect(carolBefore.body.runtime).toBe("stub");

    // Alice (same ORG_SHARED, same assignedGwA) saves her own Pusat key.
    const aliceSave = await api(USER_ALICE_ASSIGNED, "POST", "/api/v1/settings", {
      openaiApiKey: PUSAT_SELF_KEY_1,
      password: mockPortal.validPassword,
    });
    expect(aliceSave.status).toBe(200);
    expect(gatewayOf(aliceSave.body)).toMatchObject({
      status: "ok",
      allowed: true,
      endpoint: assignedGwA.baseUrl,
    });
    expect(aliceSave.body.hasOpenai).toBe(true);

    // Carol MUST STILL be needs_key (zero probes sent for Carol, never borrows Alice's key or Bob's Toko key).
    const assignedHitsAfterAlice = assignedGwA.hits.length;
    const carolCheck = await api(USER_CAROL_SAME_ORG, "POST", "/api/v1/settings/gateway/check");
    expect(carolCheck.status).toBe(200);
    expect(gatewayOf(carolCheck.body)).toMatchObject({
      status: "needs_key",
      allowed: false,
      endpoint: assignedGwA.baseUrl,
    });
    expect(assignedGwA.hits.length).toBe(assignedHitsAfterAlice);

    // Bob's org Toko key MUST STILL be intact on defaultGw, untouched by Alice's Pusat save.
    const bobCheck = await api(USER_BOB_DEFAULT, "POST", "/api/v1/settings/gateway/check");
    expect(bobCheck.status).toBe(200);
    expect(gatewayOf(bobCheck.body)).toMatchObject({
      status: "ok",
      allowed: true,
      endpoint: defaultGw.baseUrl,
    });

    // Neither gateway ever saw the wrong group's key.
    expect(defaultGw.hits.slice(defaultHitsBefore).some((h) => h.auth === `Bearer ${PUSAT_SELF_KEY_1}`)).toBe(false);
    expect(assignedGwA.hits.slice(assignedHitsBefore).some((h) => h.auth === `Bearer ${TOKO_ORG_KEY}`)).toBe(false);
  });

  it("I5: reassigning Alice from Endpoint A to Endpoint B (or clearing to default) never sends Endpoint A's saved key to Endpoint B or Toko", async () => {
    // Reassign Alice to assignedGwB via portal refresh (advance clock past PORTAL_CHECK_INTERVAL_MS).
    for (const state of mockPortal.usersByRefresh.values()) {
      if (state.userId === USER_ALICE_ASSIGNED) {
        state.gatewayEndpoint = assignedGwB.baseUrl;
        state.gatewayKey = null;
      }
    }
    clockMs += authModule.PORTAL_CHECK_INTERVAL_MS + 10_000;

    const gwBHitsBefore = assignedGwB.hits.length;
    const aliceOnB = await api(USER_ALICE_ASSIGNED, "POST", "/api/v1/settings/gateway/check");
    expect(aliceOnB.status).toBe(200);
    expect(gatewayOf(aliceOnB.body)).toMatchObject({
      status: "needs_key",
      allowed: false,
      endpoint: assignedGwB.baseUrl,
    });
    expect(assignedGwB.hits.slice(gwBHitsBefore)).toEqual([]);

    // Restore Alice back to assignedGwA; her Endpoint A key is still bound to Endpoint A.
    for (const state of mockPortal.usersByRefresh.values()) {
      if (state.userId === USER_ALICE_ASSIGNED) {
        state.gatewayEndpoint = assignedGwA.baseUrl;
        state.gatewayKey = null;
      }
    }
    clockMs += authModule.PORTAL_CHECK_INTERVAL_MS + 10_000;
    const aliceBackOnA = await api(USER_ALICE_ASSIGNED, "POST", "/api/v1/settings/gateway/check");
    expect(aliceBackOnA.status).toBe(200);
    expect(gatewayOf(aliceBackOnA.body)).toMatchObject({
      status: "ok",
      allowed: true,
      endpoint: assignedGwA.baseUrl,
    });
  });

  it("I6+I7+I8+I9+I10: migrated portal-key user sees hasOpenai=true, can rotate with step-up, rolls back on Pusat, clears without portal revival, and accepts a new operator-issued portal key", async () => {
    // I6: Migrated Pusat user with portal-issued key sees hasOpenai=true + fingerprint + ok.
    const checkInitial = await api(USER_PUSAT_MIGRATED, "POST", "/api/v1/settings/gateway/check");
    expect(checkInitial.status).toBe(200);
    expect(gatewayOf(checkInitial.body)).toMatchObject({
      status: "ok",
      allowed: true,
      endpoint: assignedGwA.baseUrl,
    });
    const initialSettings = await api(USER_PUSAT_MIGRATED, "GET", "/api/v1/settings");
    expect(initialSettings.status).toBe(200);
    expect(initialSettings.body.hasOpenai).toBe(true);
    expect(initialSettings.body.runtime).toBe("ai");
    expect(typeof initialSettings.body.openaiKeyFingerprint).toBe("string");
    const fpPortal1 = initialSettings.body.openaiKeyFingerprint;

    // I7: Rotating requires confirmKeyReplace + step-up proof (SEC-02).
    const noConfirm = await api(USER_PUSAT_MIGRATED, "POST", "/api/v1/settings", {
      openaiApiKey: PUSAT_SELF_KEY_2,
    });
    expect(noConfirm.status).toBe(400);

    const noProof = await api(USER_PUSAT_MIGRATED, "POST", "/api/v1/settings", {
      openaiApiKey: PUSAT_SELF_KEY_2,
      confirmKeyReplace: true,
    });
    expect(noProof.status).toBe(403);

    const defaultHitsBefore = defaultGw.hits.length;
    const rotated = await api(USER_PUSAT_MIGRATED, "POST", "/api/v1/settings", {
      openaiApiKey: PUSAT_SELF_KEY_2,
      confirmKeyReplace: true,
      password: mockPortal.validPassword,
    });
    expect(rotated.status).toBe(200);
    expect(gatewayOf(rotated.body)).toMatchObject({
      status: "ok",
      allowed: true,
      endpoint: assignedGwA.baseUrl,
    });
    expect(rotated.body.hasOpenai).toBe(true);
    expect(rotated.body.openaiKeyFingerprint).not.toBe(fpPortal1);
    expect(rotated.body.hasPreviousOpenaiKey).toBe(true);
    expect(rotated.body.previousOpenaiKeyFingerprint).toBe(fpPortal1);
    expect(defaultGw.hits.slice(defaultHitsBefore)).toEqual([]);

    // Even after a 10-min portal refresh that still carries PUSAT_PORTAL_KEY_1, user's PUSAT_SELF_KEY_2 stays active!
    clockMs += authModule.PORTAL_CHECK_INTERVAL_MS + 10_000;
    const assignedHitsBeforeCheck = assignedGwA.hits.length;
    const afterRefresh = await api(USER_PUSAT_MIGRATED, "POST", "/api/v1/settings/gateway/check");
    expect(afterRefresh.status).toBe(200);
    expect(gatewayOf(afterRefresh.body)).toMatchObject({ status: "ok", allowed: true });
    expect(
      assignedGwA.hits
        .slice(assignedHitsBeforeCheck)
        .some((h) => h.path === "/v1/models" && h.auth === `Bearer ${PUSAT_SELF_KEY_2}`),
    ).toBe(true);

    // I8: Rollback probes previous key (PUSAT_PORTAL_KEY_1) against Pusat, never Toko, and restores it.
    const defaultHitsBeforeRollback = defaultGw.hits.length;
    const rolled = await api(USER_PUSAT_MIGRATED, "POST", "/api/v1/settings/gateway/rollback", {
      password: mockPortal.validPassword,
    });
    expect(rolled.status).toBe(200);
    expect(gatewayOf(rolled.body)).toMatchObject({ status: "ok", allowed: true, endpoint: assignedGwA.baseUrl });
    expect(rolled.body.openaiKeyFingerprint).toBe(fpPortal1);
    expect(rolled.body.hasPreviousOpenaiKey).toBe(true);
    expect(defaultGw.hits.slice(defaultHitsBeforeRollback)).toEqual([]);

    // I9: Clear key ("Forget my key") suppresses the stale portal key with the same fingerprint.
    const cleared = await api(USER_PUSAT_MIGRATED, "POST", "/api/v1/settings/reset", {
      scope: "key",
      confirmKeyReplace: true,
      password: mockPortal.validPassword,
    });
    expect(cleared.status).toBe(200);
    expect(gatewayOf(cleared.body)).toMatchObject({
      status: "needs_key",
      allowed: false,
      endpoint: assignedGwA.baseUrl,
    });

    // Next GET /api/v1/settings MUST stay needs_key (stale PUSAT_PORTAL_KEY_1 does NOT resurrect).
    const afterClear = await api(USER_PUSAT_MIGRATED, "GET", "/api/v1/settings");
    expect(afterClear.status).toBe(200);
    expect(gatewayOf(afterClear.body)).toMatchObject({ status: "needs_key", allowed: false });
    expect(afterClear.body.hasOpenai).toBe(false);

    // I10: When an operator later issues a BRAND-NEW portal key (PUSAT_PORTAL_KEY_2), it takes effect on rotation!
    for (const state of mockPortal.usersByRefresh.values()) {
      if (state.userId === USER_PUSAT_MIGRATED) {
        state.gatewayKey = PUSAT_PORTAL_KEY_2;
      }
    }
    clockMs += authModule.PORTAL_CHECK_INTERVAL_MS + 10_000;
    const assignedHitsBeforeNewPortal = assignedGwA.hits.length;
    const afterNewPortal = await api(USER_PUSAT_MIGRATED, "POST", "/api/v1/settings/gateway/check");
    expect(afterNewPortal.status).toBe(200);
    expect(gatewayOf(afterNewPortal.body)).toMatchObject({
      status: "ok",
      allowed: true,
      endpoint: assignedGwA.baseUrl,
    });
    expect(
      assignedGwA.hits
        .slice(assignedHitsBeforeNewPortal)
        .some((h) => h.path === "/v1/models" && h.auth === `Bearer ${PUSAT_PORTAL_KEY_2}`),
    ).toBe(true);
  });

  it("I11: first-key probe race on a hosted assigned endpoint fails closed with 403 reauth_required", async () => {
    // Race two first-key saves for USER_PUSAT_RACE: while request 1 is probing, request 2 lands first.
    const slowGateway = await startMockGateway([PUSAT_SELF_KEY_1, PUSAT_RACED_KEY], "race-model");
    // Override with a custom slow server that delays the first probe until a second save finishes.
    await slowGateway.close();

    let releaseFirstProbe!: () => void;
    let firstProbeEntered!: () => void;
    const firstEnteredPromise = new Promise<void>((resolve) => {
      firstProbeEntered = resolve;
    });
    const firstGate = new Promise<void>((resolve) => {
      releaseFirstProbe = resolve;
    });
    let probeCount = 0;

    const raceServer = createServer(async (req, res) => {
      probeCount += 1;
      const myCall = probeCount;
      if (req.url === "/v1/models" && myCall === 1) {
        firstProbeEntered();
        await firstGate;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "race-model", object: "model" }] }));
    });
    await new Promise<void>((resolve) => raceServer.listen(0, "127.0.0.1", () => resolve()));
    const raceEndpoint = `http://127.0.0.1:${(raceServer.address() as AddressInfo).port}/v1`;

    try {
      await mintHostedSession({
        tenantId: TENANT_ID,
        orgId: ORG_PUSAT_FRESH,
        userId: "usr_pusat_race_isolated",
        role: "owner",
        gatewayEndpoint: raceEndpoint,
        gatewayKey: null,
      });

      const req1 = api("usr_pusat_race_isolated", "POST", "/api/v1/settings", {
        openaiApiKey: PUSAT_SELF_KEY_1,
        password: mockPortal.validPassword,
      });
      await Promise.race([
        firstEnteredPromise,
        req1.then((early) => {
          throw new Error(`Expected first-key probe to reach assigned raceServer, got early HTTP ${early.status}`);
        }),
      ]);

      // Second concurrent request lands its key while req1 is still waiting on the network probe.
      const req2 = await api("usr_pusat_race_isolated", "POST", "/api/v1/settings", {
        openaiApiKey: PUSAT_RACED_KEY,
        password: mockPortal.validPassword,
      });
      expect(req2.status).toBe(200);

      releaseFirstProbe();
      const res1 = await req1;
      expect(res1.status).toBe(403);
      expect((res1.body.error as { code?: string })?.code).toBe("reauth_required");

      // Winning key must still be PUSAT_RACED_KEY, not overwritten by req1.
      const finalSettings = await api("usr_pusat_race_isolated", "GET", "/api/v1/settings");
      expect(finalSettings.body.openaiKeyFingerprint).toBe(req2.body.openaiKeyFingerprint);
    } finally {
      await new Promise<void>((resolve) => raceServer.close(() => resolve()));
    }
  });

  it("I12: saved assigned-endpoint key works across multiple desks, survives wrap-key rotation, and never leaks in responses", async () => {
    // Create a second desk under ORG_PUSAT_FRESH; USER_PUSAT_FRESH's Pusat key must work there immediately.
    const secondDesk = await dbModule.createLocalWorkspace(
      dbModule.db,
      ORG_PUSAT_FRESH,
      "Second Pusat Desk",
      undefined,
      undefined,
      USER_PUSAT_FRESH,
    );
    const onSecondDesk = await api(USER_PUSAT_FRESH, "GET", "/api/v1/settings", undefined, {
      workspaceId: secondDesk.id,
    });
    expect(onSecondDesk.status).toBe(200);
    expect(gatewayOf(onSecondDesk.body)).toMatchObject({
      status: "ok",
      allowed: true,
      endpoint: assignedGwA.baseUrl,
    });
    expect(onSecondDesk.body.hasOpenai).toBe(true);
    expect(JSON.stringify(onSecondDesk.body)).not.toContain(PUSAT_SELF_KEY_1);

    // GET /api/v1/context must never expose the secret key.
    const ctx = await api(USER_PUSAT_FRESH, "GET", "/api/v1/context");
    expect(ctx.status).toBe(200);
    expect(JSON.stringify(ctx.body)).not.toContain(PUSAT_SELF_KEY_1);
    expect((ctx.body.tenant as Record<string, unknown>).gatewayEndpointKey).toBeUndefined();

    // Rotate wrap key WRAP_KEY_A -> WRAP_KEY_B and confirm the user's Pusat key still opens and works!
    const rotation = wrapRotationModule.rotateWrapKey({
      from: WRAP_KEY_A,
      to: WRAP_KEY_B,
    });
    expect(rotation.rotated).toContain(TENANT_ID);
    process.env.AGENTFORGE_SECRETS_KEY = WRAP_KEY_B;
    settingsStoreModule.resetSettingsCacheForTests();
    clockMs += authModule.PORTAL_CHECK_INTERVAL_MS + 10_000;

    const afterRotate = await api(USER_PUSAT_FRESH, "POST", "/api/v1/settings/gateway/check");
    expect(afterRotate.status).toBe(200);
    expect(gatewayOf(afterRotate.body)).toMatchObject({
      status: "ok",
      allowed: true,
      endpoint: assignedGwA.baseUrl,
    });
  });

  it("I15: after portal rotation, saving or clearing never resurrects fp1-era keys into the rollback slot", async () => {
    // Regression for the supersession hardening in saveUserEndpointKey / clearUserEndpointKey:
    // once the operator rotates the portal key (fp1 -> fp2), the fp1-era record is superseded and
    // neither a save nor a clear may carry its stale apiKey/previousApiKey forward.

    // --- save variant ---
    await mintHostedSession({
      tenantId: TENANT_ID,
      orgId: ORG_PUSAT_MIGRATED,
      userId: "usr_harden_save",
      role: "owner",
      gatewayEndpoint: assignedGwA.baseUrl,
      gatewayKey: PUSAT_PORTAL_KEY_1,
    });
    const rotated = await api("usr_harden_save", "POST", "/api/v1/settings", {
      openaiApiKey: PUSAT_SELF_KEY_2,
      confirmKeyReplace: true,
      password: mockPortal.validPassword,
    });
    expect(rotated.status).toBe(200);
    expect(rotated.body.hasPreviousOpenaiKey).toBe(true);

    // Operator rotates the portal key fp1 -> fp2 on the same endpoint; the next portal refresh
    // propagates it into the session (the same path I10 drives).
    for (const state of mockPortal.usersByRefresh.values()) {
      if (state.userId === "usr_harden_save") {
        state.gatewayKey = PUSAT_PORTAL_KEY_2;
      }
    }
    clockMs += authModule.PORTAL_CHECK_INTERVAL_MS + 10_000;
    const propagated = await api("usr_harden_save", "POST", "/api/v1/settings/gateway/check");
    expect(propagated.status).toBe(200);

    // The user re-saves the now-active portal key itself. The fp1-era previousApiKey must NOT survive.
    const resave = await api("usr_harden_save", "POST", "/api/v1/settings", {
      openaiApiKey: PUSAT_PORTAL_KEY_2,
      confirmKeyReplace: true,
      password: mockPortal.validPassword,
    });
    expect(resave.status).toBe(200);
    expect(resave.body.hasPreviousOpenaiKey).toBe(false);
    const saveRecord = settingsStoreModule.loadUserEndpointKeyRecord(
      { tenantId: TENANT_ID, userId: "usr_harden_save" },
      assignedGwA.baseUrl,
    );
    expect(saveRecord?.previousApiKey).toBeUndefined();
    const rollbackAfterSave = await api("usr_harden_save", "POST", "/api/v1/settings/gateway/rollback", {
      password: mockPortal.validPassword,
    });
    expect(rollbackAfterSave.status).toBe(404);

    // --- clear variant ---
    await mintHostedSession({
      tenantId: TENANT_ID,
      orgId: ORG_PUSAT_MIGRATED,
      userId: "usr_harden_clear",
      role: "owner",
      gatewayEndpoint: assignedGwA.baseUrl,
      gatewayKey: PUSAT_PORTAL_KEY_1,
    });
    const rotatedClear = await api("usr_harden_clear", "POST", "/api/v1/settings", {
      openaiApiKey: PUSAT_SELF_KEY_2,
      confirmKeyReplace: true,
      password: mockPortal.validPassword,
    });
    expect(rotatedClear.status).toBe(200);
    expect(rotatedClear.body.hasPreviousOpenaiKey).toBe(true);

    for (const state of mockPortal.usersByRefresh.values()) {
      if (state.userId === "usr_harden_clear") {
        state.gatewayKey = PUSAT_PORTAL_KEY_2;
      }
    }
    clockMs += authModule.PORTAL_CHECK_INTERVAL_MS + 10_000;
    const propagatedClear = await api("usr_harden_clear", "POST", "/api/v1/settings/gateway/check");
    expect(propagatedClear.status).toBe(200);

    const cleared = await api("usr_harden_clear", "POST", "/api/v1/settings/reset", {
      scope: "key",
      confirmKeyReplace: true,
      password: mockPortal.validPassword,
    });
    expect(cleared.status).toBe(200);
    const clearRecord = settingsStoreModule.loadUserEndpointKeyRecord(
      { tenantId: TENANT_ID, userId: "usr_harden_clear" },
      assignedGwA.baseUrl,
    );
    // The fp1-era keys (the operator's retired PORTAL_KEY_1 and the user's own pre-rotation
    // SELF_KEY_2) never land in the rollback slot; at most the currently active fp2 portal key
    // is retained, exactly as the hardening specifies.
    expect(clearRecord?.previousApiKey).not.toBe(PUSAT_PORTAL_KEY_1);
    expect(clearRecord?.previousApiKey).not.toBe(PUSAT_SELF_KEY_2);
    const rollbackAfterClear = await api("usr_harden_clear", "POST", "/api/v1/settings/gateway/rollback", {
      password: mockPortal.validPassword,
    });
    if (rollbackAfterClear.status === 200) {
      // A rollback may only ever restore the current fp2 portal key, never an fp1-era key.
      const afterRollback = await api("usr_harden_clear", "GET", "/api/v1/settings");
      expect(JSON.stringify(afterRollback.body)).not.toContain("sk-pusat-portal-issued-key-0001");
      const restored = settingsStoreModule.loadUserEndpointKeyRecord(
        { tenantId: TENANT_ID, userId: "usr_harden_clear" },
        assignedGwA.baseUrl,
      );
      expect(restored?.apiKey).toBe(PUSAT_PORTAL_KEY_2);
    } else {
      expect(rollbackAfterClear.status).toBe(404);
    }
  });

  it("I16: mid-probe endpoint reassignment during a first-key save fails closed with 403 reauth_required", async () => {
    let releaseProbe!: () => void;
    let probeEntered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      probeEntered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    let probeCount = 0;
    const slowServer = createServer(async (req, res) => {
      probeCount += 1;
      if (req.url === "/v1/models" && probeCount === 1) {
        probeEntered();
        await gate;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "reassign-model", object: "model" }] }));
    });
    await new Promise<void>((resolve) => slowServer.listen(0, "127.0.0.1", () => resolve()));
    const slowEndpoint = `http://127.0.0.1:${(slowServer.address() as AddressInfo).port}/v1`;

    try {
      await mintHostedSession({
        tenantId: TENANT_ID,
        orgId: ORG_PUSAT_FRESH,
        userId: "usr_pusat_reassigned",
        role: "owner",
        gatewayEndpoint: slowEndpoint,
        gatewayKey: null,
      });

      const req1 = api("usr_pusat_reassigned", "POST", "/api/v1/settings", {
        openaiApiKey: PUSAT_SELF_KEY_1,
        password: mockPortal.validPassword,
      });
      await Promise.race([
        enteredPromise,
        req1.then((early) => {
          throw new Error(`Expected first-key probe to reach slowServer, got early HTTP ${early.status}`);
        }),
      ]);

      // Operator reassigns the session to a different endpoint while the probe is in flight.
      const store = authModule.hostSessionStore();
      const sessionId = sessionsByUser.get("usr_pusat_reassigned")!;
      const sealed = await store.readRefreshSealed(sessionId);
      clockMs += 1_000;
      await store.recordRotation(sessionId, clockMs, sealed, assignedGwB.baseUrl, null);

      releaseProbe();
      const res1 = await req1;
      expect(res1.status).toBe(403);
      expect((res1.body.error as { code?: string })?.code).toBe("reauth_required");

      // No key may be written for the old endpoint.
      const record = settingsStoreModule.loadUserEndpointKeyRecord(
        { tenantId: TENANT_ID, userId: "usr_pusat_reassigned" },
        slowEndpoint,
      );
      expect(record).toBeNull();
    } finally {
      await new Promise<void>((resolve) => slowServer.close(() => resolve()));
    }
  });

  it("I17: mid-probe portal key rotation during rollback fails closed with 404 no_previous_key", async () => {
    // The rollback probe of the previous key is held in flight while the operator rotates the
    // portal key fp1 -> fp2; the post-probe fingerprint re-read must supersede the record so the
    // rollback never restores an fp1-era key over the new portal key.
    let releaseProbe!: () => void;
    let probeEntered!: () => void;
    let holdProbe = false;
    const enteredPromise = new Promise<void>((resolve) => {
      probeEntered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    const slowServer = createServer(async (req, res) => {
      if (req.url === "/v1/models" && holdProbe) {
        probeEntered();
        await gate;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "rollback-race-model", object: "model" }] }));
    });
    await new Promise<void>((resolve) => slowServer.listen(0, "127.0.0.1", () => resolve()));
    const slowEndpoint = `http://127.0.0.1:${(slowServer.address() as AddressInfo).port}/v1`;

    try {
      await mintHostedSession({
        tenantId: TENANT_ID,
        orgId: ORG_PUSAT_MIGRATED,
        userId: "usr_rollback_race",
        role: "owner",
        gatewayEndpoint: slowEndpoint,
        gatewayKey: PUSAT_PORTAL_KEY_1,
      });
      const rotated = await api("usr_rollback_race", "POST", "/api/v1/settings", {
        openaiApiKey: PUSAT_SELF_KEY_2,
        confirmKeyReplace: true,
        password: mockPortal.validPassword,
      });
      expect(rotated.status).toBe(200);
      expect(rotated.body.hasPreviousOpenaiKey).toBe(true);
      const fpSelfKey = rotated.body.openaiKeyFingerprint;

      holdProbe = true;
      const req1 = api("usr_rollback_race", "POST", "/api/v1/settings/gateway/rollback", {
        password: mockPortal.validPassword,
      });
      await Promise.race([
        enteredPromise,
        req1.then((early) => {
          throw new Error(`Expected rollback probe to reach slowServer, got early HTTP ${early.status}`);
        }),
      ]);

      // Operator rotates the portal key on the same endpoint while the rollback probe is in flight.
      const store = authModule.hostSessionStore();
      const sessionId = sessionsByUser.get("usr_rollback_race")!;
      const sealed = await store.readRefreshSealed(sessionId);
      clockMs += 1_000;
      await store.recordRotation(sessionId, clockMs, sealed, slowEndpoint, PUSAT_PORTAL_KEY_2);

      releaseProbe();
      const res1 = await req1;
      expect(res1.status).toBe(404);
      expect((res1.body.error as { code?: string })?.code).toBe("no_previous_key");

      // The rollback never rewrote the record: the fp1-era previous key is not restored over the
      // new portal key, and the user's own key stays exactly what the save wrote.
      const record = settingsStoreModule.loadUserEndpointKeyRecord(
        { tenantId: TENANT_ID, userId: "usr_rollback_race" },
        slowEndpoint,
      );
      expect(record?.apiKey).toBe(PUSAT_SELF_KEY_2);
      expect(fpSelfKey).toBe(rotated.body.openaiKeyFingerprint);
    } finally {
      await new Promise<void>((resolve) => slowServer.close(() => resolve()));
    }
  });

  it("I13: AST scan proves every production withAssignedGatewayEndpoint call binds its paired key and resolveKeyProbeEndpoint never reroutes to pinnedGatewayBaseUrl", () => {
    const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
    const hostSrc = join(repoRoot, "packages", "host", "src");

    const tsFiles: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === "node_modules" || entry.name === "__fixtures__") continue;
          walk(full);
        } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
          tsFiles.push(full);
        }
      }
    };
    walk(hostSrc);

    const unkeyedCalls: string[] = [];
    let totalCalls = 0;

    for (const file of tsFiles) {
      const text = readFileSync(file, "utf8");
      if (!text.includes("withAssignedGatewayEndpoint")) continue;
      const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node) => {
        if (
          ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === "withAssignedGatewayEndpoint"
        ) {
          totalCalls += 1;
          if (node.arguments.length < 3) {
            const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
            const rel = relative(repoRoot, file).split(sep).join("/");
            unkeyedCalls.push(`${rel}:${line + 1}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }

    expect(totalCalls).toBeGreaterThanOrEqual(5);
    expect(unkeyedCalls).toEqual([]);

    // Verify `resolveKeyProbeEndpoint` in `handlers/settings.ts` never redirects assigned endpoints to `pinnedGatewayBaseUrl()`.
    const settingsPath = join(hostSrc, "handlers", "settings.ts");
    const settingsSource = readFileSync(settingsPath, "utf8");
    const settingsSf = ts.createSourceFile(settingsPath, settingsSource, ts.ScriptTarget.Latest, true);
    let foundProbeFn = false;
    let callsPinned = false;
    const inspectSettings = (node: ts.Node) => {
      if (ts.isFunctionDeclaration(node) && node.name?.text === "resolveKeyProbeEndpoint") {
        foundProbeFn = true;
        const bodyText = node.getText(settingsSf);
        if (bodyText.includes("pinnedGatewayBaseUrl")) {
          callsPinned = true;
        }
      }
      ts.forEachChild(node, inspectSettings);
    };
    inspectSettings(settingsSf);
    expect(foundProbeFn).toBe(true);
    expect(callsPinned).toBe(false);
  });

  it("I14: fast-check randomized multi-user/multi-endpoint state sequences never cross-leak keys between endpoints or users", async () => {
    const ENDPOINTS = [assignedGwA.baseUrl, assignedGwB.baseUrl] as const;
    const USERS = ["usr_fc_1", "usr_fc_2"] as const;

    // Mint sessions for both generated-test users in the same org (with Bob's Toko key present in ORG_SHARED).
    const portalState = new Map<string, PortalUserState>();
    for (const userId of USERS) {
      const state: PortalUserState = {
        tenantId: TENANT_ID,
        orgId: ORG_SHARED,
        userId,
        role: "owner",
        gatewayEndpoint: ENDPOINTS[0],
        gatewayKey: null,
      };
      portalState.set(userId, state);
      await mintHostedSession(state);
    }

    // Reference model matching Option 1a spec: per-(user, endpoint) key record + portal key state.
    type ModelRec = { apiKey: string | null; cleared: boolean; portalFp: string | null };
    const modelRecords = new Map<string, ModelRec>();
    const recKey = (u: string, ep: string) => `${u}::${ep}`;
    const expectedActiveKey = (u: string): string | null => {
      const st = portalState.get(u)!;
      const ep = st.gatewayEndpoint;
      if (!ep) return TOKO_ORG_KEY;
      const rec = modelRecords.get(recKey(u, ep));
      const pKey = st.gatewayKey;
      if (!rec) return pKey;
      if (pKey && pKey !== rec.portalFp) return pKey;
      return rec.cleared ? null : rec.apiKey;
    };

    type Op =
      | { kind: "save"; user: (typeof USERS)[number]; key: string }
      | { kind: "clear"; user: (typeof USERS)[number] }
      | { kind: "portalIssue"; user: (typeof USERS)[number]; endpoint: (typeof ENDPOINTS)[number]; key: string | null };

    const opArb: fc.Arbitrary<Op> = fc.oneof(
      fc.record({
        kind: fc.constant("save" as const),
        user: fc.constantFrom(...USERS),
        key: fc.constantFrom("sk-fc-k1", "sk-fc-k2", "sk-fc-k3"),
      }),
      fc.record({
        kind: fc.constant("clear" as const),
        user: fc.constantFrom(...USERS),
      }),
      fc.record({
        kind: fc.constant("portalIssue" as const),
        user: fc.constantFrom(...USERS),
        endpoint: fc.constantFrom(...ENDPOINTS),
        key: fc.constantFrom<string | null>(null, "sk-fc-p1", "sk-fc-p2"),
      }),
    );

    // Accept all generated keys on their respective mock gateways.
    for (const k of ["sk-fc-k1", "sk-fc-k2", "sk-fc-k3", "sk-fc-p1", "sk-fc-p2"]) {
      assignedGwA.accepted.add(k);
      assignedGwB.accepted.add(k);
    }

    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 4, maxLength: 10 }), async (ops) => {
        for (const op of ops) {
          const st = portalState.get(op.user)!;
          const ep = st.gatewayEndpoint!;
          const targetGw = ep === assignedGwA.baseUrl ? assignedGwA : assignedGwB;
          const otherGw = ep === assignedGwA.baseUrl ? assignedGwB : assignedGwA;

          if (op.kind === "save") {
            const hadKey = Boolean(expectedActiveKey(op.user));
            const defaultBefore = defaultGw.hits.length;
            const otherBefore = otherGw.hits.length;
            const res = await api(op.user, "POST", "/api/v1/settings", {
              openaiApiKey: op.key,
              password: mockPortal.validPassword,
              ...(hadKey ? { confirmKeyReplace: true } : {}),
            });
            expect(res.status).toBe(200);
            expect(defaultGw.hits.slice(defaultBefore)).toEqual([]);
            expect(otherGw.hits.slice(otherBefore)).toEqual([]);
            modelRecords.set(recKey(op.user, ep), { apiKey: op.key, cleared: false, portalFp: st.gatewayKey });
          } else if (op.kind === "clear") {
            const res = await api(op.user, "POST", "/api/v1/settings/reset", {
              scope: "key",
              confirmKeyReplace: true,
              password: mockPortal.validPassword,
            });
            expect(res.status).toBe(200);
            modelRecords.set(recKey(op.user, ep), { apiKey: null, cleared: true, portalFp: st.gatewayKey });
          } else if (op.kind === "portalIssue") {
            st.gatewayEndpoint = op.endpoint;
            st.gatewayKey = op.key;
            clockMs += authModule.PORTAL_CHECK_INTERVAL_MS + 10_000;
          }

          // Check real host agrees with reference model for BOTH users!
          for (const u of USERS) {
            const want = expectedActiveKey(u);
            const uEp = portalState.get(u)!.gatewayEndpoint!;
            const uGw = uEp === assignedGwA.baseUrl ? assignedGwA : assignedGwB;
            const hitsBefore = uGw.hits.length;
            const check = await api(u, "POST", "/api/v1/settings/gateway/check");
            expect(check.status).toBe(200);
            const gw = gatewayOf(check.body);
            expect(gw.endpoint).toBe(uEp);
            if (want) {
              expect(gw.status).toBe("ok");
              expect(gw.allowed).toBe(true);
              expect(uGw.hits.slice(hitsBefore).some((h) => h.auth === `Bearer ${want}`)).toBe(true);
            } else {
              expect(gw.status).toBe("needs_key");
              expect(gw.allowed).toBe(false);
              expect(uGw.hits.slice(hitsBefore)).toEqual([]);
            }
            // Never sends org's Toko key to any assigned gateway.
            expect(uGw.hits.slice(hitsBefore).some((h) => h.auth === `Bearer ${TOKO_ORG_KEY}`)).toBe(false);
          }
        }
      }),
      { numRuns: 6 },
    );
  });
});
