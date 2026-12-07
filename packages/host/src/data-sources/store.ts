/**
 * F1: sealed persistence for `data_sources` (migration 0027).
 *
 * Config and credentials seal under `HKDF(wrapKey, "data-source-v1")` — a purpose key of its own
 * (the `auth-session-refresh-v1` pattern), so a leak of another purpose's key opens nothing here.
 * A response never contains a secret: `secret_sealed` stays in the DB, `secret_last4` is the most
 * a reader sees, and `table_allowlist` seals too — which tables an operator opened is itself
 * information a member's read does not need.
 */
import { hkdfSync } from "node:crypto";
import { randomUUID } from "node:crypto";
import { sql } from "@agentforge/db";
import { getLocalVaultKey } from "@agentforge/db/vault-key";
import { ApiError, decryptJson, isEnvelope, sealPayload, type TenantContext } from "@agentforge/core";
import { z } from "zod";

const SEALING_INFO = "data-source-v1";
const DS_AAD_V2_KID = "ds-aad-v2";

export function dataSourceSealingKeyFor(wrapKey: Buffer): Buffer {
  return Buffer.from(hkdfSync("sha256", wrapKey, Buffer.alloc(0), SEALING_INFO, 32));
}

export function dataSourceSealingKey(): Buffer {
  return dataSourceSealingKeyFor(getLocalVaultKey());
}

export const SOURCE_KINDS = ["s3", "azure_blob", "postgres", "mysql"] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

const hostPort = { host: z.string().min(1).max(253), port: z.number().int().min(1).max(65535) };

/** The non-secret half, per kind. Everything else a POST sends is rejected (`.strict()`). */
export const sourceConfigInput = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("s3"),
      endpoint: z.string().url().max(2048),
      region: z.string().min(1).max(64),
      bucket: z.string().min(1).max(255),
      prefix: z.string().max(1024).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("postgres"),
      database: z.string().min(1).max(255),
      user: z.string().min(1).max(255),
      ...hostPort,
    })
    .strict(),
  z
    .object({
      kind: z.literal("mysql"),
      database: z.string().min(1).max(255),
      user: z.string().min(1).max(255),
      ...hostPort,
    })
    .strict(),
  z.object({ kind: z.literal("azure_blob") }).strict(),
]);
export type SourceConfigInput = z.infer<typeof sourceConfigInput>;

/** The secret half per kind; `secret_last4` is derived from it at write time. */
export const secretInput = z
  .object({
    kind: z.enum(SOURCE_KINDS),
    // s3 needs both parts of the key pair; the SQL kinds take a password. One field keeps the
    // stored shape flat — s3 sends `accessKeyId:secretAccessKey` joined by the caller's input.
    secret: z.string().min(1).max(4096).optional(),
    s3AccessKeyId: z.string().min(1).max(512).optional(),
    s3SecretAccessKey: z.string().min(1).max(2048).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.kind === "s3" && (!value.s3AccessKeyId || !value.s3SecretAccessKey)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "s3 requires s3AccessKeyId and s3SecretAccessKey" });
    }
    if ((value.kind === "postgres" || value.kind === "mysql") && !value.secret) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "a password is required" });
    }
  });
export type SourceSecretInput = z.infer<typeof secretInput>;

export function secretLast4(input: SourceSecretInput): string | null {
  const raw = input.kind === "s3" ? input.s3SecretAccessKey : input.secret;
  // A tail is only a hint when it shows strictly less than the whole secret — a secret of four
  // characters or fewer would otherwise be returned in full. "••••" says "stored, not shown".
  if (!raw) {
    return null;
  }
  return raw.length > 4 ? raw.slice(-4) : "••••";
}

/** Scope required for every data-source read and mutation (partner + organization isolation). */
export type DataSourceScope = Pick<TenantContext, "tenantId" | "organizationId">;

export type DataSourceRow = {
  id: string;
  tenant_id: string;
  organization_id: string | null;
  workspace_id: string | null;
  kind: SourceKind;
  name: string;
  config_sealed: string;
  secret_sealed: string;
  secret_last4: string | null;
  status: "active" | "disabled";
  table_allowlist_sealed: string | null;
  last_sync_at: number | null;
  last_sync_result: string | null;
  created_by: string | null;
  created_at: number;
  updated_at: number;
};

type Stored = Omit<DataSourceRow, "kind" | "status"> & { kind: string; status: string };

function decode(row: Stored): DataSourceRow {
  return { ...row, kind: row.kind as SourceKind, status: row.status as "active" | "disabled" };
}

function resolveSoleOrganizationId(tenantId: string): string | null {
  try {
    const rows = sql.prepare("SELECT id FROM organizations WHERE tenant_id = ? LIMIT 2").all(tenantId) as Array<{
      id: string;
    }>;
    return rows.length === 1 ? (rows[0]?.id ?? null) : null;
  } catch {
    return null;
  }
}

export function getDataSource(scope: DataSourceScope, id: string): DataSourceRow {
  const row = sql
    .prepare("SELECT * FROM data_sources WHERE id = ? AND tenant_id = ? AND organization_id = ?")
    .get(id, scope.tenantId, scope.organizationId) as Stored | undefined;
  if (!row) {
    throw new ApiError("not_found", "Data source not found", 404);
  }
  return decode(row);
}

export function listDataSources(scope: DataSourceScope): DataSourceRow[] {
  const rows = sql
    .prepare("SELECT * FROM data_sources WHERE tenant_id = ? AND organization_id = ? ORDER BY created_at")
    .all(scope.tenantId, scope.organizationId) as Stored[];
  return rows.map(decode);
}

export type SealedDataSourceColumn = "config_sealed" | "secret_sealed" | "table_allowlist_sealed";

function sealedColumnAadV1(id: string, tenantId: string, column: SealedDataSourceColumn): string {
  return `data-source:${id}:${tenantId}:${column}`;
}

function sealedColumnAadV2(
  id: string,
  tenantId: string,
  organizationId: string | null | undefined,
  column: SealedDataSourceColumn,
): string {
  return `data-source-v2:${id}:${tenantId}:${organizationId ?? ""}:${column}`;
}

function corruptSealedColumn(column: SealedDataSourceColumn): ApiError {
  return new ApiError("data_source_corrupt", `Stored data-source ${column} is not an authentic sealed envelope`, 500);
}

/**
 * Open one sealed column strictly: plaintext JSON is never accepted.
 * - Envelopes tagged `kid: "ds-aad-v2"` bind id + tenant + organization + column via GCM AAD and
 *   NEVER fall back to an unbound decrypt, so moving ciphertext across rows, organizations, or
 *   columns always fails.
 * - Legacy rows predating `ds-aad-v2` (including v1 tenant-bound or pre-AAD rows) still open with
 *   AES-GCM authentication for zero-downtime compatibility.
 */
function openSealedColumn<T>(
  stored: string,
  key: Buffer,
  context: { id: string; tenantId: string; organizationId: string | null | undefined },
  column: SealedDataSourceColumn,
): T {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    throw corruptSealedColumn(column);
  }
  if (!isEnvelope(parsed)) {
    throw corruptSealedColumn(column);
  }
  const aadV2 = sealedColumnAadV2(context.id, context.tenantId, context.organizationId, column);
  if (parsed.kid === DS_AAD_V2_KID) {
    try {
      return decryptJson<T>(parsed, key, { aad: aadV2 });
    } catch {
      throw corruptSealedColumn(column);
    }
  }
  try {
    return decryptJson<T>(parsed, key, { aad: aadV2 });
  } catch {
    try {
      return decryptJson<T>(parsed, key, { aad: sealedColumnAadV1(context.id, context.tenantId, column) });
    } catch {
      try {
        return decryptJson<T>(parsed, key);
      } catch {
        throw corruptSealedColumn(column);
      }
    }
  }
}

function sealColumn(
  value: unknown,
  key: Buffer,
  context: { id: string; tenantId: string; organizationId: string | null | undefined },
  column: SealedDataSourceColumn,
): string {
  return JSON.stringify(
    sealPayload(value, key, {
      aad: sealedColumnAadV2(context.id, context.tenantId, context.organizationId, column),
      kid: DS_AAD_V2_KID,
    }),
  );
}

/** Migration / rotation helper: seal one `data_sources` column under a caller-provided wrap key. */
export function sealDataSourceColumnWithWrapKey(
  value: unknown,
  wrapKey: Buffer,
  context: { id: string; tenantId: string; organizationId: string | null | undefined },
  column: SealedDataSourceColumn,
): string {
  return sealColumn(value, dataSourceSealingKeyFor(wrapKey), context, column);
}

/** Migration helper: try opening one sealed `data_sources` column under a caller-provided wrap key. */
export function tryOpenDataSourceColumnWithWrapKey(
  stored: string,
  wrapKey: Buffer,
  context: { id: string; tenantId: string; organizationId: string | null | undefined },
  column: SealedDataSourceColumn,
): { ok: true; value: unknown } | { ok: false } {
  try {
    const key = dataSourceSealingKeyFor(wrapKey);
    return { ok: true, value: openSealedColumn<unknown>(stored, key, context, column) };
  } catch {
    return { ok: false };
  }
}

/** Migration helper: re-seal `data_sources` columns from source context into destination context. */
export function resealDataSourceColumnWithWrapKey(
  stored: string,
  wrapKey: Buffer,
  from: { id: string; tenantId: string; organizationId: string | null | undefined },
  to: { id: string; tenantId: string; organizationId: string | null | undefined },
  column: SealedDataSourceColumn,
): string {
  const key = dataSourceSealingKeyFor(wrapKey);
  const opened = tryOpenDataSourceColumnWithWrapKey(stored, wrapKey, from, column);
  if (!opened.ok) {
    return stored;
  }
  return sealColumn(opened.value, key, to, column);
}

/** Sealed halves of a row; never log or return what `open*` gives back outside the connector. */
export function openSourceConfig<T>(row: DataSourceRow): T {
  return openSealedColumn<T>(
    row.config_sealed,
    dataSourceSealingKey(),
    { id: row.id, tenantId: row.tenant_id, organizationId: row.organization_id },
    "config_sealed",
  );
}
export function openSourceSecret<T>(row: DataSourceRow): T {
  return openSealedColumn<T>(
    row.secret_sealed,
    dataSourceSealingKey(),
    { id: row.id, tenantId: row.tenant_id, organizationId: row.organization_id },
    "secret_sealed",
  );
}
export function openTableAllowlist(row: DataSourceRow): string[] {
  if (!row.table_allowlist_sealed) {
    return [];
  }
  return openSealedColumn<string[]>(
    row.table_allowlist_sealed,
    dataSourceSealingKey(),
    { id: row.id, tenantId: row.tenant_id, organizationId: row.organization_id },
    "table_allowlist_sealed",
  );
}

export function insertDataSource(input: {
  tenantId: string;
  organizationId?: string | null;
  workspaceId?: string | null;
  kind: SourceKind;
  name: string;
  config: unknown;
  secret: unknown;
  secretLast4: string | null;
  tableAllowlist: string[] | null;
  createdBy: string | null;
}): DataSourceRow {
  const key = dataSourceSealingKey();
  const id = `ds-${randomUUID()}`;
  const now = Date.now();
  const organizationId =
    input.organizationId !== undefined ? input.organizationId : resolveSoleOrganizationId(input.tenantId);
  const workspaceId = input.workspaceId ?? null;
  sql
    .prepare(
      `INSERT INTO data_sources
     (id, tenant_id, organization_id, workspace_id, kind, name, config_sealed, secret_sealed, secret_last4, status,
      table_allowlist_sealed, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
    )
    .run(
      id,
      input.tenantId,
      organizationId,
      workspaceId,
      input.kind,
      input.name,
      sealColumn(input.config, key, { id, tenantId: input.tenantId, organizationId }, "config_sealed"),
      sealColumn(input.secret, key, { id, tenantId: input.tenantId, organizationId }, "secret_sealed"),
      input.secretLast4,
      input.tableAllowlist
        ? sealColumn(
            input.tableAllowlist,
            key,
            { id, tenantId: input.tenantId, organizationId },
            "table_allowlist_sealed",
          )
        : null,
      input.createdBy,
      now,
      now,
    );
  if (organizationId !== null) {
    return getDataSource({ tenantId: input.tenantId, organizationId }, id);
  }
  const row = sql.prepare("SELECT * FROM data_sources WHERE id = ? AND tenant_id = ?").get(id, input.tenantId) as
    | Stored
    | undefined;
  if (!row) {
    throw new ApiError("not_found", "Data source not found", 404);
  }
  return decode(row);
}

export function markSourceStatus(scope: DataSourceScope, id: string, status: "active" | "disabled"): void {
  sql
    .prepare(
      "UPDATE data_sources SET status = ?, updated_at = ? WHERE id = ? AND tenant_id = ? AND organization_id = ?",
    )
    .run(status, Date.now(), id, scope.tenantId, scope.organizationId);
}

export function recordSourceSync(scope: DataSourceScope, id: string, result: "ok" | "failed"): void {
  sql
    .prepare(
      "UPDATE data_sources SET last_sync_at = ?, last_sync_result = ?, updated_at = ? WHERE id = ? AND tenant_id = ? AND organization_id = ?",
    )
    .run(Date.now(), result, Date.now(), id, scope.tenantId, scope.organizationId);
}

export function insertSyncRun(input: {
  tenantId: string;
  organizationId?: string | null;
  dataSourceId: string;
  startedAt: number;
}): string {
  const id = `dsrun-${randomUUID()}`;
  sql
    .prepare(
      "INSERT INTO data_source_sync_runs (id, tenant_id, organization_id, data_source_id, started_at) VALUES (?, ?, ?, ?, ?)",
    )
    .run(id, input.tenantId, input.organizationId ?? null, input.dataSourceId, input.startedAt);
  return id;
}

export function finishSyncRun(id: string, filesOk: number, filesFailed: number, errorCode: string | null): void {
  sql
    .prepare(
      "UPDATE data_source_sync_runs SET finished_at = ?, files_ok = ?, files_failed = ?, error_code = ? WHERE id = ?",
    )
    .run(Date.now(), filesOk, filesFailed, errorCode, id);
}

export function deleteSourceCredentials(scope: DataSourceScope, id: string): void {
  const row = getDataSource(scope, id);
  const key = dataSourceSealingKey();
  sql
    .prepare(
      "UPDATE data_sources SET secret_sealed = ?, secret_last4 = NULL, status = 'disabled', updated_at = ? WHERE id = ? AND tenant_id = ? AND organization_id = ?",
    )
    .run(
      sealColumn(
        { removed: true },
        key,
        { id: row.id, tenantId: row.tenant_id, organizationId: row.organization_id },
        "secret_sealed",
      ),
      Date.now(),
      row.id,
      scope.tenantId,
      scope.organizationId,
    );
}

/** What the API returns — the fields a member may see. `secret_sealed` never leaves. */
export function publicSource(row: DataSourceRow) {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    status: row.status,
    hasCredentials: row.secret_last4 !== null,
    secretLast4: row.secret_last4,
    lastSyncAt: row.last_sync_at,
    lastSyncResult: row.last_sync_result,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
