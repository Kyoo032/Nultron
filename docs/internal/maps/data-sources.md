# Map — Data sources (F1: read-only storage and DB connectors)

Product: both · Instance: hosted (server mode); the desk API is tenant-scoped

Last verified: 2026-12-09 on `devin/1796787637-sqlguard` (`SR-299`): the connector guard now blocks Postgres `ts_rewrite`, tablefunc `crosstab`/`crosstab2`/`crosstab3`/`crosstab4`, and `connectby` as SQL-text or relation-name executors, with deterministic and seeded property coverage for direct, quoted, schema-qualified, and whitespace-separated calls while preserving table aliases with column lists. Earlier: 2026-12-03 on `fix/security-audit-and-perf` (`SR-268`): `packages/host/src/data-sources/sql-guard.ts` and `packages/host/src/sql-guard.ts` close comma-join, parenthesized compound `UNION`/`INTERSECT`/`EXCEPT`, Postgres `ONLY`, SQLite `[...]`/backtick identifier, and Postgres backtick/forbidden-function bypasses (pinned by randomized property tests in `packages/host/src/data-sources/sql-guard.property.test.ts`); `packages/host/src/data-sources/sql-query.ts` clamps caller-supplied `dataSourceLimits` so overrides can only tighten caps; `packages/host/src/data-sources/allowlist.ts` compares row HMACs with `crypto.timingSafeEqual`; `packages/host/src/data-sources/store.ts` binds `data_sources` credential/config envelopes with row/column GCM AAD (with authenticated legacy fallback) and fails closed on non-GCM payloads. Earlier: 2026-12-01 on `fix/audit-e2e-hardening-2026-12-01` (P0 quoted-identifier SQL guard, cross-org `0032` isolation, Postgres server-side row cap, S3 XML decoding, audit `orgId`, 400 validation): `packages/host/src/data-sources/sql-guard.ts` checks both `word` and `quoted` tokens (case-insensitive) before `(` against `FORBIDDEN_FUNCTIONS` and rejects Postgres `U&"..."`/`U&'...'` unicode-quoted forms in `tokenizeSql`; `0032_data_sources_org_scope.sql` + `packages/host/src/data-sources/{store,sync,query-tool}.ts` + `handlers/data-sources.ts` scope all reads/mutations/queries/audit events by `(tenantId, organizationId)` (with `preview-migration/engine.ts` backfilling `organization_id = desk.orgId` and `knowledge.ts` scoping `data_source` orphan sweeps by `(ds.organization_id = ? OR ds.organization_id IS NULL)` so cross-org/deleted connectors sweep while unassigned legacy upgrade connectors preserve their cards until assigned or deleted); `postgres.ts` wraps queries via `capPostgresQueryText` (`SELECT * FROM (...) AS _af_lim LIMIT maxRows+1`); `s3.ts` decodes XML entities in `<Key>` and `<NextContinuationToken>` (`decodeXmlEntities` / `parseS3ListObjectsXml`); `handlers/data-sources.ts` uses `safeParse` returning clean HTTP `400 invalid_request` paired with client validation in `apps/web/components/data-sources-page.tsx`. Earlier: 2026-11-29, `devin/1795703673-data-sources` after the SR-231 table-scan and LIMIT fixes, for the whole page (read from `packages/host/src/data-sources/` incl. `mysql.ts` and `sql-query.ts`, `handlers/data-sources.ts`, `security/tcp-pin.ts`, migrations `0027`/`0028`, proven by `data-sources.test.ts`, `mysql.test.ts`, `tcp-pin.test.ts`, `sql-guard.test.ts`, `s3.test.ts`, `migrate-0027.test.ts`, `migrate-0028.test.ts`, `safe-fetch.test.ts`; not driven in a browser).

## Overview

F1 lets an owner connect an external store — S3-compatible object storage (W1), PostgreSQL (W1),
MySQL (W1, `mysql2` shipped under Rizky's S5 approval, 2026-11-26) and Azure Blob (W3) — strictly read-only.
Two hard walls hold it:

1. **Destination allowlist.** `assertAllowedDestination` (`packages/core/src/security/safe-fetch.ts`)
   refuses any `host:port` with no row in `destination_allowlist` (migration `0028`), before DNS.
   Rows are written by the operator CLI `packages/host/scripts/destination-allowlist.ts` — never the
   desk API — and carry an HMAC over `tenant|host|port|allowPrivate` under `HKDF(wrapKey,
   "destination-allowlist-v1")`; a tampered row is ignored and logged (`security:` prefix).
2. **Resolve-and-pin.** `resolvePinnedDestination` (`packages/core/src/security/tcp-pin.ts`)
   resolves through `resolvePublicAddresses` (the same public-IP check `fetchPublicHttps` uses) and
   returns a `pinnedLookup` that answers only the pinned host with only the verified addresses —
   a DNS answer that flips private *after* the allowlist check is refused, and a lookup for any
   other name fails `ENOTFOUND`. `allowPrivate` on a row is the only way a private destination
   (a MinIO in the LAN, say) is allowed at all.

Credentials and config seal under `HKDF(wrapKey, "data-source-v1")` (`store.ts`); the API never
returns a secret — `secretLast4` is the most a response carries. Every add, test, sync, disable
and credential delete reports `data_source.add` / `.change` / `.access` with actor and outcome,
never content.

## The connectors

- **S3** (`data-sources/s3.ts`): hand-rolled SigV4 (`node:crypto` HMAC chain over the canonical
  request, no new dependency) through `fetchPublicHttps`, so every request is allowlist-checked,
  TLS-pinned and private-IP-refused. `list` walks `?list-type=2` with continuation tokens;
  `fetch` is `GET` with a byte cap (`AGENTFORGE_DATA_SYNC_MAX_BYTES`, default 25 MiB).
  Test-connection is `ListObjectsV2` with `max-keys=0`.
- **Postgres** (`data-sources/postgres.ts`): `pg` (already a portal dependency) connecting to
  `pinned.address` with `servername` set to the configured hostname for TLS. The guard is
  `assertReadOnlySelect` (`sql-guard.ts`): one statement, `SELECT`/`WITH` first, no comments,
  no `$`-bodies, and a FORBIDDEN set covering DDL/DML/`INTO`/`FOR`/session and side-effect
  functions (`set_config`, `nextval`, `pg_advisory_*`, …), and SQL-text/relation executors
  (`ts_rewrite`, `ts_stat`, XML exporters, tablefunc `crosstab*`/`connectby`). Statement keywords are refused as
  bare words, but the forbidden functions only when actually called (the word followed by `(`),
  so a column that shares a function's name — `SELECT http FROM request_logs` — still reads
  (2026-11-26, QA regression `sql-guard.test.ts`). Even past it, the runner wraps the
  query in `BEGIN READ ONLY` + `SET LOCAL statement_timeout` + a row cap, so a write-capable
  login still cannot write.
- **MySQL** (`data-sources/mysql.ts`): `mysql2` (new dependency, Rizky's S5 approval) with the
  same read-only envelope, run through the shared door in `sql-query.ts`. The `stream` option
  pins the socket to `pinned.address` while `config.host` still drives TLS `servername` and
  certificate identity (`verifyIdentity`), `START TRANSACTION READ ONLY` wraps the query, and
  mysql2's per-query `timeout` plus the row cap match Postgres. The guard's forbidden-function
  set carries the MySQL spellings too (`load_file`, `sleep`, `benchmark`, `get_lock`/`release_lock`,
  `sys_exec`/`sys_eval`, replication waits) — refused as calls only, so a column named `sleep`
  still reads.
- **Azure Blob**: `POST` returns `501 driver_missing` — Azure Blob is W3.

## The desk API

`packages/host/src/handlers/data-sources.ts` registers:

| Route | Gate | Purpose |
|---|---|---|
| `GET /api/v1/data-sources` | `read` | List (member sees metadata only) |
| `POST /api/v1/data-sources` | `administer` | Create + seal |
| `POST /api/v1/data-sources/:id/test` | `administer` | Live test through the allowlist |
| `POST /api/v1/data-sources/:id/sync` | `administer` | Pull objects into the KB |
| `POST /api/v1/data-sources/:id/disable` | `administer` | Soft-disable |
| `DELETE /api/v1/data-sources/:id/credentials` | `administer` | Wipe `secret_sealed`, disables |

The mutation routes sit in `ADMINISTER_ROUTES` (`role-policy.ts`), so member and auditor are
refused before the handler. A strict schema per kind splits config and secret fields, so a
`name` or a credential never lands in the config blob.

## Sync into the KB

`data-sources/sync.ts` reads the sealed config, lists objects, extracts text with the same
`extractText` reader the upload route uses (25 MB per file cap) — the narrower document-only
`extractFile` could not read the plain text / markdown / JSON a bucket mostly holds (found by QA
2026-11-26) — and indexes
through `indexKnowledgeSource` with `origin: { kind: "data_source", id: "<source id>/<object key>" }` —
which is what the Knowledge page's *Synced sources* section (`knowledge-synced-sources`) filters on.
The composite origin is why the orphan sweep's `data_source` arm matches on the id-plus-`/` prefix
(`knowledge.ts` `orphansOfKind`; SR-227: bare-id matching swept every synced card on the next
Knowledge read). Each run is
a row in `data_source_sync_runs` with file counts and an error code; `last_sync_*` on the source
carries the last outcome. There is no scheduler — W1 is manual sync only (the daily job is part
of the same requirement but lands with the scheduler work, not this page).

## The agent tool

`dataSourceQueryTool` (`query-tool.ts`) is a NEW registered tool (`register-tools.ts`), not a
`run_sql` extension: it opens a read-only path through the same pinned connection and guard, and
answers only tables on the source's sealed `table_allowlist` — an empty allowlist fails closed.
`sql-query.ts` reads every table through the shared `tokenizeSql` tokenizer (`sql-guard.ts`):
each query-level FROM/JOIN/STRAIGHT_JOIN list (comma lists included) must name allowlisted
tables as the server resolves them — quoted names decoded and case-kept, bare names folded on
Postgres only, digit-prefixed MySQL names (`2024_orders`) kept whole, allowlist entries
compared as exact catalog names (`OrderItems` matches `"OrderItems"`, not a bare `OrderItems`),
a qualifier only when it is the source's own database/`public` — and any table
shape the scan cannot read is refused (SR-231). `rowCount` is the rows in the response; on
`truncated` the total is not counted. MySQL's cap rewrites the statement's own LIMIT count
(`capMysqlQueryText`) and refuses a LIMIT it cannot cap.
It never returns credentials, and the refusal paths (`off-allowlist`, `sql_read_only`,
`invalid_destination`) are themselves audited.

## UI

Settings hub tab `data-sources` (`apps/web/components/settings-shell.tsx`,
`settings-tab-data-sources`) → `/data-sources` (`apps/web/src/App.tsx`) →
`data-sources-page.tsx`: the source list (status, last4, last sync), per-source
Test/Sync/Disable/Remove-credentials, and one add form that switches config fields on kind —
Azure Blob is the only disabled option (`pendingW3`). Locale keys under
`settings.dataSources.*` in `en`/`id`/`settings.json`; the KB badge uses
`knowledge.sources.syncedTitle`.

## Out of scope (this page does not cover)

- `mysql2` driver — pending Rizky (S5).
- Azure Blob connector — W3.
- The scheduled daily sync — lands with the scheduler work.
- `OPEN_DATA_SQL` on the desk's own SQLite — unrelated; that is the internal `sql-guard` for
  `run_sql`/`mcp` tools, not this one.
