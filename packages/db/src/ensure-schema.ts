import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import { isServerMode } from "@agentforge/core";

const MIGRATIONS_TABLE = "__drizzle_migrations";

const REQUIRED_TABLES = [
  "user",
  "organizations",
  "organization_members",
  "workspaces",
  "workspace_members",
  "agents",
  "agent_versions",
  "tools",
  "agent_tool_bindings",
  "threads",
  "messages",
  "runs",
  "tool_invocations",
  "media",
  "edit_projects",
  "edit_ops",
  "edit_snapshots",
  "edit_jobs",
  "edit_cards",
  "edit_unplaced",
] as const;

const EDIT_TABLES = [
  "edit_projects",
  "edit_ops",
  "edit_snapshots",
  "edit_jobs",
  "edit_cards",
  "edit_unplaced",
] as const;

function missingOnlyEditTables(missing: string[]): boolean {
  return missing.length > 0 && missing.every((name) => (EDIT_TABLES as readonly string[]).includes(name));
}

type JournalEntry = {
  idx: number;
  version: string;
  when: number;
  tag: string;
  breakpoints: boolean;
};

type Journal = {
  entries: JournalEntry[];
};

type Migration = {
  tag: string;
  sql: string[];
  folderMillis: number;
  hash: string;
};

/** Resolve the committed drizzle migrations folder (journal + SQL). */
export function migrationsFolder(): string {
  const tried: string[] = [];
  const envDir = process.env.AGENTFORGE_MIGRATIONS_DIR?.trim();
  if (envDir) {
    tried.push(envDir);
    if (existsSync(envDir)) {
      return envDir;
    }
  }
  // The app's own cwd: `apps/web`, `packages/host`, any package directory.
  const relative = path.resolve(process.cwd(), "../../packages/db/drizzle");
  tried.push(relative);
  if (existsSync(relative)) {
    return relative;
  }
  // The repository root, which is where the operator scripts document being run from
  // (`scripts/rotate-wrap-key.ts`). Without this the wrap-key rotation drill could not open the
  // hosted database at all: it failed here, on the import, before reading a single tenant.
  const fromRoot = path.resolve(process.cwd(), "packages/db/drizzle");
  tried.push(fromRoot);
  if (existsSync(fromRoot)) {
    return fromRoot;
  }
  throw new Error(`Nultron migrations folder not found. Tried:\n${tried.map((p) => `  - ${p}`).join("\n")}`);
}

function readMigrations(folder: string): Migration[] {
  const journalPath = path.join(folder, "meta", "_journal.json");
  if (!existsSync(journalPath)) {
    throw new Error(`Can't find meta/_journal.json file at ${journalPath}`);
  }
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as Journal;
  const migrations: Migration[] = [];
  for (const entry of journal.entries) {
    const migrationPath = path.join(folder, `${entry.tag}.sql`);
    if (!existsSync(migrationPath)) {
      throw new Error(`No file ${migrationPath} found in ${folder} folder`);
    }
    const query = readFileSync(migrationPath, "utf8");
    migrations.push({
      tag: entry.tag,
      sql: query.split("--> statement-breakpoint"),
      folderMillis: entry.when,
      // Match drizzle-orm/migrator.js: sha256 of the full SQL file contents.
      hash: createHash("sha256").update(query).digest("hex"),
    });
  }
  return migrations;
}

function ensureMigrationsTable(sqlite: Database.Database): void {
  // Same shape as drizzle-orm SQLiteSyncDialect.migrate
  sqlite.exec(`
			CREATE TABLE IF NOT EXISTS \`${MIGRATIONS_TABLE}\` (
				id SERIAL PRIMARY KEY,
				hash text NOT NULL,
				created_at numeric
			)
		`);
}

function lastAppliedCreatedAt(sqlite: Database.Database): number | undefined {
  const row = sqlite
    .prepare(`SELECT id, hash, created_at FROM \`${MIGRATIONS_TABLE}\` ORDER BY created_at DESC LIMIT 1`)
    .get() as { id: number; hash: string; created_at: number | string } | undefined;
  if (!row) {
    return undefined;
  }
  return Number(row.created_at);
}

function migrationRowCount(sqlite: Database.Database): number {
  const table = sqlite
    .prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1`)
    .get(MIGRATIONS_TABLE) as { ok: number } | undefined;
  if (!table) {
    return 0;
  }
  const row = sqlite.prepare(`SELECT count(*) AS n FROM \`${MIGRATIONS_TABLE}\``).get() as {
    n: number;
  };
  return row.n;
}

function countKernelTables(sqlite: Database.Database): { present: string[]; missing: string[] } {
  const have = new Set(listKernelTables(sqlite));
  const present = REQUIRED_TABLES.filter((name) => have.has(name));
  const missing = REQUIRED_TABLES.filter((name) => !have.has(name));
  return { present: [...present], missing: [...missing] };
}

function stampMigrations(sqlite: Database.Database, migrations: Migration[]): void {
  ensureMigrationsTable(sqlite);
  const insert = sqlite.prepare(`INSERT INTO \`${MIGRATIONS_TABLE}\` ("hash", "created_at") VALUES(?, ?)`);
  for (const migration of migrations) {
    insert.run(migration.hash, migration.folderMillis);
  }
}

function applyPendingMigrations(
  sqlite: Database.Database,
  migrations: Migration[],
  lastCreatedAt: number | undefined,
): void {
  ensureMigrationsTable(sqlite);
  const insert = sqlite.prepare(`INSERT INTO \`${MIGRATIONS_TABLE}\` ("hash", "created_at") VALUES(?, ?)`);
  const run = sqlite.transaction(() => {
    for (const migration of migrations) {
      if (lastCreatedAt !== undefined && !(lastCreatedAt < migration.folderMillis)) {
        continue;
      }
      for (const stmt of migration.sql) {
        const trimmed = stmt.trim();
        if (trimmed.length > 0) {
          sqlite.exec(trimmed);
        }
      }
      insert.run(migration.hash, migration.folderMillis);
    }
  });
  run();
}

/**
 * Apply drizzle-kit migrations synchronously (better-sqlite3 has no top-level await at DB open).
 * Existing DBs that already have all kernel tables but no journal rows are baseline-stamped.
 */
function workspaceColumns(sqlite: Database.Database): string[] {
  try {
    return (sqlite.prepare("PRAGMA table_info(workspaces)").all() as Array<{ name: string }>).map(
      (column) => column.name,
    );
  } catch {
    return [];
  }
}

export function ensureSchema(sqlite: Database.Database): void {
  const folder = migrationsFolder();
  const migrations = readMigrations(folder);
  const { present, missing } = countKernelTables(sqlite);

  if (present.length > 0 && missing.length > 0 && !missingOnlyEditTables(missing)) {
    throw new Error(
      `SQLite schema is partially initialized (${present.length}/${REQUIRED_TABLES.length} kernel tables). ` +
        `Missing: ${missing.join(", ")}. Refusing to migrate or baseline-stamp.`,
    );
  }

  // SQLite validates parent tables on CREATE when foreign_keys is ON; generated
  // migrations are not topologically ordered. Apply DDL with FKs off, then re-enable.
  sqlite.pragma("foreign_keys = OFF");

  if (present.length === REQUIRED_TABLES.length || missingOnlyEditTables(missing)) {
    if (migrationRowCount(sqlite) === 0) {
      const stamp = sqlite.transaction(() => {
        stampMigrations(sqlite, migrations);
      });
      stamp();
    } else {
      const last = lastAppliedCreatedAt(sqlite);
      applyPendingMigrations(sqlite, migrations, last);
    }
  } else {
    // Fresh install: no kernel tables yet.
    const last = migrationRowCount(sqlite) === 0 ? undefined : lastAppliedCreatedAt(sqlite);
    applyPendingMigrations(sqlite, migrations, last);
  }

  sqlite.pragma("foreign_keys = ON");
  ensureKnowledgeTables(sqlite);
  ensureKnowledgeSourceOrigin(sqlite);
  ensureKnowledgeRetrievals(sqlite);
  ensureKnowledgeGraph(sqlite);
  ensureKnowledgeBackendTables(sqlite);
  ensureEditTables(sqlite);
  ensureArtifactTables(sqlite);
  ensureDatasetTables(sqlite);
  ensureMarketTables(sqlite);
  ensureAuthSessionTables(sqlite);
  ensureTenantTables(sqlite);
  ensureTenantUsageTable(sqlite);
  ensureTenantPlanTables(sqlite);
  ensureTenantStateTable(sqlite);
  ensureTenantStorageTable(sqlite);
  ensureTenantResetAuditTable(sqlite);
  ensureDeskFileTables(sqlite);
  ensureCustomerInboxTables(sqlite);
  ensureWorkspaceColumns(sqlite);
  ensureAuditTables(sqlite);
  ensureDataSourceTables(sqlite);
  ensureDestinationAllowlistTable(sqlite);
  ensureEmailChannelTables(sqlite);
  ensureAgentToolAllowlistTable(sqlite);
  ensureHotPathIndexes(sqlite);
  assertKernelTables(sqlite);
}

/**
 * Indexes for hot read paths, created here on every boot (idempotent). Every table below exists by
 * this point: kernel tables from the migrations, the rest from the `ensure*` healers above.
 * Index-only, so no migration file: `CREATE INDEX IF NOT EXISTS` is safe to replay on a fresh
 * install and on a desk stamped before any of them existed. All seven are also declared in
 * `schema.ts` so `pnpm db:push` retains them.
 */
export const HOT_PATH_INDEXES = [
  { name: "threads_workspace_idx", table: "threads", columns: ["workspace_id"] },
  {
    name: "threads_org_user_agent_created_idx",
    table: "threads",
    columns: ["organization_id", "user_id", "agent_id", "created_at"],
  },
  {
    name: "threads_org_ws_user_agent_created_idx",
    table: "threads",
    columns: ["organization_id", "workspace_id", "user_id", "agent_id", "created_at"],
  },
  {
    name: "messages_org_thread_role_created_idx",
    table: "messages",
    columns: ["organization_id", "thread_id", "role", "created_at"],
  },
  { name: "knowledge_graph_edges_ws_to_idx", table: "knowledge_graph_edges", columns: ["workspace_id", "to_id"] },
  { name: "knowledge_retrievals_ws_thread_idx", table: "knowledge_retrievals", columns: ["workspace_id", "thread_id"] },
  { name: "tenant_usage_tenant_org_at_idx", table: "tenant_usage", columns: ["tenant_id", "organization_id", "at"] },
] as const;

/**
 * A legacy database stamped from an older shape can lack a column the index names (an index is an
 * optimisation, never a reason to refuse to boot), so each one is created only once its columns
 * exist; the next boot after the column lands picks it up.
 */
function ensureHotPathIndexes(sqlite: Database.Database): void {
  for (const index of HOT_PATH_INDEXES) {
    const have = new Set(tableColumns(sqlite, index.table));
    if (!index.columns.every((column) => have.has(column))) {
      continue;
    }
    sqlite.exec(`CREATE INDEX IF NOT EXISTS ${index.name} ON ${index.table} (${index.columns.join(", ")})`);
  }
}

/**
 * One row per chunk a run was given (the measured Retrieved stage of the knowledge loop).
 * Mirrors drizzle/0010_knowledge_retrievals.sql for DBs stamped before it existed.
 */
function ensureKnowledgeRetrievals(sqlite: Database.Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS knowledge_retrievals (
      id text PRIMARY KEY NOT NULL,
      workspace_id text NOT NULL,
      thread_id text,
      run_id text,
      source_id text NOT NULL,
      chunk_index integer NOT NULL,
      score real NOT NULL,
      backend text NOT NULL,
      created_at integer NOT NULL
    );
    CREATE INDEX IF NOT EXISTS knowledge_retrievals_ws_created_idx ON knowledge_retrievals (workspace_id, created_at);
    CREATE INDEX IF NOT EXISTS knowledge_retrievals_ws_source_idx ON knowledge_retrievals (workspace_id, source_id);
  `);
}

/**
 * Graph (topics / sources / threads and the edges between them) plus the Verified self-check row.
 * Mirrors drizzle/0011_knowledge_graph.sql for DBs stamped before it existed.
 */
function ensureKnowledgeGraph(sqlite: Database.Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS knowledge_graph_nodes (
      id text PRIMARY KEY NOT NULL,
      workspace_id text NOT NULL,
      kind text NOT NULL,
      label text NOT NULL,
      payload text,
      updated_at integer NOT NULL
    );
    CREATE INDEX IF NOT EXISTS knowledge_graph_nodes_ws_kind_idx ON knowledge_graph_nodes (workspace_id, kind);
    CREATE TABLE IF NOT EXISTS knowledge_graph_edges (
      workspace_id text NOT NULL,
      from_id text NOT NULL,
      to_id text NOT NULL,
      kind text NOT NULL,
      weight real DEFAULT 1 NOT NULL,
      updated_at integer NOT NULL,
      PRIMARY KEY (workspace_id, from_id, to_id, kind)
    );
    CREATE INDEX IF NOT EXISTS knowledge_graph_edges_ws_kind_idx ON knowledge_graph_edges (workspace_id, kind);
    CREATE TABLE IF NOT EXISTS knowledge_verify (
      workspace_id text PRIMARY KEY NOT NULL,
      ok integer NOT NULL,
      detail text NOT NULL,
      created_at integer NOT NULL
    );
  `);
}

/**
 * Backend binding + outbox for a remote retrieval backend, and `knowledge_sources.external_id`.
 * Mirrors drizzle/0013_knowledge_weknora.sql for DBs stamped before it existed.
 */
function ensureKnowledgeBackendTables(sqlite: Database.Database): void {
  const have = new Set(tableColumns(sqlite, "knowledge_sources"));
  if (have.size > 0 && !have.has("external_id")) {
    sqlite.exec("ALTER TABLE `knowledge_sources` ADD `external_id` text");
  }
  sqlite.exec(`
    CREATE INDEX IF NOT EXISTS knowledge_sources_external_idx ON knowledge_sources (workspace_id, external_id);
    CREATE TABLE IF NOT EXISTS knowledge_workspace_backend (
      workspace_id text PRIMARY KEY NOT NULL,
      backend_id text NOT NULL,
      kb_id text,
      model_id text,
      embedding_model text,
      gateway_base_url text,
      gateway_key_fp text,
      updated_at integer NOT NULL
    );
    CREATE TABLE IF NOT EXISTS knowledge_backend_outbox (
      id text PRIMARY KEY NOT NULL,
      workspace_id text NOT NULL,
      op text NOT NULL,
      source_id text NOT NULL,
      external_id text,
      payload text,
      attempts integer DEFAULT 0 NOT NULL,
      created_at integer NOT NULL
    );
    CREATE INDEX IF NOT EXISTS knowledge_backend_outbox_ws_idx ON knowledge_backend_outbox (workspace_id, created_at);
  `);
  // The binding table predates the gateway columns on desks that ran an earlier build of 0013;
  // `CREATE TABLE IF NOT EXISTS` above is a no-op for them, so the columns are added explicitly.
  const binding = new Set(tableColumns(sqlite, "knowledge_workspace_backend"));
  if (!binding.has("gateway_base_url")) {
    sqlite.exec("ALTER TABLE `knowledge_workspace_backend` ADD `gateway_base_url` text");
  }
  if (!binding.has("gateway_key_fp")) {
    sqlite.exec("ALTER TABLE `knowledge_workspace_backend` ADD `gateway_key_fp` text");
  }
}

/** Market mode cache + headline search. Mirrors drizzle/0009_market.sql for DBs stamped before it existed. */
function ensureMarketTables(sqlite: Database.Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS market_cache (
      id text PRIMARY KEY NOT NULL,
      ticker text NOT NULL,
      kind text NOT NULL,
      payload text NOT NULL,
      source_ref text NOT NULL,
      observed_at text NOT NULL
    );
    CREATE INDEX IF NOT EXISTS market_cache_ticker_kind_idx ON market_cache (ticker, kind, observed_at);
    CREATE VIRTUAL TABLE IF NOT EXISTS market_news_fts USING fts5(
      ticker,
      title,
      summary,
      link UNINDEXED,
      published_at UNINDEXED
    );
  `);
  enableFtsSecureDelete(sqlite, "market_news_fts");
}

/** Uploaded tables for analyst modes. Mirrors drizzle/0007_datasets.sql for DBs stamped before it existed. */
function ensureDatasetTables(sqlite: Database.Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS datasets (
      id text PRIMARY KEY NOT NULL,
      workspace_id text NOT NULL,
      name text NOT NULL,
      filename text NOT NULL,
      rows integer NOT NULL,
      cols integer NOT NULL,
      columns text NOT NULL,
      storage_path text NOT NULL,
      size_bytes integer DEFAULT 0 NOT NULL,
      created_at integer NOT NULL
    );
    CREATE INDEX IF NOT EXISTS datasets_ws_idx ON datasets (workspace_id, created_at);
  `);
}

/** Kernel-neutral job outputs. Mirrors drizzle/0006_artifacts.sql for DBs stamped before it existed. */
/**
 * Hosted browser sessions. Mirrors drizzle/0014_auth_sessions.sql and the column
 * drizzle/0021_auth_session_hardening.sql adds, for DBs stamped before either existed.
 * Desktop and webdev never write it; the table is created anyway so one schema serves both targets.
 *
 * Only ever adds. 0021 also drops every row keyed by a raw cookie id (it rebuilds the table), once,
 * as a migration; a healer runs on every boot and must never do that, or every signed-in browser
 * would sign out on each restart.
 */
function ensureAuthSessionTables(sqlite: Database.Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS auth_sessions (
      id text PRIMARY KEY NOT NULL,
      tenant_id text NOT NULL,
      user_id text NOT NULL,
      org_id text NOT NULL,
      created_at integer NOT NULL,
      last_seen_at integer NOT NULL,
      expires_at integer NOT NULL,
      absolute_expires_at integer NOT NULL,
      revoked_at integer,
      portal_checked_at integer,
      refresh_sealed text,
      gateway_endpoint text,
      gateway_endpoint_mac text,
      endpoint_key_sealed text
    );
    CREATE INDEX IF NOT EXISTS auth_sessions_user_seen_idx ON auth_sessions (user_id, last_seen_at);
    CREATE INDEX IF NOT EXISTS auth_sessions_expires_idx ON auth_sessions (expires_at);
  `);
  // `CREATE TABLE IF NOT EXISTS` is a no-op for a table 0014 made, so the 0021 columns are added
  // explicitly — the same shape `ensureTenantUsageTable` uses for 0017's late column. It also covers
  // a database that ran an earlier draft of 0021 without `refresh_sealed`.
  const have = new Set(tableColumns(sqlite, "auth_sessions"));
  if (!have.has("portal_checked_at")) {
    sqlite.exec("ALTER TABLE `auth_sessions` ADD `portal_checked_at` integer");
  }
  if (!have.has("refresh_sealed")) {
    sqlite.exec("ALTER TABLE `auth_sessions` ADD `refresh_sealed` text");
  }
  if (!have.has("gateway_endpoint")) {
    sqlite.exec("ALTER TABLE `auth_sessions` ADD `gateway_endpoint` text");
  }
  if (!have.has("gateway_endpoint_mac")) {
    sqlite.exec("ALTER TABLE `auth_sessions` ADD `gateway_endpoint_mac` text");
  }
  if (!have.has("endpoint_key_sealed")) {
    sqlite.exec("ALTER TABLE `auth_sessions` ADD `endpoint_key_sealed` text");
  }
}

/**
 * The tenant root and `organizations.tenant_id`. Mirrors drizzle/0015_tenants.sql for DBs stamped
 * before it existed — in particular a **baseline-stamped** database (`ensureSchema` above marks
 * every migration applied without running it when all kernel tables are present and the journal is
 * empty), which would otherwise carry the 0015 journal row and no `tenants` table.
 *
 * `tenants` is deliberately NOT in `REQUIRED_TABLES`: an existing desktop database has every
 * current kernel table and no `tenants`, which would make the partial-init check above throw
 * "Refusing to migrate or baseline-stamp" on the frozen desktop's first launch. This healer is
 * what covers that case instead.
 *
 * Idempotent, and safe with `foreign_keys = ON`: the added column has no NOT NULL and defaults to
 * NULL, which is the one shape SQLite allows `ADD COLUMN ... REFERENCES` to take.
 */
function ensureTenantTables(sqlite: Database.Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS tenants (
      id text PRIMARY KEY NOT NULL,
      slug text NOT NULL,
      name text NOT NULL,
      status text DEFAULT 'active' NOT NULL,
      created_at integer NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS tenants_slug_unique ON tenants (slug);
    INSERT OR IGNORE INTO tenants (id, slug, name, status, created_at)
    VALUES ('local-tenant', 'local', 'Local', 'active', CAST(strftime('%s','now') AS INTEGER) * 1000);
  `);

  const have = new Set(tableColumns(sqlite, "organizations"));
  if (have.size === 0) {
    return;
  }
  if (!have.has("tenant_id")) {
    sqlite.exec("ALTER TABLE `organizations` ADD `tenant_id` text REFERENCES `tenants`(`id`) ON DELETE cascade");
  }
  // Backfills the column this healer just added, and repairs any row a partial 0015 left null.
  sqlite.exec("UPDATE `organizations` SET `tenant_id` = 'local-tenant' WHERE `tenant_id` IS NULL");
  sqlite.exec("CREATE INDEX IF NOT EXISTS organizations_tenant_idx ON organizations (tenant_id)");
  // Guarded rather than assumed: this healer runs on every boot, and a stripped or hand-built
  // schema without `slug` must not throw here — that would brick the open, not repair it.
  if (have.has("slug")) {
    sqlite.exec(`
      DROP INDEX IF EXISTS organizations_slug_unique;
      CREATE UNIQUE INDEX IF NOT EXISTS organizations_tenant_slug ON organizations (tenant_id, slug);
    `);
  }
}

/**
 * The Phase 5 usage ledger, for a database stamped past 0016 without it (the baseline-stamp case
 * every healer above covers). Mirrors drizzle/0016_tenant_usage.sql exactly, including the
 * deliberate absence of a foreign key on `organization_id`.
 */
function ensureTenantUsageTable(sqlite: Database.Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS tenant_usage (
      id text PRIMARY KEY NOT NULL,
      tenant_id text NOT NULL REFERENCES tenants(id) ON DELETE cascade,
      organization_id text NOT NULL,
      workspace_id text,
      user_id text,
      mode text NOT NULL,
      model text NOT NULL,
      unit text NOT NULL,
      quantity integer NOT NULL,
      input_tokens integer DEFAULT 0 NOT NULL,
      output_tokens integer DEFAULT 0 NOT NULL,
      cost_usd_micros integer,
      unpriced_reason text,
      run_id text,
      at integer NOT NULL
    );
    CREATE INDEX IF NOT EXISTS tenant_usage_tenant_at_idx ON tenant_usage (tenant_id, at);
    CREATE INDEX IF NOT EXISTS tenant_usage_tenant_mode_idx ON tenant_usage (tenant_id, mode, at);
    CREATE INDEX IF NOT EXISTS tenant_usage_unpriced_idx ON tenant_usage (unpriced_reason, at);
  `);
  // Phase 5 lane B added the period stamp (drizzle/0017_tenant_plan.sql). `CREATE TABLE IF NOT
  // EXISTS` above is a no-op for a database that already has the table, so the column is added
  // explicitly — the same shape `ensureKnowledgeBackendTables` uses for 0013's two late columns,
  // and the reason a database baseline-stamped past 0017 still gets it.
  const usage = new Set(tableColumns(sqlite, "tenant_usage"));
  if (usage.size > 0 && !usage.has("billing_period_start")) {
    sqlite.exec("ALTER TABLE `tenant_usage` ADD `billing_period_start` integer");
  }
  sqlite.exec("CREATE INDEX IF NOT EXISTS tenant_usage_period_idx ON tenant_usage (tenant_id, billing_period_start)");
  if (!usage.has("gateway_key_scope")) {
    sqlite.exec("ALTER TABLE tenant_usage ADD COLUMN gateway_key_scope text");
  }
  sqlite.exec(`
    CREATE INDEX IF NOT EXISTS tenant_usage_desk_at_idx ON tenant_usage (tenant_id, organization_id, workspace_id, at);
    CREATE INDEX IF NOT EXISTS tenant_usage_gateway_key_at_idx ON tenant_usage (tenant_id, organization_id, gateway_key_scope, at);
  `);
}

/**
 * Phase 5 lane B: the entitlement, the seats and the webhook's idempotency record, for a database
 * stamped past 0017 without them. Mirrors drizzle/0017_tenant_plan.sql exactly — including the
 * deliberate absence of a foreign key on `billing_events.tenant_id`, so a delivery for a tenant
 * this host has not provisioned yet is still recorded rather than refused and retried forever.
 *
 * `tenant_plan` has no seed row on purpose: a tenant with no row is an active, uncapped, unmetered
 * plan (`defaultPlanRecord` in @agentforge/core), which is what makes a desktop database and a
 * hosted database that has never met the webhook behave exactly as they did before Phase 5.
 */
function ensureTenantPlanTables(sqlite: Database.Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS tenant_plan (
      tenant_id text PRIMARY KEY NOT NULL REFERENCES tenants(id) ON DELETE cascade,
      kind text NOT NULL DEFAULT 'personal',
      status text NOT NULL DEFAULT 'active',
      allowance_usd_micros integer,
      spent_usd_micros integer DEFAULT 0 NOT NULL,
      unpriced_count integer DEFAULT 0 NOT NULL,
      period_start integer NOT NULL,
      period_end integer NOT NULL,
      seat_cap integer,
      margin_multiple_micros integer DEFAULT 1000000 NOT NULL,
      currency text DEFAULT 'USD' NOT NULL,
      updated_at integer NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tenant_seat (
      tenant_id text NOT NULL REFERENCES tenants(id) ON DELETE cascade,
      user_id text NOT NULL,
      organization_id text NOT NULL,
      claimed_at integer NOT NULL,
      revoked_at integer,
      revoked_by text,
      PRIMARY KEY (tenant_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS tenant_seat_live_idx ON tenant_seat (tenant_id, revoked_at);
    CREATE TABLE IF NOT EXISTS billing_events (
      event_id text PRIMARY KEY NOT NULL,
      tenant_id text NOT NULL,
      kind text NOT NULL,
      occurred_at integer NOT NULL,
      received_at integer NOT NULL,
      applied integer DEFAULT 0 NOT NULL,
      detail text
    );
    CREATE INDEX IF NOT EXISTS billing_events_tenant_idx ON billing_events (tenant_id, received_at);
  `);
}

/**
 * Per-tenant secrets and gate state (Phase 4), for a database stamped past 0018 without the table.
 * Mirrors drizzle/0018_tenant_state.sql exactly, composite primary key included.
 *
 * This healer is also the net under the journal gap that migration's header describes: a hosted
 * database whose `__drizzle_migrations` row ordering skipped 0018 still gets the table here, so a
 * tenant's key is never written to a table that does not exist.
 */
function ensureTenantStateTable(sqlite: Database.Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS tenant_state (
      tenant_id text NOT NULL REFERENCES tenants(id) ON DELETE cascade,
      key text NOT NULL,
      value text NOT NULL,
      updated_at integer NOT NULL,
      PRIMARY KEY (tenant_id, key)
    );
    CREATE INDEX IF NOT EXISTS tenant_state_key_idx ON tenant_state (key);
  `);
}

/**
 * The per-tenant byte counter (Phase 6), for a database stamped past 0019 without the table.
 * Mirrors drizzle/0019_tenant_storage.sql exactly.
 */
function ensureTenantStorageTable(sqlite: Database.Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS tenant_storage (
      tenant_id text PRIMARY KEY NOT NULL REFERENCES tenants(id) ON DELETE cascade,
      bytes_used integer DEFAULT 0 NOT NULL,
      object_count integer DEFAULT 0 NOT NULL,
      measured_at integer,
      updated_at integer NOT NULL
    );
  `);
}

/**
 * The per-tenant reset audit trail (Phase 8), for a database stamped past 0020 without the table.
 * Mirrors drizzle/0020_tenant_reset_audit.sql exactly.
 */
function ensureTenantResetAuditTable(sqlite: Database.Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS tenant_reset_audit (
      id text PRIMARY KEY NOT NULL,
      tenant_id text NOT NULL REFERENCES tenants(id) ON DELETE cascade,
      user_id text NOT NULL,
      organization_id text NOT NULL,
      outcome text NOT NULL,
      detail text,
      rows_deleted integer DEFAULT 0 NOT NULL,
      objects_deleted integer DEFAULT 0 NOT NULL,
      bytes_freed integer DEFAULT 0 NOT NULL,
      started_at integer NOT NULL,
      finished_at integer
    );
    CREATE INDEX IF NOT EXISTS tenant_reset_audit_tenant_idx ON tenant_reset_audit (tenant_id, started_at);
  `);
}

/**
 * Desk files and folder proposals, for a database stamped past 0022 without the tables.
 * Mirrors drizzle/0022_desk_files.sql exactly.
 */
function ensureDeskFileTables(sqlite: Database.Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS desk_files (
      id text PRIMARY KEY NOT NULL,
      workspace_id text NOT NULL,
      path text NOT NULL,
      head_version integer NOT NULL,
      bytes integer NOT NULL,
      mime text NOT NULL,
      sha256 text NOT NULL,
      created_at integer NOT NULL,
      updated_at integer NOT NULL,
      deleted_at integer
    );
    CREATE UNIQUE INDEX IF NOT EXISTS desk_files_live_path_unique ON desk_files (workspace_id, path) WHERE deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS desk_files_ws_idx ON desk_files (workspace_id);
    CREATE TABLE IF NOT EXISTS desk_file_versions (
      file_id text NOT NULL REFERENCES desk_files(id) ON DELETE cascade,
      version integer NOT NULL,
      object_key text NOT NULL,
      bytes integer NOT NULL,
      sha256 text NOT NULL,
      author_kind text NOT NULL,
      author_id text NOT NULL,
      mode text,
      created_at integer NOT NULL,
      PRIMARY KEY(file_id, version),
      CONSTRAINT desk_file_versions_author_kind_check CHECK (author_kind IN ('user', 'agent'))
    );
    CREATE TABLE IF NOT EXISTS file_proposals (
      id text PRIMARY KEY NOT NULL,
      workspace_id text NOT NULL,
      run_id text NOT NULL,
      path text NOT NULL,
      kind text NOT NULL,
      before_sha256 text,
      after_body text,
      status text NOT NULL,
      created_at integer NOT NULL,
      decided_at integer,
      CONSTRAINT file_proposals_kind_check CHECK (kind IN ('write', 'delete')),
      CONSTRAINT file_proposals_status_check CHECK (status IN ('pending', 'approved', 'applied', 'rejected', 'stale', 'failed'))
    );
    CREATE INDEX IF NOT EXISTS file_proposals_ws_status_idx ON file_proposals (workspace_id, status);
  `);
}

/**
 * The customer inbox, for a database stamped past 0023 without the tables.
 * Mirrors drizzle/0023_customer_inbox.sql with the active-only index from 0024.
 */
function ensureCustomerInboxTables(sqlite: Database.Database): void {
  const indexes = sqlite.prepare("PRAGMA index_list(channel_endpoints)").all() as Array<{
    name: string;
    partial: number;
  }>;
  if (indexes.some((index) => index.name === "channel_endpoints_kind_external_unique" && !index.partial)) {
    sqlite.exec("DROP INDEX channel_endpoints_kind_external_unique");
  }
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS channel_endpoints (
      id text PRIMARY KEY NOT NULL,
      organization_id text NOT NULL,
      workspace_id text NOT NULL,
      kind text NOT NULL,
      external_id text NOT NULL,
      display_phone text,
      verified_name text,
      status text NOT NULL,
      created_at integer NOT NULL,
      updated_at integer NOT NULL,
      CONSTRAINT channel_endpoints_kind_check CHECK (kind IN ('whatsapp')),
      CONSTRAINT channel_endpoints_status_check CHECK (status IN ('active', 'disabled'))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS channel_endpoints_kind_external_unique ON channel_endpoints (kind, external_id) WHERE status = 'active';
    CREATE INDEX IF NOT EXISTS channel_endpoints_ws_idx ON channel_endpoints (workspace_id);
    CREATE TABLE IF NOT EXISTS customer_conversations (
      id text PRIMARY KEY NOT NULL,
      organization_id text NOT NULL,
      workspace_id text NOT NULL,
      endpoint_id text NOT NULL REFERENCES channel_endpoints(id) ON DELETE cascade,
      kind text NOT NULL,
      contact_id text NOT NULL,
      contact_name text NOT NULL,
      state text NOT NULL,
      unread_count integer DEFAULT 0 NOT NULL,
      last_inbound_at integer,
      last_outbound_at integer,
      last_message_at integer NOT NULL,
      last_message_preview text NOT NULL,
      last_message_direction text NOT NULL,
      created_at integer NOT NULL,
      updated_at integer NOT NULL,
      CONSTRAINT customer_conversations_kind_check CHECK (kind IN ('whatsapp')),
      CONSTRAINT customer_conversations_state_check CHECK (state IN ('auto', 'needs_you', 'with_you', 'closed')),
      CONSTRAINT customer_conversations_direction_check CHECK (last_message_direction IN ('in', 'out'))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS customer_conversations_contact_unique ON customer_conversations (endpoint_id, contact_id);
    CREATE INDEX IF NOT EXISTS customer_conversations_ws_state_idx ON customer_conversations (workspace_id, state, last_message_at);
    CREATE TABLE IF NOT EXISTS customer_messages (
      id text PRIMARY KEY NOT NULL,
      workspace_id text NOT NULL,
      conversation_id text NOT NULL REFERENCES customer_conversations(id) ON DELETE cascade,
      direction text NOT NULL,
      sent_by text NOT NULL,
      kind text NOT NULL,
      external_id text,
      text text NOT NULL,
      delivery text,
      delivery_error text,
      created_at integer NOT NULL,
      CONSTRAINT customer_messages_direction_check CHECK (direction IN ('in', 'out')),
      CONSTRAINT customer_messages_sent_by_check CHECK (sent_by IN ('customer', 'auto', 'owner')),
      CONSTRAINT customer_messages_kind_check CHECK (kind IN ('text', 'unsupported')),
      CONSTRAINT customer_messages_delivery_check CHECK (delivery IS NULL OR delivery IN ('queued', 'sent', 'delivered', 'read', 'failed'))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS customer_messages_external_unique ON customer_messages (conversation_id, direction, external_id) WHERE external_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS customer_messages_conv_idx ON customer_messages (conversation_id, created_at);
    CREATE INDEX IF NOT EXISTS customer_messages_external_idx ON customer_messages (external_id);
    CREATE INDEX IF NOT EXISTS customer_messages_ws_time_idx ON customer_messages (workspace_id, created_at);
  `);
}

function ensureArtifactTables(sqlite: Database.Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS artifacts (
      id text PRIMARY KEY NOT NULL,
      workspace_id text NOT NULL,
      mode text NOT NULL,
      kind text NOT NULL,
      title text NOT NULL,
      mime text NOT NULL,
      body text NOT NULL,
      meta text NOT NULL,
      size_bytes integer DEFAULT 0 NOT NULL,
      created_at integer NOT NULL,
      updated_at integer NOT NULL
    );
    CREATE INDEX IF NOT EXISTS artifacts_ws_mode_idx ON artifacts (workspace_id, mode, created_at);
  `);
  // Not a data shape: the way the hosted storage quota reads what a tenant's saved results hold
  // (packages/host/src/tenant-storage-store.ts, TENANT_ARTIFACT_USE_SQL). A deck row carries a body of
  // megabytes, and size_bytes comes after it in the record, so reading it from the row walks every
  // overflow page of the body (about 2 seconds for 100 decks, with the host stopped). This index holds
  // the column beside the desk id and answers the sum without opening a row. Server mode only, because
  // only the hosted quota reads it: a desk has no ceiling, its schema stays what it was, and its first
  // open after an update does not read every artifact row to build an index nothing uses. It is created
  // here, on every open, rather than in a numbered migration: it changes no row, it is safe to run
  // twice, and it needs no slot in the journal that other branches are also adding to.
  if (isServerMode()) {
    sqlite.exec("CREATE INDEX IF NOT EXISTS artifacts_ws_size_idx ON artifacts (workspace_id, size_bytes)");
  }
}

function tableColumns(sqlite: Database.Database, table: string): string[] {
  try {
    return (sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
      (column) => column.name,
    );
  } catch {
    return [];
  }
}

/**
 * Work-origin columns on knowledge_sources. Mirrors drizzle/0008_knowledge_source_origin.sql for
 * DBs whose journal was stamped past it before the columns existed (same healing as workspaces).
 */
function ensureKnowledgeSourceOrigin(sqlite: Database.Database): void {
  const have = new Set(tableColumns(sqlite, "knowledge_sources"));
  if (have.size === 0) {
    return;
  }
  if (!have.has("origin_kind")) {
    sqlite.exec("ALTER TABLE `knowledge_sources` ADD `origin_kind` text");
  }
  if (!have.has("origin_id")) {
    sqlite.exec("ALTER TABLE `knowledge_sources` ADD `origin_id` text");
  }
  sqlite.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS knowledge_sources_origin_idx ON knowledge_sources (workspace_id, origin_kind, origin_id)",
  );
}

function ensureWorkspaceColumns(sqlite: Database.Database): void {
  const have = new Set(workspaceColumns(sqlite));
  if (have.size === 0) {
    return;
  }
  if (!have.has("template_pack")) {
    sqlite.exec("ALTER TABLE `workspaces` ADD `template_pack` text");
  }
  if (!have.has("product_modes")) {
    sqlite.exec("ALTER TABLE `workspaces` ADD `product_modes` text");
  }
}

function ensureEditTables(sqlite: Database.Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS edit_projects (
      id text PRIMARY KEY NOT NULL,
      organization_id text NOT NULL,
      workspace_id text NOT NULL,
      name text NOT NULL,
      fps integer NOT NULL,
      width integer NOT NULL,
      height integer NOT NULL,
      seq integer DEFAULT 0 NOT NULL,
      review_json text NOT NULL,
      created_at integer NOT NULL,
      updated_at integer NOT NULL,
      FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE cascade,
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE cascade
    );
    CREATE INDEX IF NOT EXISTS edit_projects_org_ws_idx ON edit_projects (organization_id, workspace_id);
    CREATE TABLE IF NOT EXISTS edit_ops (
      id text PRIMARY KEY NOT NULL,
      project_id text NOT NULL,
      seq integer NOT NULL,
      parent text,
      clock integer NOT NULL,
      actor text NOT NULL,
      type text NOT NULL,
      payload_json text NOT NULL,
      inverse_json text,
      card_id text,
      undo_of text,
      created_at integer NOT NULL,
      FOREIGN KEY (project_id) REFERENCES edit_projects(id) ON DELETE cascade
    );
    CREATE UNIQUE INDEX IF NOT EXISTS edit_ops_project_seq ON edit_ops (project_id, seq);
    CREATE TABLE IF NOT EXISTS edit_snapshots (
      id text PRIMARY KEY NOT NULL,
      project_id text NOT NULL,
      up_to_seq integer NOT NULL,
      doc_json text NOT NULL,
      created_at integer NOT NULL,
      FOREIGN KEY (project_id) REFERENCES edit_projects(id) ON DELETE cascade
    );
    CREATE INDEX IF NOT EXISTS edit_snapshots_project_seq_idx ON edit_snapshots (project_id, up_to_seq);
    CREATE TABLE IF NOT EXISTS edit_jobs (
      id text PRIMARY KEY NOT NULL,
      project_id text NOT NULL,
      kind text NOT NULL,
      status text NOT NULL,
      target_clip_ids_json text NOT NULL,
      card_id text,
      request_json text NOT NULL,
      model text,
      tier text,
      estimate_usd real,
      actual_usd real,
      progress real DEFAULT 0 NOT NULL,
      output_asset_ids_json text,
      error text,
      created_at integer NOT NULL,
      started_at integer,
      finished_at integer,
      cancel_requested_at integer,
      FOREIGN KEY (project_id) REFERENCES edit_projects(id) ON DELETE cascade
    );
    CREATE INDEX IF NOT EXISTS edit_jobs_project_status_idx ON edit_jobs (project_id, status);
    CREATE TABLE IF NOT EXISTS edit_cards (
      id text PRIMARY KEY NOT NULL,
      project_id text NOT NULL,
      run_id text NOT NULL,
      tool_key text NOT NULL,
      verb text NOT NULL,
      object text NOT NULL,
      op_ids_json text NOT NULL,
      job_id text,
      status text NOT NULL,
      thumbs_json text NOT NULL,
      estimate_usd real,
      tier text,
      created_at integer NOT NULL,
      decided_at integer,
      FOREIGN KEY (project_id) REFERENCES edit_projects(id) ON DELETE cascade
    );
    CREATE INDEX IF NOT EXISTS edit_cards_project_status_idx ON edit_cards (project_id, status);
    CREATE TABLE IF NOT EXISTS edit_unplaced (
      id text PRIMARY KEY NOT NULL,
      project_id text NOT NULL,
      job_id text NOT NULL,
      asset_id text NOT NULL,
      prompt text,
      created_at integer NOT NULL,
      placed_clip_id text,
      discarded_at integer,
      FOREIGN KEY (project_id) REFERENCES edit_projects(id) ON DELETE cascade
    );
    CREATE INDEX IF NOT EXISTS edit_unplaced_project_idx ON edit_unplaced (project_id);
  `);
}

function ensureKnowledgeTables(sqlite: Database.Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS knowledge_soul (
      workspace_id text PRIMARY KEY NOT NULL,
      name text NOT NULL,
      role text NOT NULL,
      voice text NOT NULL,
      rules text NOT NULL,
      updated_at integer NOT NULL
    );
    CREATE TABLE IF NOT EXISTS knowledge_memories (
      id text PRIMARY KEY NOT NULL,
      workspace_id text NOT NULL,
      text text NOT NULL,
      pinned integer NOT NULL DEFAULT 0,
      created_at integer NOT NULL
    );
    CREATE INDEX IF NOT EXISTS knowledge_memories_ws_idx ON knowledge_memories (workspace_id);
    CREATE TABLE IF NOT EXISTS knowledge_sources (
      id text PRIMARY KEY NOT NULL,
      workspace_id text NOT NULL,
      name text NOT NULL,
      type text NOT NULL,
      status text NOT NULL,
      chunks integer NOT NULL DEFAULT 0,
      error text,
      created_at integer NOT NULL,
      origin_kind text,
      origin_id text
    );
    CREATE INDEX IF NOT EXISTS knowledge_sources_ws_idx ON knowledge_sources (workspace_id);
    CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_chunks USING fts5(
      source_id,
      workspace_id,
      body
    );
    CREATE TABLE IF NOT EXISTS knowledge_settings (
      workspace_id text PRIMARY KEY NOT NULL,
      embedding_model text NOT NULL,
      brain_model text NOT NULL,
      verifier_model text NOT NULL,
      updated_at integer NOT NULL
    );
    CREATE TABLE IF NOT EXISTS knowledge_vectors (
      id text PRIMARY KEY NOT NULL,
      workspace_id text NOT NULL,
      source_id text NOT NULL,
      chunk_index integer NOT NULL,
      body text NOT NULL,
      embedding text NOT NULL,
      model text NOT NULL,
      created_at integer NOT NULL
    );
    CREATE INDEX IF NOT EXISTS knowledge_vectors_ws_source_idx ON knowledge_vectors (workspace_id, source_id);
    -- Mirrors drizzle/0012_knowledge_vectors_model_idx.sql for DBs stamped before it existed.
    CREATE INDEX IF NOT EXISTS knowledge_vectors_ws_model_idx ON knowledge_vectors (workspace_id, model);
    CREATE TABLE IF NOT EXISTS knowledge_maps (
      workspace_id text PRIMARY KEY NOT NULL,
      payload text NOT NULL,
      status text NOT NULL,
      error text,
      created_at integer NOT NULL
    );
  `);
  enableFtsSecureDelete(sqlite, "knowledge_chunks");
}

/**
 * Enable FTS5 `secure-delete` (SQLite 3.42+) so deleted tokens are scrubbed from the inverted
 * index segments rather than left behind until a full segment merge.
 */
function enableFtsSecureDelete(sqlite: Database.Database, table: string): void {
  try {
    const existing = sqlite.prepare(`SELECT v FROM ${table}_config WHERE k = 'secure-delete'`).get() as
      | { v: number }
      | undefined;
    if (existing?.v === 1) {
      return;
    }
    sqlite.exec(`INSERT INTO ${table}(${table}, rank) VALUES('secure-delete', 1);`);
  } catch {
    // Older SQLite builds (<3.42) or read-only handles may not accept FTS5 secure-delete.
  }
}

export function listKernelTables(sqlite: Database.Database): string[] {
  const rows = sqlite
    .prepare(
      `SELECT name FROM sqlite_master
       WHERE type = 'table'
         AND name NOT LIKE 'sqlite_%'
         AND name != '${MIGRATIONS_TABLE}'
       ORDER BY 1`,
    )
    .all() as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

/**
 * The F2 audit trail. Mirrors drizzle/0026_audit_events.sql exactly; every statement is
 * idempotent so the healer is safe on every boot for a DB baseline-stamped past 0026.
 */
/**
 * The email channel (F5b), for a database stamped past 0030 without the tables.
 * Mirrors drizzle/0030_email_channel.sql.
 */
function ensureEmailChannelTables(sqlite: Database.Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS email_channels (
      id text PRIMARY KEY NOT NULL,
      workspace_id text NOT NULL,
      agent_id text NOT NULL,
      address text NOT NULL,
      unknown_sender_policy text NOT NULL,
      status text NOT NULL,
      created_at integer NOT NULL,
      CONSTRAINT email_channels_policy_check CHECK (unknown_sender_policy IN ('ignore', 'refuse')),
      CONSTRAINT email_channels_status_check CHECK (status IN ('active', 'disabled'))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS email_channels_address_unique ON email_channels (address);
    CREATE INDEX IF NOT EXISTS email_channels_workspace_idx ON email_channels (workspace_id);
    CREATE TABLE IF NOT EXISTS email_sender_allowlist (
      id text PRIMARY KEY NOT NULL,
      channel_id text NOT NULL REFERENCES email_channels(id) ON DELETE cascade,
      pattern text NOT NULL,
      user_id text
    );
    CREATE UNIQUE INDEX IF NOT EXISTS email_sender_allowlist_pattern_unique ON email_sender_allowlist (channel_id, pattern);
    CREATE TABLE IF NOT EXISTS email_inbound_seen (
      provider_message_id text PRIMARY KEY NOT NULL,
      channel_id text NOT NULL REFERENCES email_channels(id) ON DELETE cascade,
      received_at integer NOT NULL
    );
    CREATE INDEX IF NOT EXISTS email_inbound_seen_channel_idx ON email_inbound_seen (channel_id, received_at);
    CREATE TABLE IF NOT EXISTS email_threads (
      id text PRIMARY KEY NOT NULL,
      channel_id text NOT NULL REFERENCES email_channels(id) ON DELETE cascade,
      thread_id text NOT NULL,
      root_message_id text NOT NULL,
      sender_key text NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS email_threads_root_unique ON email_threads (channel_id, root_message_id, sender_key);
  `);
}

function ensureAuditTables(sqlite: Database.Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS audit_events (
      seq integer PRIMARY KEY AUTOINCREMENT NOT NULL,
      id text NOT NULL,
      tenant_id text NOT NULL,
      org_id text,
      at integer NOT NULL,
      actor_kind text NOT NULL,
      actor_id text,
      agent_id text,
      event text NOT NULL,
      target_kind text,
      target_id text,
      outcome text,
      duration_ms integer,
      item_count integer,
      ref_hash text,
      channel text,
      rule text,
      prev_hash text NOT NULL,
      row_hash text NOT NULL,
      CONSTRAINT audit_events_id_unique UNIQUE(id),
      CONSTRAINT audit_events_actor_kind_check CHECK(actor_kind IN ('user','api_key','system','operator')),
      CONSTRAINT audit_events_outcome_check CHECK(outcome IN ('ok','denied','failed'))
    );
  `);
  // A table created by an earlier 0026 (before the company column) gains it here; ADD COLUMN is
  // not an UPDATE, so the append-only trigger does not fire. Its old rows keep `org_id` NULL and
  // so stay out of every company's Activity Log.
  const columns = sqlite.prepare("PRAGMA table_info(audit_events)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "org_id")) {
    sqlite.exec("ALTER TABLE audit_events ADD COLUMN org_id text");
  }
  if (!columns.some((column) => column.name === "client_ip")) {
    sqlite.exec("ALTER TABLE audit_events ADD COLUMN client_ip text");
  }
  if (!columns.some((column) => column.name === "user_agent")) {
    sqlite.exec("ALTER TABLE audit_events ADD COLUMN user_agent text");
  }
  sqlite.exec(`
    CREATE INDEX IF NOT EXISTS audit_events_tenant_at_idx ON audit_events (tenant_id, at);
    CREATE INDEX IF NOT EXISTS audit_events_tenant_event_at_idx ON audit_events (tenant_id, event, at);
    CREATE INDEX IF NOT EXISTS audit_events_tenant_org_at_idx ON audit_events (tenant_id, org_id, at);
    CREATE TABLE IF NOT EXISTS audit_checkpoints (
      seq integer PRIMARY KEY NOT NULL,
      row_hash text NOT NULL,
      at integer NOT NULL
    );
    CREATE TABLE IF NOT EXISTS audit_purge_window (
      id integer PRIMARY KEY NOT NULL,
      max_seq integer,
      CONSTRAINT audit_purge_window_id_check CHECK(id = 1)
    );
    INSERT OR IGNORE INTO audit_purge_window (id, max_seq) VALUES (1, 0);
    CREATE TRIGGER IF NOT EXISTS audit_events_no_update
    BEFORE UPDATE ON audit_events
    BEGIN
      SELECT RAISE(ABORT, 'audit_events is append-only');
    END;
    CREATE TRIGGER IF NOT EXISTS audit_events_no_delete
    BEFORE DELETE ON audit_events
    WHEN OLD.seq > COALESCE((SELECT max_seq FROM audit_purge_window WHERE id = 1), 0)
    BEGIN
      SELECT RAISE(ABORT, 'audit_events rows may only be purged below the retention window');
    END;
  `);
}

/**
 * The F1 data-source tables (drizzle/0027_data_sources.sql + 0032_data_sources_org_scope.sql),
 * re-created or column-healed for a database that was baseline-stamped past the migration without
 * them — the same heal path as `ensureAuditTables`.
 */
function ensureDataSourceTables(sqlite: Database.Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS data_sources (
      id text PRIMARY KEY NOT NULL,
      tenant_id text NOT NULL,
      organization_id text,
      workspace_id text,
      kind text NOT NULL,
      name text NOT NULL,
      config_sealed text NOT NULL,
      secret_sealed text NOT NULL,
      secret_last4 text,
      status text NOT NULL,
      table_allowlist_sealed text,
      last_sync_at integer,
      last_sync_result text,
      created_by text,
      created_at integer NOT NULL,
      updated_at integer NOT NULL,
      CONSTRAINT data_sources_kind_check CHECK(kind IN ('s3','azure_blob','postgres','mysql')),
      CONSTRAINT data_sources_status_check CHECK(status IN ('active','disabled'))
    );
    CREATE TABLE IF NOT EXISTS data_source_sync_runs (
      id text PRIMARY KEY NOT NULL,
      tenant_id text NOT NULL,
      organization_id text,
      data_source_id text NOT NULL,
      started_at integer,
      finished_at integer,
      files_ok integer,
      files_failed integer,
      error_code text
    );
  `);
  const sourceCols = new Set(tableColumns(sqlite, "data_sources"));
  if (!sourceCols.has("organization_id")) {
    sqlite.exec("ALTER TABLE data_sources ADD COLUMN organization_id text");
  }
  if (!sourceCols.has("workspace_id")) {
    sqlite.exec("ALTER TABLE data_sources ADD COLUMN workspace_id text");
  }
  const runCols = new Set(tableColumns(sqlite, "data_source_sync_runs"));
  if (!runCols.has("organization_id")) {
    sqlite.exec("ALTER TABLE data_source_sync_runs ADD COLUMN organization_id text");
  }
  sqlite.exec(`
    CREATE INDEX IF NOT EXISTS data_sources_tenant_idx ON data_sources (tenant_id);
    CREATE INDEX IF NOT EXISTS data_sources_tenant_org_idx ON data_sources (tenant_id, organization_id);
    CREATE INDEX IF NOT EXISTS data_source_sync_runs_source_idx ON data_source_sync_runs (data_source_id, started_at);
  `);
  if (tableColumns(sqlite, "organizations").includes("tenant_id")) {
    sqlite.exec(`
      UPDATE data_sources
         SET organization_id = (
           SELECT o.id FROM organizations o WHERE o.tenant_id = data_sources.tenant_id LIMIT 1
         )
       WHERE organization_id IS NULL
         AND (SELECT count(*) FROM organizations o WHERE o.tenant_id = data_sources.tenant_id) = 1;
      UPDATE data_source_sync_runs
         SET organization_id = COALESCE(
           (SELECT ds.organization_id FROM data_sources ds WHERE ds.id = data_source_sync_runs.data_source_id LIMIT 1),
           CASE
             WHEN (SELECT count(*) FROM organizations o WHERE o.tenant_id = data_source_sync_runs.tenant_id) = 1
             THEN (SELECT o.id FROM organizations o WHERE o.tenant_id = data_source_sync_runs.tenant_id LIMIT 1)
             ELSE NULL
           END
         )
       WHERE organization_id IS NULL;
    `);
  }
}

/**
 * The F1 operator allowlist (drizzle/0028_destination_allowlist.sql). `mac` is verified row by row
 * at read time, so a heal here changes nothing about tamper evidence.
 */
function ensureDestinationAllowlistTable(sqlite: Database.Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS destination_allowlist (
      id text PRIMARY KEY NOT NULL,
      tenant_id text NOT NULL,
      host text NOT NULL,
      port integer NOT NULL,
      allow_private integer NOT NULL DEFAULT 0,
      mac text NOT NULL,
      created_at integer NOT NULL,
      CONSTRAINT destination_allowlist_port_check CHECK(port BETWEEN 1 AND 65535),
      CONSTRAINT destination_allowlist_allow_private_check CHECK(allow_private IN (0,1))
    );
    CREATE INDEX IF NOT EXISTS destination_allowlist_tenant_host_port_idx ON destination_allowlist (tenant_id, host, port);
  `);
}

export function assertKernelTables(sqlite: Database.Database): void {
  const have = new Set(listKernelTables(sqlite));
  const missing = REQUIRED_TABLES.filter((name) => !have.has(name));
  if (missing.length > 0) {
    throw new Error(`SQLite kernel tables missing: ${missing.join(", ")}`);
  }
}

/**
 * F6 per-agent allowlist (drizzle/0031_agent_tool_allowlist.sql), healed for
 * baseline-stamped databases whose journal claims it is already applied.
 */
function ensureAgentToolAllowlistTable(sqlite: Database.Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS agent_tool_allowlist (
      agent_id text NOT NULL,
      tool_key text NOT NULL,
      PRIMARY KEY (agent_id, tool_key)
    )
  `);
}
