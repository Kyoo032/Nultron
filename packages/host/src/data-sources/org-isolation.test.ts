/**
 * Multi-org isolation and org-scoped Activity Log audit verification for F1 Data Sources.
 *
 * Under a multi-org partner tenant, Org A and Org B share the same `tenant_id` but hold distinct
 * `organization_id`s. Org B must never list, test, sync, disable, clear credentials of, or query
 * Org A's connectors, legacy NULL-org rows must fail closed, and every `data_source.*` audit event
 * must carry `org_id` so it is visible in its own organization's Activity Log query.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const dataDir = mkdtempSync(join(tmpdir(), "agentforge-ds-org-iso-"));
process.env.AGENTFORGE_DATA_DIR = dataDir;
process.env.MEDIA_ROOT = join(dataDir, "media");
process.env.AGENTFORGE_RUNTIME = "stub";
process.env.AGENTFORGE_SECRETS_KEY = "5b1e9d3c7a2f4086b1d9e5c3a7f20468d1b9e5c3a7f2046851d9e3c7a5b20f4c";
process.env.AGENTFORGE_SERVER = "1";
delete process.env.AGENTFORGE_SETTINGS_PATH;
delete process.env.DATABASE_URL;

import type { TenantContext } from "@agentforge/core";
import { dispatch } from "../router";
import { createSession } from "../auth/session";
import { createMemorySessionStore, type SessionStore } from "../auth/session-store";
import { listAuditEvents } from "../audit/store";
import type { HostJsonResult, HostRequest, HostResult } from "../types";
import { getDataSource, insertDataSource, listDataSources } from "./store";
import { syncDataSource } from "./sync";

const T0 = Date.UTC(2026, 11, 1, 9, 0, 0);
const PARTNER = "partner-multi-org";
const ORG_A = { tenantId: PARTNER, orgId: "org-alpha", userId: "owner-alpha" };
const ORG_B = { tenantId: PARTNER, orgId: "org-beta", userId: "owner-beta" };

let sessions: SessionStore;
const cookies: Record<"orgA" | "orgB", string> = { orgA: "", orgB: "" };
let sql: typeof import("@agentforge/db").sql;

type DataSourceBody = {
  dataSource?: { id: string };
  dataSources?: Array<{ id: string }>;
  error?: { code?: string; message?: string };
};

function body(result: HostResult): DataSourceBody {
  if (result.type !== "json") throw new Error(`expected json, got ${result.type}`);
  return (result as HostJsonResult).body as DataSourceBody;
}
function status(result: HostResult): number {
  if (result.type !== "json") throw new Error(`expected json, got ${result.type}`);
  return (result as HostJsonResult).status;
}

async function call(
  who: "orgA" | "orgB",
  method: string,
  path: string,
  requestBody?: unknown,
): Promise<HostResult> {
  const request: HostRequest = {
    method,
    path,
    query: {},
    params: {},
    headers: { cookie: cookies[who] },
    body: requestBody,
  };
  return dispatch(request, { serverMode: true, sessionStore: sessions, now: () => T0 });
}

beforeAll(async () => {
  const db = await import("@agentforge/db");
  sql = db.sql;
  await db.ensurePortalOwner(db.db, { ...ORG_A, role: "owner" });
  await db.ensurePortalOwner(db.db, { ...ORG_B, role: "owner" });
  sessions = createMemorySessionStore();
  for (const [key, identity] of [
    ["orgA", ORG_A],
    ["orgB", ORG_B],
  ] as const) {
    const session = createSession({ ...identity, now: T0 });
    await sessions.create(session);
    cookies[key] = `__Host-agentforge_session=${session.id}`;
  }
});

afterAll(() => {
  sql?.close();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("F1 data sources cross-organization isolation & audit orgId", () => {
  it("isolates list, test, sync, disable, and credential deletion across organizations in the same tenant", async () => {
    const created = await call("orgA", "POST", "/api/v1/data-sources", {
      name: "Alpha Bucket",
      kind: "s3",
      endpoint: "https://s3.alpha.example.com",
      region: "us-east-1",
      bucket: "alpha-reports",
      s3AccessKeyId: "AKIAALPHA",
      s3SecretAccessKey: "alpha-secret-key-9999",
    });
    expect(status(created)).toBe(201);
    const sourceId = body(created).dataSource?.id ?? "";
    expect(sourceId).toMatch(/^ds-/);

    // Org A sees its source; Org B sees nothing.
    expect(body(await call("orgA", "GET", "/api/v1/data-sources")).dataSources?.map((s) => s.id)).toEqual([
      sourceId,
    ]);
    expect(body(await call("orgB", "GET", "/api/v1/data-sources")).dataSources).toEqual([]);

    // Org B gets 404 on every mutation route targeting Org A's source id.
    for (const [method, path] of [
      ["POST", `/api/v1/data-sources/${sourceId}/test`],
      ["POST", `/api/v1/data-sources/${sourceId}/sync`],
      ["POST", `/api/v1/data-sources/${sourceId}/disable`],
      ["DELETE", `/api/v1/data-sources/${sourceId}/credentials`],
    ] as const) {
      const res = await call("orgB", method, path, {});
      expect(status(res), `${method} ${path}`).toBe(404);
      expect(body(res).error?.code, `${method} ${path}`).toBe("not_found");
    }

    // Org A's source is untouched (still active with credentials intact).
    const stillActive = getDataSource({ tenantId: PARTNER, organizationId: ORG_A.orgId }, sourceId);
    expect(stillActive.status).toBe("active");
    expect(stillActive.secret_last4).toBe("9999");

    // Org A's test (fails allowlist), sync (fails allowlist), disable, and credential delete all audit with org_id.
    await call("orgA", "POST", `/api/v1/data-sources/${sourceId}/test`, {});
    await call("orgA", "POST", `/api/v1/data-sources/${sourceId}/sync`, {});
    await call("orgA", "POST", `/api/v1/data-sources/${sourceId}/disable`, {});
    await call("orgA", "DELETE", `/api/v1/data-sources/${sourceId}/credentials`);

    const alphaEvents = listAuditEvents(sql, { tenantId: PARTNER, orgId: ORG_A.orgId });
    const alphaTargetEvents = alphaEvents.filter((e) => e.target_id === sourceId).reverse();
    expect(alphaTargetEvents.map((e) => e.event)).toEqual([
      "data_source.add",
      "data_source.access",
      "data_source.access",
      "data_source.change",
      "data_source.change",
    ]);
    expect(alphaTargetEvents.every((e) => e.org_id === ORG_A.orgId)).toBe(true);

    // Org B's audit log sees none of Org A's events.
    const betaEvents = listAuditEvents(sql, { tenantId: PARTNER, orgId: ORG_B.orgId });
    expect(betaEvents.filter((e) => e.target_id === sourceId)).toHaveLength(0);
  });

  it("fails closed on legacy NULL-org rows and blocks cross-org syncDataSource calls", async () => {
    const legacy = insertDataSource({
      tenantId: PARTNER,
      organizationId: null,
      kind: "s3",
      name: "Legacy Unscoped",
      config: { kind: "s3", endpoint: "https://s3.legacy.example.com", region: "us-east-1", bucket: "legacy" },
      secret: { kind: "s3", s3AccessKeyId: "k", s3SecretAccessKey: "secret-legacy" },
      secretLast4: "gacy",
      tableAllowlist: null,
      createdBy: null,
    });
    expect(listDataSources({ tenantId: PARTNER, organizationId: ORG_A.orgId }).some((r) => r.id === legacy.id)).toBe(
      false,
    );
    expect(listDataSources({ tenantId: PARTNER, organizationId: ORG_B.orgId }).some((r) => r.id === legacy.id)).toBe(
      false,
    );
    expect(() => getDataSource({ tenantId: PARTNER, organizationId: ORG_A.orgId }, legacy.id)).toThrow(/not found/i);

    const betaTenant: TenantContext = {
      tenantId: PARTNER,
      organizationId: ORG_B.orgId,
      workspaceId: "ws-beta",
      userId: ORG_B.userId,
      role: "owner",
    };
    const alphaRow = insertDataSource({
      tenantId: PARTNER,
      organizationId: ORG_A.orgId,
      kind: "s3",
      name: "Alpha Direct Sync Guard",
      config: { kind: "s3", endpoint: "https://s3.alpha.example.com", region: "us-east-1", bucket: "alpha2" },
      secret: { kind: "s3", s3AccessKeyId: "k", s3SecretAccessKey: "secret-alpha2" },
      secretLast4: "pha2",
      tableAllowlist: null,
      createdBy: ORG_A.userId,
    });
    await expect(syncDataSource(betaTenant, alphaRow, { actorKind: "user", actorId: ORG_B.userId })).rejects.toMatchObject({
      code: "not_found",
      status: 404,
    });
  });

  it("returns 400 invalid_request with a human-readable message on invalid POST bodies instead of 500 raw Zod JSON", async () => {
    const cases: Array<{ label: string; payload: Record<string, unknown> }> = [
      { label: "empty body", payload: {} },
      { label: "blank name", payload: { name: "   ", kind: "s3" } },
      {
        label: "invalid s3 config",
        payload: { name: "Bad S3", kind: "s3", endpoint: "not-a-url", region: "", bucket: "" },
      },
      {
        label: "missing s3 secret",
        payload: {
          name: "No Secret S3",
          kind: "s3",
          endpoint: "https://s3.alpha.example.com",
          region: "us-east-1",
          bucket: "reports",
          s3AccessKeyId: "AKIAONLY",
        },
      },
      {
        label: "missing postgres password",
        payload: {
          name: "No Pass PG",
          kind: "postgres",
          host: "db.alpha.example.com",
          port: 5432,
          database: "app",
          user: "reader",
        },
      },
    ];
    for (const { label, payload } of cases) {
      const res = await call("orgA", "POST", "/api/v1/data-sources", payload);
      expect(status(res), label).toBe(400);
      const parsed = body(res);
      expect(parsed.error?.code, label).toBe("invalid_request");
      const msg = parsed.error?.message ?? "";
      expect(msg, label).toMatch(/^Invalid data source input:/);
      expect(msg.trimStart().startsWith("["), `${label} must not dump raw Zod JSON array`).toBe(false);
    }
  });
});
