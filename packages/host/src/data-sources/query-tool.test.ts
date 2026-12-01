/**
 * Regression: `query_data_source` must resolve a source by its display name, not only by the
 * generated `ds-` id — the model never sees the id (Settings shows names only), so an id-only
 * tool could never be aimed.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const dataDir = mkdtempSync(join(tmpdir(), "agentforge-querytool-"));
process.env.AGENTFORGE_DATA_DIR = dataDir;
process.env.MEDIA_ROOT = join(dataDir, "media");
process.env.AGENTFORGE_RUNTIME = "stub";
process.env.AGENTFORGE_SECRETS_KEY = "5b1e9d3c7a2f4086b1d9e5c3a7f20468d1b9e5c3a7f2046851d9e3c7a5b20f4c";
process.env.AGENTFORGE_SERVER = "1";
delete process.env.AGENTFORGE_SETTINGS_PATH;
delete process.env.DATABASE_URL;

import type { ApiError } from "@agentforge/core";
import { listAuditEvents } from "../audit/store";
import { dataSourceQueryTool } from "./query-tool";
import { insertDataSource } from "./store";

const TENANT_A = { tenantId: "qt-tenant", organizationId: "qt-org-a", workspaceId: "qt-desk-a" } as any;
const TENANT_B = { tenantId: "qt-tenant", organizationId: "qt-org-b", workspaceId: "qt-desk-b" } as any;

afterAll(async () => {
  const { sql } = await import("@agentforge/db");
  sql.close();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("query_data_source source resolution & org isolation", () => {
  beforeAll(async () => {
    await import("@agentforge/db"); // opening the database ensures the schema
    await import("../audit/install");
  });

  it("resolves a unique source name as well as its id, isolates across orgs, and writes org-scoped audit events", async () => {
    const { sql } = await import("@agentforge/db");
    const row = insertDataSource({
      tenantId: TENANT_A.tenantId,
      organizationId: TENANT_A.organizationId,
      workspaceId: TENANT_A.workspaceId,
      kind: "postgres",
      name: "Warehouse",
      config: { host: "db.invalid", port: 5432, database: "d", user: "u" },
      secret: { password: "p" },
      secretLast4: null,
      tableAllowlist: ["orders"],
      createdBy: null,
    });
    // The name lookup gets past resolution: the failure is the unreachable database, never
    // `not_found`. The id path behaves the same.
    for (const idOrName of [row.id, "Warehouse", "warehouse"]) {
      const failure = await dataSourceQueryTool
        .execute({ sourceId: idOrName, sql: "SELECT 1 FROM orders" }, TENANT_A)
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as ApiError).code).not.toBe("not_found");
    }
    // Another organization under the same partner tenant cannot resolve Org A's source by id or name.
    for (const idOrName of [row.id, "Warehouse", "warehouse"]) {
      await expect(
        dataSourceQueryTool.execute({ sourceId: idOrName, sql: "SELECT 1 FROM orders" }, TENANT_B),
      ).rejects.toMatchObject({ code: "not_found" });
    }
    // Audit events recorded for Org A queries carry org_id and appear in Org A's org-scoped audit log only.
    const orgAEvents = listAuditEvents(sql, {
      tenantId: TENANT_A.tenantId,
      orgId: TENANT_A.organizationId,
      event: "data_source.access",
    });
    expect(orgAEvents.length).toBeGreaterThanOrEqual(3);
    expect(orgAEvents.every((e) => e.org_id === TENANT_A.organizationId && e.target_id === row.id)).toBe(true);
    const orgBEvents = listAuditEvents(sql, {
      tenantId: TENANT_B.tenantId,
      orgId: TENANT_B.organizationId,
      event: "data_source.access",
    });
    expect(orgBEvents).toHaveLength(0);

    // An unknown name still answers not_found.
    await expect(
      dataSourceQueryTool.execute({ sourceId: "no-such-source", sql: "SELECT 1" }, TENANT_A),
    ).rejects.toMatchObject({ code: "not_found" });
  });
});
