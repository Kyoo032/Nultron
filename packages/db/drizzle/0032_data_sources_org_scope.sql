-- Scope F1 data sources by organization (and optional workspace) so multi-org partners
-- isolate external connectors across organizations.
--
-- SQLite has no `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`, so a bare `ALTER TABLE` fails if
-- a database journal is rewound and replayed (the same reason 0008 and 0013 keep `ALTER` in
-- `ensure-schema.ts`). This file guarantees the fresh-install table shape; `ensureDataSourceTables`
-- in `packages/db/src/ensure-schema.ts` idempotently adds `organization_id` / `workspace_id`,
-- creates `data_sources_tenant_org_idx`, and backfills single-org tenants on every boot
-- (leaving multi-org legacy rows NULL so they fail closed).
CREATE TABLE IF NOT EXISTS `data_sources` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`organization_id` text,
	`workspace_id` text,
	`kind` text NOT NULL,
	`name` text NOT NULL,
	`config_sealed` text NOT NULL,
	`secret_sealed` text NOT NULL,
	`secret_last4` text,
	`status` text NOT NULL,
	`table_allowlist_sealed` text,
	`last_sync_at` integer,
	`last_sync_result` text,
	`created_by` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT `data_sources_kind_check` CHECK(`kind` IN ('s3','azure_blob','postgres','mysql')),
	CONSTRAINT `data_sources_status_check` CHECK(`status` IN ('active','disabled'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `data_sources_tenant_idx` ON `data_sources` (`tenant_id`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `data_source_sync_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`organization_id` text,
	`data_source_id` text NOT NULL,
	`started_at` integer,
	`finished_at` integer,
	`files_ok` integer,
	`files_failed` integer,
	`error_code` text
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `data_source_sync_runs_source_idx` ON `data_source_sync_runs` (`data_source_id`,`started_at`);
