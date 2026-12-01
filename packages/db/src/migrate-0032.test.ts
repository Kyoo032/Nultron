import { readFileSync } from "node:fs";
import Database from "better-sqlite3";
import { getTableConfig } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";
import { ensureSchema, migrationsFolder } from "./ensure-schema";
import { dataSources, dataSourceSyncRuns } from "./schema";

const journal = JSON.parse(readFileSync(`${migrationsFolder()}/meta/_journal.json`, "utf8")) as {
  entries: Array<{ tag: string; when: number }>;
};

const columnsOf = (sqlite: Database.Database, table: string): Set<string> =>
  new Set(
    (sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((column) => column.name),
  );

describe("0032_data_sources_org_scope", () => {
  it("is the last journal entry and strictly forward-only", () => {
    const entry = journal.entries.at(-1);
    expect(entry?.tag).toBe("0032_data_sources_org_scope");
    for (const previous of journal.entries.slice(0, -1)) {
      expect(entry?.when).toBeGreaterThan(previous.when);
    }
  });

  it("declares data_sources and data_source_sync_runs in Drizzle schema with org scoping", () => {
    const ds = getTableConfig(dataSources);
    expect(ds.name).toBe("data_sources");
    expect(ds.columns.map((c) => c.name)).toEqual(
      expect.arrayContaining(["tenant_id", "organization_id", "workspace_id"]),
    );
    expect(ds.indexes.map((i) => i.config.name)).toEqual(
      expect.arrayContaining(["data_sources_tenant_idx", "data_sources_tenant_org_idx"]),
    );

    const runs = getTableConfig(dataSourceSyncRuns);
    expect(runs.name).toBe("data_source_sync_runs");
    expect(runs.columns.map((c) => c.name)).toEqual(expect.arrayContaining(["tenant_id", "organization_id"]));
  });

  it("adds organization_id and workspace_id on a fresh database", () => {
    const sqlite = new Database(":memory:");
    try {
      ensureSchema(sqlite);
      expect(columnsOf(sqlite, "data_sources").has("organization_id")).toBe(true);
      expect(columnsOf(sqlite, "data_sources").has("workspace_id")).toBe(true);
      expect(columnsOf(sqlite, "data_source_sync_runs").has("organization_id")).toBe(true);
      const indexes = sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'data_sources'")
        .all() as Array<{ name: string }>;
      expect(indexes.map((i) => i.name)).toContain("data_sources_tenant_org_idx");
    } finally {
      sqlite.close();
    }
  });

  it("heals legacy 0027 tables, backfills single-org tenants, and leaves multi-org rows NULL (fail-closed)", () => {
    const sqlite = new Database(":memory:");
    try {
      ensureSchema(sqlite);
      // Seed a single-org tenant and a multi-org tenant.
      sqlite
        .prepare("INSERT INTO tenants (id, slug, name, status, created_at) VALUES ('t-single', 'single', 'Single', 'active', 1)")
        .run();
      sqlite
        .prepare("INSERT INTO tenants (id, slug, name, status, created_at) VALUES ('t-multi', 'multi', 'Multi', 'active', 1)")
        .run();
      sqlite
        .prepare(
          "INSERT INTO organizations (id, tenant_id, name, slug, industry_pack, created_at) VALUES ('org-solo', 't-single', 'Solo', 'solo', 'generic', 1)",
        )
        .run();
      sqlite
        .prepare(
          "INSERT INTO organizations (id, tenant_id, name, slug, industry_pack, created_at) VALUES ('org-a', 't-multi', 'Org A', 'org-a', 'generic', 1)",
        )
        .run();
      sqlite
        .prepare(
          "INSERT INTO organizations (id, tenant_id, name, slug, industry_pack, created_at) VALUES ('org-b', 't-multi', 'Org B', 'org-b', 'generic', 1)",
        )
        .run();

      // Simulate an upgraded DB whose tables still have the pre-0032 shape (without organization_id/workspace_id).
      sqlite.exec("DROP TABLE data_source_sync_runs; DROP TABLE data_sources;");
      sqlite.exec(readFileSync(`${migrationsFolder()}/0027_data_sources.sql`, "utf8"));
      sqlite
        .prepare(
          `INSERT INTO data_sources (id, tenant_id, kind, name, config_sealed, secret_sealed, status, created_at, updated_at)
           VALUES ('ds-solo', 't-single', 's3', 'Solo Bucket', '{}', '{}', 'active', 1, 1)`,
        )
        .run();
      sqlite
        .prepare(
          `INSERT INTO data_sources (id, tenant_id, kind, name, config_sealed, secret_sealed, status, created_at, updated_at)
           VALUES ('ds-multi', 't-multi', 's3', 'Ambiguous Bucket', '{}', '{}', 'active', 1, 1)`,
        )
        .run();
      sqlite
        .prepare(
          `INSERT INTO data_source_sync_runs (id, tenant_id, data_source_id, started_at)
           VALUES ('run-solo', 't-single', 'ds-solo', 1), ('run-multi', 't-multi', 'ds-multi', 1)`,
        )
        .run();

      // Re-running ensureSchema heals the missing columns and runs the safe backfill.
      ensureSchema(sqlite);
      expect(columnsOf(sqlite, "data_sources").has("organization_id")).toBe(true);
      expect(columnsOf(sqlite, "data_sources").has("workspace_id")).toBe(true);
      expect(columnsOf(sqlite, "data_source_sync_runs").has("organization_id")).toBe(true);

      const solo = sqlite.prepare("SELECT organization_id FROM data_sources WHERE id = 'ds-solo'").get() as {
        organization_id: string | null;
      };
      const multi = sqlite.prepare("SELECT organization_id FROM data_sources WHERE id = 'ds-multi'").get() as {
        organization_id: string | null;
      };
      expect(solo.organization_id).toBe("org-solo");
      expect(multi.organization_id).toBeNull();

      const soloRun = sqlite.prepare("SELECT organization_id FROM data_source_sync_runs WHERE id = 'run-solo'").get() as {
        organization_id: string | null;
      };
      const multiRun = sqlite
        .prepare("SELECT organization_id FROM data_source_sync_runs WHERE id = 'run-multi'")
        .get() as { organization_id: string | null };
      expect(soloRun.organization_id).toBe("org-solo");
      expect(multiRun.organization_id).toBeNull();
    } finally {
      sqlite.close();
    }
  });
});
