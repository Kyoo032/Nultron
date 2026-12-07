# Map — Database and migrations

Last verified: 2026-12-07 on `perf/fast-ci-and-parse-worker`: `packages/db/src/vault-key.ts:4-5` imports `wrappingKeyFromSecret` and `isServerMode` from narrow `@agentforge/core/{crypto/envelope,server-mode}` subpaths instead of the full `@agentforge/core` barrel so isolated parse children avoid compiling unrelated core modules; vault-key behavior is unchanged.

Last verified for SR-281 (topic branch): `packages/db/src/vault-key.ts:163-174,209-213` reads, validates, and derives the file-backed key on every call; only environment-backed keys are memoized. `vault-key.property.test.ts` covers same-size rewrites with constant stat results.

Last verified for SR-279/SR-280 (topic branch): migration `0033_usage_spend_scope.sql` adds private gateway-key attribution; `0034_audit_request_metadata.sql` adds nullable request metadata to retained audit rows without updating them. `ensure-schema.ts` heals both shapes for baseline-stamped installs, and existing hashes remain valid when metadata is null.

Product: both · Instance: main :3000

Last verified: 2026-12-03 on `fix/security-audit-and-perf` (`SR-273` + perf wins): `packages/db/src/client.ts` enables SQLite performance pragmas (`synchronous = NORMAL` in WAL mode — crash-safe against DB corruption and Node process crashes, with the documented WAL trade-off that commits not yet checkpointed can roll back on sudden OS power loss — plus `cache_size = -65536`, `mmap_size = 268435456`, `temp_store = MEMORY`); `packages/db/src/schema.ts` and `packages/db/src/ensure-schema.ts` declare and idempotently create 7 hot-path indexes (`HOT_PATH_INDEXES`, including `threads_org_user_agent_created_idx`, `knowledge_retrievals_ws_thread_idx`, and `knowledge_graph_edges_ws_to_idx`) without adding a `0033` journal entry; `packages/db/src/vault-key.ts` memoizes `getLocalVaultKey` keyed by `(dataDir, envSecret, mode)` using `fstatSync` on the opened descriptor; `packages/db/src/tenant-purge.ts` purges `agent_tool_allowlist` rows for removed tenant agents so desk resets leave zero orphaned allowlist entries. Earlier: 2026-12-01 on `fix/audit-e2e-hardening-2026-12-01` (F1 cross-org data-source isolation): migration `0032_data_sources_org_scope.sql` (`packages/db/drizzle/meta/_journal.json` idx `32`, `when: 1788820000025`) and `packages/db/src/schema.ts` declare `data_sources` (with `organization_id`, `workspace_id`, `data_sources_tenant_org_idx`) and `data_source_sync_runs` (with `organization_id`); `ensureDataSourceTables` (`packages/db/src/ensure-schema.ts`) idempotently adds `organization_id`/`workspace_id` on upgrade, backfills single-org tenants, and leaves ambiguous multi-org legacy rows `NULL` to fail closed (`packages/db/src/migrate-0032.test.ts`). Earlier: 2026-11-27 on `fix/pr291-f6-hardening` (F6, SR-235): migration `0031_agent_tool_allowlist.sql` journal timestamp fixed to `when: 1788820000024` (after `0026_audit_events` `1788820000018`, preserving slots for `0027..0030`), adding `agent_tool_allowlist(agent_id, tool_key, PRIMARY KEY(agent_id, tool_key))` applied idempotently by `ensureSchema`. Before that: 2026-11-26 on `devin/1795703645-injection-layer2` (F6): migration `0031_agent_tool_allowlist.sql` adds `agent_tool_allowlist(agent_id, tool_key, PRIMARY KEY(agent_id, tool_key))` — composite key, no tenant column, applied idempotently by `ensureSchema`. Before that: 2026-11-26 on `devin/1795694018-audit-log` (F2, branch head `5fd2adfe`): migration `0026_audit_events.sql` adds the append-only audit trail — `audit_events` (SHA-256 `prev_hash`/`row_hash` chain, UPDATE always refused, DELETE refused above `audit_purge_window.max_seq`), `audit_checkpoints`, and `audit_purge_window` — all `IF NOT EXISTS`/`OR IGNORE` replay-safe and mirrored by the `ensureAuditTables` healer in `ensure-schema.ts` for baseline-stamped DBs; `tenant-purge.ts` classifies `audit_events` under `KEPT_TENANT_TABLES` (a reset must not hide the trail) and `audit_checkpoints`/`audit_purge_window`/`sqlite_sequence` under `SHARED_TABLES`.
Last verified: 2026-11-26 on `devin/1795703635-f5a-versioned-api` (F5a, DFIND-174): migration `0029_agent_api_keys.sql` adds `agent_api_keys` (desk API keys — SHA-256 `key_hash` BLOB(32) + `key_prefix` UNIQUE, `status`/`revoked_at` CHECK-paired, positive-or-null `rate_limit_rpm`) and `api_jobs` (async public-API runs, `result_sealed` AES-256-GCM) — both `IF NOT EXISTS`, journal idx 26; `tenant-purge.ts` classifies both under `TENANT_SCOPED_TABLES` so a purge drops the desk's credentials with its content.

Last verified: 2026-11-26 on `devin/1795703647-email-channel` (F5b, stacked on the F2 branch): migration `0030_email_channel.sql` adds `email_channels` (unique `address`, `unknown_sender_policy` CHECK `'ignore'|'refuse'`, `workspace_id` = the desk's workspace id, same convention as `channel_endpoints`), `email_sender_allowlist` (unique `(channel_id, pattern)`, cascades on channel delete), `email_inbound_seen` (PK `(channel_id, provider_message_id)` — the dedupe the webhook replays against, no body columns anywhere by design), and `email_threads` (unique `(channel_id, root_message_id)` RFC 5322 thread key → sealed `threads` row). All `IF NOT EXISTS`/`OR IGNORE` replay-safe and mirrored by `ensureEmailChannelTables` (`packages/db/src/ensure-schema.ts`) for baseline-stamped DBs; pinned by `packages/db/src/migrate-0030.test.ts` including a test that fails if any body/subject/content text column ever appears.

Last verified: 2026-11-26 on `devin/1795694018-audit-log` (F2, branch head `5fd2adfe`): migration `0026_audit_events.sql` adds the append-only audit trail — `audit_events` (SHA-256 `prev_hash`/`row_hash` chain, UPDATE always refused, DELETE refused above `audit_purge_window.max_seq`), `audit_checkpoints`, and `audit_purge_window` — all `IF NOT EXISTS`/`OR IGNORE` replay-safe and mirrored by the `ensureAuditTables` healer in `ensure-schema.ts` for baseline-stamped DBs; `tenant-purge.ts` classifies `audit_events` under `KEPT_TENANT_TABLES` (a reset must not hide the trail) and `audit_checkpoints`/`audit_purge_window`/`sqlite_sequence` under `SHARED_TABLES`.

Last verified: 2026-11-26 on `devin/1795687213-endpoint-integrity`, for migration `0025_auth_session_endpoint_mac.sql` (`drizzle/meta/_journal.json` idx 25, `ensure-schema.ts`, `migrate-0025.test.ts`): `auth_sessions` gains `gateway_endpoint_mac`, `gateway_endpoint_key`, and `gateway_endpoint_issued_at` so the portal-assigned endpoint and its issued key are authenticated and sealed at rest (DFIND-160). Earlier: 2026-11-24 on `main`, for nullable `auth_sessions.gateway_endpoint` (`packages/db/src/schema.ts`, idempotently added by `ensureAuthSessionsTable` in `packages/db/src/ensure-schema.ts`, pinned by `packages/db/src/auth-sessions.test.ts`), plus `secure_delete`, `journal_size_limit`, `checkpointWalTruncate`, and FTS5 `secure-delete` on `knowledge_chunks` and `market_news_fts` (PR #270), and `knowledge_sources.name` for `origin_kind = 'thread'` sealed via `sealThreadTitle` on write (`packages/host/src/knowledge.ts`, `knowledge-reindex.ts`) and opened via `openThreadTitle` on read (DFIND-148). Before that: 2026-11-09 at 6080cbba plus the working tree of `fix/desk-key-warn`, for the desk wrap-key paragraph (the desk warns, it does not refuse; SR-203). Before that: 2026-11-06 at f6c9acc1 for the desk wrap-key floor paragraph (SR-203). Before that: 2026-10-29 at 464b00c5 for the 2026-10-21 one-agent first-desk comments in `packages/db/src/ensure-local-owner.ts` (`FIRST_RUN_MODES`) and `packages/db/src/portal-owner.ts` (`HOSTED_FIRST_DESK_MODES`). Before that: 2026-10-21 at 8953014 for the test-limit sentence above the unit-suite table. Before that: 2026-09-29 for the three `apps/desktop/main.cjs` citations (`bootstrapPackaged` lines), re-anchored in the
working tree, not committed, after the ffmpeg probe moved behind the first paint. Before that: 2026-09-23 at d4561b8 + uncommitted tree for the migrations table and the numbering note (now
through `0021`), the `auth_sessions` row of the schema families, "Start over, applied at next boot" (every
`reset.ts` citation, and the partial-failure retry) and the drizzle row of Where things live. Not driven:
`0021` has run only in its own test suite. Everything else was last verified 2026-09-20 at a053245 + the
Phase 4 branch `feat/web-phase4-tenant-secrets-rcbu9c` (through e37b3a1); `schema.ts` has grown from 706 to
942 lines since, so the other schema line citations have drifted.

## Overview

`packages/db` is the whole persistence layer: one SQLite file, one Drizzle schema, one committed
migration folder, and the handful of functions that decide *where* that file lives and *which key*
wraps the secrets inside it. Every other package reaches storage through it — `@agentforge/host`
imports `db` for rows and `@agentforge/db/vault-key` for paths.

It is not a database abstraction. Postgres is refused out loud, not fallen back from
(`packages/db/src/vault-key.ts:23-27`), and there is no connection pool and no migration CLI in the
boot path. The tenant dimension landed with Phase 3 lane B and is deliberately narrow: one `tenants`
table (`packages/db/src/schema.ts:32-39`) and exactly one `tenant_id` foreign key, on `organizations`
(`:45-47`), because every content table already reaches an organization directly or through
`workspaces.organization_id`. `auth_sessions` carries a `tenant_id` as well (`:926`), but as a plain
string copied off the session rather than a reference. The data model itself is mapped on its own
page: [tenancy-schema.md](tenancy-schema.md).

## How it works

### Where the data dir is

`localDataDir(env)` (`packages/db/src/vault-key.ts:6-19`) is the one answer to "where does this
install keep its files", and three inputs decide it, in strict precedence:

1. `AGENTFORGE_SETTINGS_PATH` (`:7-13`). If it ends in `.json` or `.enc` the **directory holding it**
   is the data dir (`:9-11`); otherwise the value itself is (`:12`). A settings *file* path and a
   settings *directory* path are both accepted, which is why the extension test exists.
2. `AGENTFORGE_DATA_DIR` (`:14-17`). What the packaged Electron shell sets, to Electron's
   `userData` (`apps/desktop/main.cjs`).
3. `resolve(process.cwd(), "../../data")` (`:18`) — the repo's `data/` folder, resolved **relative to
   the current working directory**, not to the module. Running a script from the repo root instead of
   from a package directory therefore resolves a different data dir.

Only trimmed, non-empty values win: both reads are `?.trim()` and fall through when the result is
empty (`:7`, `:14`).

### Where the SQLite file is

`sqliteFilePath()` (`packages/db/src/vault-key.ts:21-35`) layers `DATABASE_URL` on top of that:

- a `postgres://` or `postgresql://` URL **throws**, with a message that names both supported
  alternatives (`:23-27`). This is the only database-engine decision in the repo, and it is a hard
  refusal rather than a fallback, so a leftover Postgres URL in an environment file fails loudly at
  the first import instead of silently writing to a second SQLite file.
- a `file:` URL has the scheme stripped and is used as a path (`:28-30`);
- any other non-empty `DATABASE_URL` is treated as a bare path (`:31-33`);
- otherwise `<localDataDir()>/agentforge.sqlite` (`:34`).

### The wrap key

`getLocalVaultKey(env)` (`packages/db/src/vault-key.ts:209-242`) returns the AES-256 wrapping key for
every sealed envelope on the install. Its behaviour splits on `isServerMode(env)`, which is
`AGENTFORGE_SERVER` being `1` or `true` (`packages/core/src/server-mode.ts:12-15`):

- **On a desk** (not server mode, `:209-223`): `AGENTFORGE_SECRETS_KEY` when set, else the
  `.master-key` file. A set key under 32 bytes is derived all the same and warned about once, by `warnWeakDeskVaultKey`
  (`:178-187`, SR-203). `readOrCreateMasterKeyFile` (`:163-174`) creates the data dir, and on first use
  writes 32 random bytes as hex with mode `0o600` (`:167`). It reads and validates the current
  contents every time (`:169-172`), including after same-size rewrites with unchanged stat metadata (SR-281).
- **In server mode** (`:224-241`): the env key is mandatory (`:224-226`, message at `:46-49`), and it
  must measure at least `MIN_VAULT_KEY_BYTES` = 32 (`:40`, checked at `:231-233`), then pass the
  variety check (`:234-238`). The `.master-key` fallback is never reached, because a file invented on a
  container layer disappears with the container and takes every sealed envelope with it.

`vaultKeyEntropyBytes(secret)` (`:122-124`, over `decodeVaultKey`, `:132-147`) is the measurement: hex
with an even digit count counts half its length, canonical base64 / base64url counts its decoded
length, and everything else counts **zero**. "Canonical" means re-encoding the decoded bytes
reproduces the same string modulo padding (`isCanonical`, `:118-120`) — that is what stops
`Buffer.from(x, "base64")` from laundering a typed passphrase into "32 bytes". The known limit is
written down above `isCanonical` (`:113-116`): every 44-character string over the base64 alphabet is
valid base64 of 33 bytes and passes.

Whatever comes back is hashed, not used raw: `wrappingKeyFromSecret` is
`sha256(secret)` (`packages/core/src/crypto/envelope.ts:14-16`), so any secret length produces a
32-byte key — which is precisely why the entropy check has to exist separately.

### Opening the connection

`packages/db/src/client.ts` is a module with side effects, and importing it *is* opening the database.
In order:

1. Four `dotenv` loads — `../../.env`, `../../.env.local`, `./.env`, `./.env.local` (`:11-14`).
2. `sqliteFilePath()` and `mkdirSync(dirname(file))` (`:16-17`).
3. **The pending-reset hook** (`:38-46`): when `AGENTFORGE_APPLY_PENDING_RESET === "1"` *and* no
   connection is cached, `applyPendingDataReset(localDataDir())` runs here — the last moment before
   SQLite takes a handle on the files — and logs one line of counts from `resetOutcomeSummary`, a
   warning when something is left for the next launch. It is deliberately gated rather than
   unconditional (`:23-37`): importing this module must never delete data as a side effect of a test or
   a tool that only wanted `db`.
4. The connection, cached on `globalThis` outside production so hot reload does not open a second
   handle (`:19-21`, `:48-51`).
5. Pragmas: `journal_mode = WAL`, `foreign_keys = ON`, `secure_delete = ON`, `journal_size_limit = 16777216`, and `busy_timeout = 5000` (`:53-63`).
6. `ensureSchema(sql)` (`:64`) — which also enables FTS5 `secure-delete` on `knowledge_chunks` and `market_news_fts` (`enableFtsSecureDelete` in `ensure-schema.ts`) — then `drizzle(sql, { schema })` (`:78`). `checkpointWalTruncate()` (`:70-76`) runs a best-effort `wal_checkpoint(TRUNCATE)` after sensitive deletes (`deleteSource`, `deleteMemory`, `sweepOrphanSources`, `deleteThread`) so removed frames are truncated from `-wal`.

The two processes allowed to set `AGENTFORGE_APPLY_PENDING_RESET=1` are the webdev server
(`apps/web/server-env.ts:54`, imported first precisely because ESM hoists imports — `:5-8`) and the
packaged shell's `bootstrapPackaged()` (`apps/desktop/main.cjs`).

### The schema

`packages/db/src/schema.ts` (706 lines) is Drizzle `sqliteTable` declarations only — no queries. Two
helpers set the house conventions: `uuidPk()` gives a text primary key defaulted from
`crypto.randomUUID()` (`:3-7`), and `createdAt()` gives a `timestamp_ms` integer (`:9-13`). Newer
tables skip both and declare plain `text("id").primaryKey()` with raw integer timestamps
(`artifacts`, `:623-639`).

The families:

| Family | Tables | Scope columns |
|---|---|---|
| Identity and tenancy | `tenants` (`:32`), `user` (`:15`), `organizations` (`:41`), `organization_members` (`:60`), `workspaces` (`:78`), `workspace_members` (`:97`) | `organizations.tenant_id` (`:45`) is the only foreign key into `tenants`; `organization_id` from `organization_members` down; `workspaces` carries `organization_id` (`:82`) |
| Agents | `agents` (`:118`), `agent_versions` (`:142`), `tools` (`:163`), `agent_tool_bindings` (`:177`) | `agents` carries both (`:122`, `:125`); `tools.organization_id` is **nullable** (`:167`) because platform tools are global |
| Conversation | `threads` (`:194`), `messages` (`:214`), `runs` (`:231`), `tool_invocations` (`:256`) | `threads` carries both (`:198`, `:201`); the other three carry `organization_id` only |
| Knowledge | `knowledge_soul` (`:274`), `knowledge_memories` (`:283`), `knowledge_sources` (`:295`), `knowledge_workspace_backend` (`:326`), `knowledge_backend_outbox` (`:347`), `knowledge_settings` (`:364`), `knowledge_vectors` (`:372`), `knowledge_retrievals` (`:397`), `knowledge_graph_nodes` (`:426`), `knowledge_graph_edges` (`:445`), `knowledge_verify` (`:463`), `knowledge_maps` (`:470`) | `workspace_id` on every one, as primary key on the singleton tables |
| Media | `media` (`:478`) | `organization_id` only (`:482`) — no workspace column |
| Edit | `edit_projects` (`:496`), `edit_ops` (`:520`), `edit_snapshots` (`:541`), `edit_jobs` (`:555`), `edit_cards` (`:582`), `edit_unplaced` (`:605`) | only `edit_projects` carries `organization_id` + `workspace_id` (`:500`, `:503`); the other five hang off `project_id` |
| Job outputs | `artifacts` (`:623`), `datasets` (`:642`) | `workspace_id` only (`:627`, `:646`) |
| Market | `market_cache` (`:666`) | **neither** — keyed `(ticker, kind)`, shared across the install (`:659-664`) |
| Hosted sessions | `auth_sessions` (`:922`) | `tenant_id`, `user_id`, `org_id` as plain strings; desktop and webdev never write it. Since `0021` the `id` is `sha256(cookie id)`, never the cookie itself, and two columns carry the portal re-check: `portal_checked_at` and `refresh_sealed`, the portal refresh token sealed under a key derived from the wrap key (`:934-935`) |

Two tables exist only in SQL and have no Drizzle declaration, because they are FTS5 virtual tables:
`knowledge_chunks` (`packages/db/drizzle/0003_knowledge.sql`) and `market_news_fts`
(`packages/db/drizzle/0009_market.sql`). The schema file says so at `:662-664`.

### Migrations

`ensureSchema(sqlite)` (`packages/db/src/ensure-schema.ts:201-251`) runs on **every boot**, from
`client.ts:60`. There is no separate migrate step in the app's start path.

`migrationsFolder()` (`:64-79`) resolves the committed folder: `AGENTFORGE_MIGRATIONS_DIR` when set
*and existing* (`:66-72`), else `../../packages/db/drizzle` relative to `process.cwd()` (`:73-77`),
else a throw that lists what it tried (`:87`). The packaged shell sets the env var to
`process.resourcesPath/drizzle` (`apps/desktop/main.cjs`, assigned at `:647`).

What `ensureSchema` then does:

1. Reads `meta/_journal.json` and hashes each `.sql` file with SHA-256, matching
   `drizzle-orm/migrator.js` (`readMigrations`, `:81-103`, hash at `:99`).
2. Counts the 20 `REQUIRED_TABLES` (`:8-29`). A database with *some* but not all of them **refuses to
   run** — `"SQLite schema is partially initialized"` (`:197-202`) — unless the only missing ones are
   the six edit tables (`missingOnlyEditTables`, `:40-42`), which are healed below.
3. Turns `foreign_keys` **off** for the DDL (`:206`), because generated migrations are not
   topologically ordered and SQLite validates parents on `CREATE` when FKs are on. Back on at `:224`.
4. Either **baseline-stamps** (all kernel tables present but zero journal rows: insert every
   migration's hash without running it, `:209-213`, `stampMigrations` at `:146-152`) or **applies
   pending** ones in one transaction, skipping anything whose `when` is not strictly greater than the
   newest applied `created_at` (`applyPendingMigrations`, `:154-176`, the comparison at `:163-165`).
5. Runs twelve idempotent `ensure*` healers (`:225-236`) that re-declare or `ALTER` their way to the
   current shape for databases that were baseline-stamped past a migration they never actually ran.
   `ensureTenantTables` (`:235`, defined `:418-452`) is the newest, and its header explains why
   `tenants` is deliberately **not** in `REQUIRED_TABLES` (`:410-413`): an existing desktop database
   has every other kernel table and no `tenants`, which would make step 2 throw on first launch.
6. `assertKernelTables` (`:237`, defined `:693-699`) throws if anything is still missing.

The committed migrations, in journal order (`packages/db/drizzle/meta/_journal.json`):

| File | Adds |
|---|---|
| `0000_smiling_skin.sql` | The whole kernel: `user`, `organizations`, `organization_members`, `workspaces`, `workspace_members`, `agents`, `agent_versions`, `tools`, `agent_tool_bindings`, `threads`, `messages`, `runs`, `tool_invocations`, `media`, with their indexes |
| `0001_mysterious_ricochet.sql` | `workspaces.template_pack` |
| `0002_workspace_product_modes.sql` | `workspaces.product_modes` |
| `0003_knowledge.sql` | `knowledge_soul`, `knowledge_memories`, `knowledge_sources`, and the FTS5 `knowledge_chunks` |
| `0004_knowledge_rag.sql` | `knowledge_settings`, `knowledge_vectors`, `knowledge_maps` |
| `0005_overconfident_bromley.sql` | The six Edit tables: `edit_projects`, `edit_ops`, `edit_snapshots`, `edit_jobs`, `edit_cards`, `edit_unplaced` |
| `0006_artifacts.sql` | `artifacts` + `artifacts_ws_mode_idx` |
| `0007_datasets.sql` | `datasets` + `datasets_ws_idx` |
| `0008_knowledge_source_origin.sql` | Declares `knowledge_sources` **with** `origin_kind` / `origin_id` for fresh installs only; the columns and their unique index on existing tables are added by `ensureKnowledgeSourceOrigin` instead, because SQLite has no `ALTER TABLE IF EXISTS` (`0008_knowledge_source_origin.sql:1-4`) |
| `0009_market.sql` | `market_cache` + the FTS5 `market_news_fts` |
| `0010_knowledge_retrievals.sql` | `knowledge_retrievals` + two workspace indexes |
| `0011_knowledge_graph.sql` | `knowledge_graph_nodes`, `knowledge_graph_edges`, `knowledge_verify` |
| `0012_knowledge_vectors_model_idx.sql` | `knowledge_vectors_ws_model_idx` on `(workspace_id, model)` — the hybrid-retrieval lookup was a full table scan without it (`0012_knowledge_vectors_model_idx.sql:1-4`) |
| `0013_knowledge_weknora.sql` | `knowledge_workspace_backend` and `knowledge_backend_outbox`. `knowledge_sources.external_id` is deliberately **not** here — a bare `ALTER` would fail on a second application, so `ensureKnowledgeBackendTables` owns it (`0013_knowledge_weknora.sql:13-18`) |
| `0014_auth_sessions.sql` | `auth_sessions` + `auth_sessions_user_seen_idx`, `auth_sessions_expires_idx` |
| `0015_tenants.sql` | `tenants` + `tenants_slug_unique`, the `local-tenant` row, `organizations.tenant_id` backfilled to it, and the move of organization slug uniqueness from `organizations_slug_unique` to `organizations_tenant_slug` (`0015_tenants.sql:42-46`). Additive and one-way: the runner has no `down` and SQLite before 3.35 cannot drop a column (`0015_tenants.sql:12-13`) |
| `0016_tenant_usage.sql` | `tenant_usage` — one row per gateway call, priced in USD micros. See [`tenant-usage-ledger.md`](tenant-usage-ledger.md) |
| `0018_tenant_state.sql` | `tenant_state` + `tenant_state_key_idx` — a tenant's sealed settings and gateway verdict as rows on the hosted server, keyed `(tenant_id, key)` and cascading on tenant delete. See [`tenant-secrets-backend.md`](tenant-secrets-backend.md) |
| `0017_tenant_plan.sql` | `tenant_plan` (one row per tenant), `tenant_seat` + `tenant_seat_live_idx`, `billing_events` + `billing_events_tenant_idx`, and `tenant_usage.billing_period_start` with `tenant_usage_period_idx`. It re-declares `tenant_usage` before its `ALTER` so a database baseline-stamped past `0016` without the table does not abort the transaction (`0017_tenant_plan.sql:111-114`, `ALTER` at `:144`). See [`tenant-entitlement.md`](tenant-entitlement.md) |
| `0019_tenant_storage.sql` | `tenant_storage` — the byte counter a quota is enforced against, maintained on every write and delete instead of summed on demand (`0019_tenant_storage.sql:8-13`). See [`tenant-object-storage.md`](tenant-object-storage.md) |
| `0020_tenant_reset_audit.sql` | `tenant_reset_audit` + `tenant_reset_audit_tenant_idx` — who erased a tenant and when, written before the erase and again after it. See [`hosted-surfaces-and-reset.md`](hosted-surfaces-and-reset.md) |
| `0023_customer_inbox.sql` | `channel_endpoints`, `customer_conversations`, `customer_messages` (2026-11-02): a desk's connected WhatsApp number and what customers send it. Carries `organization_id` and `workspace_id`, **not `tenant_id`** (only `organizations` does, `migrate-0015.test.ts`); healed by `ensureCustomerInboxTables` and purged with the tenant. See [`customer-inbox.md`](customer-inbox.md). This page does not yet describe `0022`. |
| `0021_auth_session_hardening.sql` | Rebuilds `auth_sessions` (2026-09-23): `id` becomes `sha256(cookie id)` in lowercase hex, and it adds `portal_checked_at` and `refresh_sealed`. **Every existing row is dropped**, so every browser signed in to a hosted deployment signs in once more; those rows were keyed by raw cookie ids that no digest lookup can match again. Rebuilt rather than altered because an `ALTER TABLE … ADD` cannot be replayed on a database whose journal was rewound past it. The desktop and webdev never write the table ([SR-60](../security-register.md#sr-60), [SR-64](../security-register.md#sr-64)) |
| `0030_email_channel.sql` | `email_channels`, `email_sender_allowlist`, `email_inbound_seen`, `email_threads` (2026-11-26): the email channel — one address per agent, the sender allowlist it maps to desk users, the dedupe table, and the RFC 5322 thread root → sealed `threads` mapping. `workspace_id` keys them to the desk like `0023`; the three child tables cascade on `email_channels`, so `tenant-purge.ts` classifies `email_channels` under `WORKSPACE_SCOPED_TABLES` and the rest under `CASCADED_TABLES`. Healed by `ensureEmailChannelTables`. See [`channels.md`](channels.md). This page does not yet describe `0024`–`0029`. |

**The journal is not in number order, on purpose.** The array runs `0016` → `0018` → `0017` → `0019` →
`0020` → `0021`. Phase 5 lane B reserved `0017` while Phase 4 took `0018`, and the runner is forward-only on
`when`, not on `idx`: it applies an entry only when `lastAppliedCreatedAt < entry.when`
(`applyPendingMigrations`, `packages/db/src/ensure-schema.ts`). So `0017` carries `when: 1788820000011`, above
`0018`'s `1788820000010`, and sits after it in the array; a `when` below it would have been skipped on every
database that had already run `0018` (`0017_tenant_plan.sql:9-17`). `0019`, `0020` and `0021` follow at
`…012`, `…013` and `…014`. `packages/db/src/migrate-0018.test.ts` asserts ascending `when` order, and
`migrate-0017.test.ts` … `migrate-0021.test.ts` each assert their own file's place.

`ensureAuthSessionTables` (`packages/db/src/ensure-schema.ts:405`) mirrors `0021`'s shape for a database
stamped past it without the columns, and **only ever adds**: it never drops a row, because it runs on every
boot and dropping there would sign every hosted browser out on each restart.

From `0010` onward each file re-declares its tables with `CREATE TABLE IF NOT EXISTS`, on the stated
reasoning that a baseline-stamped database has the journal row but not necessarily the table
(`0012_knowledge_vectors_model_idx.sql:6-8`).

### The single local owner

There is exactly one user row, and it is a constant, not a login:
`LOCAL_OWNER_ID = "local-owner"`, `PERSONAL_ORG_SLUG = "personal"`, `HOME_WORKSPACE_SLUG = "home"`,
`HOME_WORKSPACE_NAME = "Default"`, `LEGACY_HOME_WORKSPACE_NAME = "Home"`
(`packages/core/src/local-owner.ts:1-14`). Phase 3 added the tenant trio beside them:
`LOCAL_TENANT_ID = "local-tenant"`, `LOCAL_TENANT_SLUG = "local"`, `LOCAL_TENANT_NAME = "Local"`
(`:7-9`). The id is deterministic rather than a UUID so a migrated desktop and a fresh install agree
on it (`:2-6`).

`ensureLocalOwner(db, preferredWorkspaceId?)` (`packages/db/src/ensure-local-owner.ts:20-124`) is
idempotent and runs on every tenant resolution (`packages/host/src/tenant.ts:120`). It, in order:
inserts the owner row if absent (`:21-29`, email `local@agentforge.local`); re-asserts the
`local-tenant` row (`:31-41`) for a test schema built without migration 0015 or the healer; looks up
the `personal` org **by tenant and slug together** and inserts it with `tenantId: LOCAL_TENANT_ID`
if absent (`:43-61`, the reason at `:43-44`: slug alone would pick an arbitrary tenant's "personal"
org once a second tenant exists); creates the `home` workspace named `Default` with
`WORK_PRODUCT_MODES` if the org owns none (`:63-75`); **renames a leftover `Home` to `Default`** on
the home slug (`:77-81`); ensures the org membership (`:83-94`) and the workspace membership
(`:101-113`); and returns the `TenantContext`, now carrying `tenantId: org.tenantId` (`:115-123`).
The workspace is chosen by `pickWorkspaceId` (`packages/core/src/local-owner.ts:24-39`): the
preferred id when it exists, else the `home` slug, else the first row, else
`throw new Error("workspace_missing")`.

The same file owns the workspace CRUD the rail uses: `listLocalWorkspaces` (`:126-128`),
`createLocalWorkspace` (`:130-168`, slug collisions get a random 8-char suffix, up to 8 attempts,
`:139-149`), `updateLocalWorkspace` (`:170-193`) and `deleteLocalWorkspace` (`:214-233`), which
**refuses to delete the `home` desk** with `code: "protected"` (`:227-229`) and wipes that
workspace's knowledge rows through raw `db.$client` statements first (`wipeKnowledgeForWorkspace`,
`:199-212`).

`packages/db/src/seed.ts` is the `db:seed` entry point: it registers the platform and university tool
catalogs (`:14-15`), inserts any tool key not already present with `organizationId: null` (`:17-30`),
then calls `ensureLocalOwner(db)` (`:32`) and exits.

### Start over, applied at next boot

`packages/db/src/reset.ts` implements a wipe that is **queued while the app runs and applied on the
next boot**, because the database is open and ffmpeg may still be writing.

- `requestDataReset(dir, entries)` (`:103-110`) validates every entry first (`rejectReason`, `:55`:
  must be a non-empty relative string, no drive letter, no leading separator, no `..`) and throws
  before writing anything if one fails. It then writes `reset-pending.json` (`:26`) as a temp file and
  renames it (`writeMarker`, `:112-120`) — a half-written marker would be read as malformed on the next
  boot and silently cancel the wipe. The caller is the Settings handler:
  `requestDataReset(localDataDir(), [...HOST_RESET_ENTRIES])` (`packages/host/src/handlers/settings.ts`).
- `applyPendingDataReset(dir)` (`:296-338`) is safe on every boot. No marker → no-op (`:302-304`). A
  marker that is unreadable or not a valid v1 object is **deleted and the data kept** (`:305-316`) —
  a wipe is never inferred. Otherwise it removes each listed entry plus, unless the marker says the
  database is already gone, the SQLite trio (`SQLITE_ENTRIES`, `:29`; `withDatabase`, `:318-319`).
- **A wipe that fails part-way is retried, not dropped (2026-09-23).** Each removal reports `removed`,
  `absent`, `skipped` or `failed`, and only `failed` keeps the wipe pending. When everything went the
  marker is deleted and the outcome says `applied: true` (`:332-334`); otherwise `keepForRetry`
  (`:276-289`) rewrites the marker to name only what is still owed, and the next launch finishes it.
  The database goes back on that list only when part of it is what failed (`database: false` on the
  marker, `:40`): once it is gone the app opens a fresh one on the same boot, and a retry must not
  delete that. A marker that cannot be rewritten leaves the original in place, so the next boot retries
  the whole wipe (`:285-288`). Before, the marker was dropped whatever happened and the outcome always
  said applied — a locked `.master-key` simply stayed behind ([SR-77](../security-register.md#sr-77)).
- `removeEntry` (`:175-206`) never throws. Beyond the name check it resolves the parent's real path
  (`realTarget`, `:163`) and re-checks containment (`:191-194`) before `rmSync`, then deletes the
  **resolved** path rather than the spelling (`:197`), so a junction swap between check and delete
  cannot redirect it. A failure is logged by the entry's name and its error code, never its path
  (`:198-203`), because the entry can be the key file ([SR-78](../security-register.md#sr-78)).
- `removeDatabaseElsewhere` (`:216-269`) covers a `DATABASE_URL` pointing outside the data dir, which
  the relative entries would otherwise miss entirely. It only runs when the directory being wiped
  *is* this install's data dir (`:220-222`), skips a refused (Postgres) URL (`:224-229`), and uses
  `lstat` so a symlink parked at the database path is reported and left alone. It returns what it
  could not remove, which keeps the wipe pending like any other failure.
- `resetOutcomeSummary` (`:345`) is the boot log line — counts only, because `removed` and `failed` hold
  names such as the key file's and, for a database outside the data dir, an absolute path.
- The directory itself is never removed, because in the packaged app it is also Electron's userData /
  Chromium profile dir (`:8-10`).

`hasPendingDataReset` (`:361-363`) and `pendingResetPath` (`:356-358`) are what Settings uses to show
and cancel a queued wipe.

### The repository layer

`DrizzleAgentRepository` (`packages/db/src/repos/drizzle-agent-repository.ts:77-163`) is the only repo
in this package, implementing `AgentRepository` from core. Every method takes `organizationId` as its
first argument and `and()`s it into the `where` clause (`:96-141`), so a lookup by id alone is not
expressible through this class.

It also seals one column: `insertVersion` writes `systemPrompt` through `sealText`
(`:87`, `:16-18` — `sealPayload(value, getLocalVaultKey())` serialized to JSON) and `toVersion` reads
it back through `openText` (`:57`, `:20-33`). `openText` is deliberately forgiving: unparseable JSON
is treated as the raw value (`:22-26`) so a legacy plaintext prompt still opens, but a value that
parses and then fails to unseal returns the **empty string** (`:27-32`, the `catch` at `:30-31`), not
the ciphertext.

### Scripts

The root `package.json` exposes three, each a `pnpm --filter @agentforge/db` passthrough
(`package.json:13-15`) to a script in `packages/db/package.json:11-17`:

| Root script | Runs | Notes |
|---|---|---|
| `db:push` | `drizzle-kit push` | Pushes `src/schema.ts` straight at the database, bypassing the journal. Not what boot does. |
| `db:seed` | `tsx src/seed.ts` | Tools catalog + local owner; calls `process.exit(0)` on success (`packages/db/src/seed.ts:34`). |
| `db:studio` | `drizzle-kit studio` | Browser inspector. |

All three resolve the database through `packages/db/drizzle.config.ts:5-16`, which is a **second,
independent** implementation of the path rules — see Gotchas. `generate` (`drizzle-kit generate`) is
a package script only, not exposed at the root (`packages/db/package.json:12`).

## Where things live

| File | Role |
|---|---|
| `packages/db/src/vault-key.ts` | `localDataDir()`, `sqliteFilePath()`, `getLocalVaultKey()`, `vaultKeyEntropyBytes()`. Exported as the `@agentforge/db/vault-key` subpath so a path-only consumer does not open the database. |
| `packages/db/src/client.ts` | Opens better-sqlite3, sets pragmas, runs the reset hook and `ensureSchema`, exports `db` / `sql` / `Database`. |
| `packages/db/src/schema.ts` | Every Drizzle table. No queries. |
| `packages/db/src/ensure-schema.ts` | `migrationsFolder()`, `ensureSchema()`, baseline stamping, the `ensure*` healers, `assertKernelTables`. |
| `packages/db/drizzle/` | The 22 committed `.sql` migrations, `0000`-`0021`, plus `meta/_journal.json`, whose array runs `0018` before `0017` (see the numbering note). |
| `packages/db/src/ensure-local-owner.ts` | The single owner, org, home workspace, and workspace CRUD. |
| `packages/core/src/local-owner.ts` | The id/slug/name constants and `pickWorkspaceId`. |
| `packages/db/src/seed.ts` | `db:seed` entry point. |
| `packages/db/src/reset.ts` | Queue, validate and apply a "Start over" wipe. |
| `packages/db/src/repos/drizzle-agent-repository.ts` | `AgentRepository` over Drizzle, with the `systemPrompt` seal. |
| `packages/db/src/index.ts` | The public surface: `db`, `sql`, schema re-export, reset API, `ensureLocalOwner` family, `DrizzleAgentRepository`. |
| `packages/db/drizzle.config.ts` | `drizzle-kit`'s own view of the database URL, for `push` / `studio` / `generate`. |

## Gotchas

**Importing `@agentforge/db` opens the database.** `client.ts` is all top-level side effects — dotenv,
`mkdirSync`, possibly a data wipe, the connection, the pragmas, the migrations (`:11-48`). Anything
that only wants a *path* must import `@agentforge/db/vault-key` instead
(`packages/db/package.json:8`), which is what the host does throughout
(`packages/host/src/datasets.ts:5`, `packages/host/src/components/paths.ts:22`,
`packages/host/src/components/log.ts:13`).

**The data dir depends on the working directory.** The last fallback is
`resolve(process.cwd(), "../../data")` (`packages/db/src/vault-key.ts:18`), which only lands on the
repo's `data/` when cwd is a package directory two levels down. A script run from the repo root gets
`<repo-parent>/../data`. Set `AGENTFORGE_DATA_DIR` rather than relying on it.

**`drizzle.config.ts` re-implements the path rules and disagrees.** It reads only
`AGENTFORGE_DATA_DIR` (never `AGENTFORGE_SETTINGS_PATH`) and it *silently falls back* on a Postgres
URL instead of throwing (`packages/db/drizzle.config.ts:6-11`). So `db:push` and `db:studio` can open
a different file than the app does, on exactly the environments where the app would have refused to
start.

**`db:push` is not how the schema is applied.** Boot uses `ensureSchema` over the committed journal
(`packages/db/src/client.ts:51`). `drizzle-kit push` diffs `src/schema.ts` against the live database
and writes no journal row, so a pushed database and a migrated one can end up stamped differently.

**Baseline stamping means a journal row is not proof a migration ran.** A database with all 20 kernel
tables and an empty journal gets every hash inserted without executing anything
(`packages/db/src/ensure-schema.ts:218-222`). That is the whole reason the `ensure*` healers and the
defensive `CREATE TABLE IF NOT EXISTS` in `0010`-`0018` exist. When you add a migration that
`ALTER`s a table, add a matching healer — a bare `ALTER` will fail on a second application.

**A partially initialized database refuses to boot rather than repairing itself**
(`packages/db/src/ensure-schema.ts:206-211`), with one carve-out for the six edit tables
(`:40-42`). The error names the missing tables; the fix is to restore or delete the file, not to
re-run migrations.

**`meta/` holds only four snapshots** — `0000`, `0001`, `0002`, `0005` — for sixteen journal entries.
`ensureSchema` never reads snapshots (it reads `_journal.json` and the `.sql` files,
`packages/db/src/ensure-schema.ts:90-112`), so boot is unaffected; `drizzle-kit generate` is the tool
that wants them, and it should be expected to behave oddly here.

**Foreign keys are off during migration and on afterwards** (`:215`, `:233`), and `client.ts` sets
`foreign_keys = ON` *before* calling `ensureSchema` (`:45`, `:51`). The pragma you observe at runtime is
the post-migration one.

**`busy_timeout` is 5 s since Phase 3, and that is the whole concurrency story.** The pragmas are
`journal_mode = WAL` (`packages/db/src/client.ts:44`), `foreign_keys = ON` (`:45`) and
`busy_timeout = 5000` (`:50`). WAL gives concurrent readers with one writer; without the timeout a
second writer got `SQLITE_BUSY` immediately instead of waiting. The comment above it (`:46-49`) makes
a `SQLITE_BUSY` that still reaches a client the trigger for revisiting the engine choice, so treat
one as a finding, not a flake.

**The connection is cached on `globalThis` only outside production** (`:40-42`). In production every
import of a fresh module graph opens a new handle — and skips the reset hook, which is gated on the
cache being empty (`:35`).

**The desk path measures the 32-byte floor, and only warns.** `warnWeakDeskVaultKey`
(`packages/db/src/vault-key.ts:178-187`) logs `DESK_VAULT_KEY_WEAK_WARNING` once per process when
`AGENTFORGE_SECRETS_KEY` is set and `vaultKeyEntropyBytes` is under 32. `getLocalVaultKey` calls it first on a desk (`:192`) and
the web server calls it at boot, but the key is still hashed by `wrappingKeyFromSecret`
(`packages/core/src/crypto/envelope.ts:14-16`) exactly as before, because refusing it locked out a desk
with data already sealed under it. Server mode refuses instead and adds
the variety check; a desk does not, so `"0".repeat(64)` and a typed 44-character base64-alphabet
passphrase still pass a desk. A blank value falls back to `.master-key` (SR-203).

**`docs/internal/web-security-spec.md:74` is stale on this subsystem.** Row S1 says the `.master-key`
fallback "throws when `NODE_ENV=production`" and cites `packages/db/src/vault-key.ts:37-51`. The code
gates on `isServerMode` — `AGENTFORGE_SERVER` being `1`/`true`
(`packages/db/src/vault-key.ts:189`, `packages/core/src/server-mode.ts:12-15`) — and `NODE_ENV`
appears nowhere in the file; lines `37-51` are the constant declarations. Read the code, not the row.

**`seed.ts` prints the wrong desk name.** Its success line says "Seeded local owner, Default
workspace, and tools" (`packages/db/src/seed.ts:33`), which happens to match
`HOME_WORKSPACE_NAME = "Default"` (`packages/core/src/local-owner.ts:12`) — but the workspace *slug*
is `home` (`:11`), and `Home` is the legacy **name** that `ensureLocalOwner` migrates away from
(`packages/db/src/ensure-local-owner.ts:77-81`). Name, slug and legacy name are three different
strings; do not match on the printed one.

**A "Start over" removes `.master-key`** (`packages/host/src/handlers/settings.ts:284`). Anything
still sealed with the old wrap key after that is unreadable by design — which is why the SQLite trio
goes with it (`packages/db/src/reset.ts:29`, `:270`).

**`market_cache` has no scope column** (`packages/db/src/schema.ts:894-905`). It is a read-through
cache keyed `(ticker, kind)` shared by every workspace on the install; it is not per-desk data and a
desk wipe does not isolate it.

## Verify

Nothing in `.cursor/skills/verify-agentforge/features/` drives `packages/db` directly — the feature
files are user-POV and this subsystem has no screen. The two that come closest exercise it from
above:

- [`features/settings.md`](../../../.cursor/skills/verify-agentforge/features/settings.md) — the
  **Start over** card is the only user-facing path into `reset.ts`. Its recipe deliberately stops at
  proving the `RESET` typed-confirm enables `settings-reset-all-submit` and then cancels, so the walk
  never actually reaches `requestDataReset`. `settings-reset-pending` / `settings-reset-pending-cancel`
  cover `hasPendingDataReset` and the marker's deletion.
- [`features/data.md`](../../../.cursor/skills/verify-agentforge/features/data.md) — uploading a CSV
  and reopening it from `data-saved` is the cheapest end-to-end proof that the `datasets` table was
  created and is workspace-scoped, and it works with no gateway key.

A test may run 30 s (`packages/db/vitest.config.ts:8`), not vitest's default 5 s: `first-desk-modes.test.ts` walks every
source file in `packages` and `apps` and takes 5.2 s alone, so it failed whenever the machine was busy.

The real coverage is the unit suite, `pnpm --filter @agentforge/db test`
(`packages/db/package.json:16`, `packages/db/vitest.config.ts`):

| Test file | Proves |
|---|---|
| `packages/db/src/client.test.ts` | `secure_delete`, `foreign_keys`, `journal_mode = wal`, `journal_size_limit`, FTS5 `secure-delete` on `knowledge_chunks`, and raw `.sqlite` + `.sqlite-wal` byte scans confirming deleted B-tree rows and deleted FTS5 tokens leave zero remnants on disk. |
| `packages/db/src/vault-key.test.ts` | The Postgres refusal and `file:` handling (`:40-50`), every entropy case including the documented passphrase limit (`:52-121`), server mode's two refusals and what it accepts (`:123-178`), and that a desk still creates and reuses `.master-key` and still accepts a short env key (`:180-193`). |
| `packages/db/src/ensure-schema.test.ts` | Fresh create, idempotence, baseline stamping, each healer, and `drizzle-kit check` as an anti-drift gate (`:447-475`) — which **skips itself with a warning when `drizzle-kit` is not installed** (`:459-462`), so a green run in a workspace without dependencies proves less than it looks. |
| `packages/db/src/reset.test.ts` | Marker atomicity, escape rejection, the malformed-marker keep-data path, the `DATABASE_URL`-elsewhere trio, and the symlink defenses. |
| `packages/db/src/reset-retry.test.ts` | (2026-09-23) A removal that fails keeps the marker naming only what is left and is not reported as applied; the retry never deletes the database the app opened since, and retries all of it when part of it is what failed; a database outside the data dir that could not be removed keeps the marker too; the log names the entry and the error code, never the path; `resetOutcomeSummary` is counts only |
| `packages/db/src/ensure-local-owner.test.ts` | `Default`/`home` naming, the `Home` → `Default` rename, and that the home desk cannot be deleted. |
| `packages/db/src/auth-sessions.test.ts` | `auth_sessions` is created by the migration, matches the Drizzle table, survives a second `ensureSchema`, and is healed on a baseline-stamped database. |
| `packages/db/src/migrate-0021.test.ts` | (2026-09-23) `0021` on a fresh database and on one upgraded from `0020` — the two columns, every raw-id row deleted and nothing else, its own journal row so the delete never runs twice — its place in the journal, that it rebuilds rather than alters and can be replayed, and that the healer adds the columns to a database stamped past it without them |
| `packages/db/src/repos/drizzle-agent-repository.test.ts` | `systemPrompt` is written as a `sealPayload` envelope and reopens, and a legacy plaintext prompt still opens. |

## Why

**Claim: SQLite is a deliberate choice for the first hosted deployment, not a leftover.**
`docs/internal/web-data-placement-tencent.md:40` — "It is what the code runs today, one server serves
the closed beta … WAL is already on (`packages/db/src/client.ts:44`)". `[Direct]`

**Claim: the Postgres throw is a stated Phase 3 decision point, not an oversight.**
`docs/internal/web-migration-plan.md:31` names the throw and records "Stays SQLite for Phase 0-2.
Phase 3 is the decision point: one file with a tenant column, or a file per tenant, or Postgres", and
`docs/internal/web-pivot-2026-09-18.md:26` restates the rule as "SQLite until the tenancy design says
otherwise" with the tenancy model listed as an open decision at `:36`. `[Supported]`

**Claim: the server-mode wrap key requirement exists to stop a container-local `.master-key`.**
`docs/internal/web-security-spec.md:74` (row S1) lists it as a **before traffic** Phase 1 requirement.
The row's own wording about `NODE_ENV` no longer matches the code (see Gotchas), so this is the
*intent* the row records, not a description of the current gate. `[Supported]`

**Claim: the tenant dimension is real in the schema and now also in request resolution, and the two
arrived as separate lanes.** The schema half is lane B: `tenants` and `organizations.tenant_id`
exist (`packages/db/src/schema.ts:32-39`, `:45-47`) and migration 0015 backfills every existing row
to `local-tenant`. The resolution half is lane C: `getTenant` now takes the verified browser session
and resolves the tenant from it, falling back to the single local owner only off the hosted path
(`packages/host/src/tenant.ts:88-103`, `resolveFromSession` at `:105`, `resolveLocalOwner` at
`:117-132`). In server mode a request with no session is a 401 rather than a fall back to
`local-tenant` (`:96-101`). `ensureTenant`, which lane B defined and left uncalled, has a caller
now: `ensurePortalOwner` writes the tenant row on sign-in (`packages/db/src/portal-owner.ts:89-94`).

What has *not* moved is "Start over": it is still refused on the server, and the reason is still
that a data-dir wipe is every tenant's work rather than the caller's
(`packages/host/src/handlers/settings.ts:339-346`), which is scoping, not resolution. The full
resolution path is its own page: [tenant-resolution.md](tenant-resolution.md). `[Direct]`
