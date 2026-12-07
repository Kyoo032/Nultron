import { createHash, createHmac, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import DatabaseConstructor from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import {
  decryptJson,
  encryptJson,
  isEnvelope,
  keyFingerprintOrNull,
  saltedKeyFingerprintOrNull,
  sealPayload,
} from "@agentforge/core";
import {
  ensurePortalOwner,
  ensureSchema,
  organizationMembers,
  organizations,
  tenants,
  user,
  workspaceMembers,
  workspaces,
} from "@agentforge/db";
import { appendAuditEvent } from "../audit/store";
import { verifyAuditChain } from "../audit/verify";
import {
  resealDataSourceColumnWithWrapKey,
  tryOpenDataSourceColumnWithWrapKey,
  type SealedDataSourceColumn,
} from "../data-sources/store";
import { assignedEndpointSlotTag } from "../gateway-endpoint-scope";
import { companyStateKey, TENANT_STATE_FILENAMES } from "../tenant-state-store";
import type { MigrationManifest, GateResult, ExtractedEndpointKey, NormalisedDesk } from "./types";
import { normaliseManifest, deterministicUuid, portalPlaceholderEmail, slugForId } from "./types";
import {
  AUDIT_TABLE,
  CONTENT_TABLES,
  COPY_PREFIXES,
  EDIT_JSON_COLUMNS,
  FTS_SHADOW_TABLES,
  FTS_TABLES,
  HOSTED_ONLY_TABLES,
  IGNORED_FILES,
  PATH_COLUMNS,
  PRIVATE_UPLOAD_PATH_COLUMNS,
  SHARED_CACHE_TABLES,
  SQLITE_FILES,
  SYSTEM_SKIP_TABLES,
  USER_ID_COLUMNS,
  hasLegacyHostNotePath,
  rewriteMessageContentValue,
  rewriteMessageTextHostNotes,
  rewritePrivateUploadPath,
  rewriteStoragePaths,
} from "./rules";

const Database = DatabaseConstructor;

const portalOwnerSchema = { tenants, user, organizations, organizationMembers, workspaces, workspaceMembers };

export interface MigrationOptions {
  readonly destDataDir: string;
  readonly wrapKey: Buffer;
  readonly wave?: string;
  /** Invoked before a desk's assigned endpoint key export is checkpointed as complete. */
  readonly onEndpointKeys?: (keys: readonly ExtractedEndpointKey[]) => void | Promise<void>;
  readonly failAfterSqlForTest?: boolean;
  readonly failDuringPublishForTest?: boolean;
  /** Simulates an abrupt process stop immediately after DB commit (before file publication). */
  readonly stopAfterDbCommitForTest?: boolean;
}

type Row = Record<string, unknown>;
type SourceDb = InstanceType<typeof DatabaseConstructor>;

const HISTORICAL_WORKSPACE_ATTRIBUTION_TABLES = new Set(["tenant_usage", "data_sources"]);

type WorkspaceIdScope = {
  readonly ownWorkspaceIds: ReadonlySet<string>;
  readonly foreignWorkspaceIds: ReadonlySet<string>;
};

function sha256File(file: string): string {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function walkFiles(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(path.relative(root, full).split(path.sep).join("/"));
    }
  };
  walk(root);
  return out;
}

function tableNames(db: SourceDb): string[] {
  return (
    db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as Array<{ name: string }>
  ).map((r) => r.name);
}

function countRows(db: SourceDb, table: string): number {
  return Number((db.prepare(`SELECT count(*) AS n FROM "${table.replaceAll('"', '""')}"`).get() as { n: number }).n);
}

function rows(db: SourceDb, table: string): Row[] {
  return db.prepare(`SELECT * FROM "${table.replaceAll('"', '""')}"`).all() as Row[];
}

function columns(db: SourceDb, table: string): string[] {
  return (db.prepare(`PRAGMA table_info("${table.replaceAll('"', '""')}")`).all() as Array<{ name: string }>).map(
    (c) => c.name,
  );
}

function insertObject(dest: SourceDb, table: string, values: Row, ignore = false): void {
  const allowed = new Set(columns(dest, table));
  const entries = Object.entries(values).filter(([key]) => allowed.has(key));
  dest
    .prepare(
      `INSERT ${ignore ? "OR IGNORE " : ""}INTO "${table}" (${entries.map(([key]) => `"${key}"`).join(",")}) VALUES (${entries.map(() => "?").join(",")})`,
    )
    .run(...entries.map(([, value]) => value));
}

function insertRows(dest: SourceDb, table: string, values: readonly Row[], ignore = false): void {
  if (values.length === 0) return;
  const cols = columns(dest, table);
  const sql = `INSERT ${ignore ? "OR IGNORE " : ""}INTO "${table}" (${cols.map((c) => `"${c}"`).join(",")}) VALUES (${cols.map(() => "?").join(",")})`;
  const stmt = dest.prepare(sql);
  for (const row of values) {
    try {
      stmt.run(...cols.map((c) => row[c]));
    } catch (error) {
      throw new Error(`${table}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

function gate(gate: string, name: string, ok: boolean, summary: string, details: string[] = []): GateResult {
  return { gate, name, ok, summary, ...(details.length ? { details } : {}) };
}

function openSource(desk: NormalisedDesk): SourceDb {
  return new Database(path.join(desk.dataDir, "agentforge.sqlite"), { readonly: true, fileMustExist: true });
}

function orgRow(db: SourceDb): Row {
  const orgs = rows(db, "organizations");
  if (orgs.length === 0) throw new Error("source desk has no organizations row");
  if (orgs.length > 1) {
    throw new Error(
      `source desk contains ${orgs.length} organizations rows; preview migration requires a single-org snapshot`,
    );
  }
  return orgs[0] as Row;
}

function workspaceRows(db: SourceDb): Row[] {
  return rows(db, "workspaces");
}

function classifyFiles(desk: NormalisedDesk): {
  known: string[];
  unknown: string[];
  copies: Array<{ rel: string; dest: string }>;
} {
  const known: string[] = [];
  const unknown: string[] = [];
  const copies: Array<{ rel: string; dest: string }> = [];
  for (const rel of walkFiles(desk.dataDir)) {
    if (
      SQLITE_FILES.has(rel) ||
      IGNORED_FILES.has(rel) ||
      rel === TENANT_STATE_FILENAMES.settings ||
      rel === TENANT_STATE_FILENAMES.gateway_gate ||
      rel === "media/studio-meta.json" ||
      rel === "edit/metrics.jsonl" ||
      rel.startsWith("logs/")
    ) {
      known.push(rel);
      continue;
    }
    let matched = false;
    for (const [sourcePrefix, destPrefix] of COPY_PREFIXES) {
      if (!rel.startsWith(sourcePrefix) || rel === "edit/metrics.jsonl") continue;
      if (rel.startsWith("media/")) {
        const rest = rel.slice("media/".length);
        if (!(rest.startsWith("desk-files/") || rest.startsWith("edit/") || /^[^/]+\//.test(rest))) break;
        copies.push({ rel, dest: `media/tenants/TENANT/${rest}` });
      } else if (rel.startsWith("edit/") || rel.startsWith("knowledge/")) {
        copies.push({ rel, dest: `tenants/TENANT/${rel}` });
      } else {
        copies.push({ rel, dest: `${destPrefix}TENANT/${rel.slice(sourcePrefix.length)}` });
      }
      matched = true;
      break;
    }
    if (matched) known.push(rel);
    else unknown.push(rel);
  }
  return { known, unknown, copies };
}

function filePlan(desk: NormalisedDesk, tenantId: string): Array<{ rel: string; destRel: string; digest: string }> {
  return classifyFiles(desk).copies.map((copy) => ({
    rel: copy.rel,
    destRel: copy.dest.replace("TENANT", tenantId),
    digest: sha256File(path.join(desk.dataDir, copy.rel)),
  }));
}

type SettingsPayload = {
  version?: number;
  locale?: unknown;
  users?: Record<string, Row>;
  workspaces?: Record<string, Row>;
};

function decryptSettings(desk: NormalisedDesk, wrapKey: Buffer): SettingsPayload | null {
  const file = path.join(desk.dataDir, TENANT_STATE_FILENAMES.settings);
  if (!fs.existsSync(file)) return null;
  const envelope = JSON.parse(fs.readFileSync(file, "utf8"));
  return decryptJson<SettingsPayload>(envelope, wrapKey);
}

function stripGatewayKeys(slice: Row): Row {
  const clean = { ...slice };
  delete clean.openaiApiKey;
  delete clean.previousOpenaiApiKey;
  delete clean.previousOpenaiKeyReplacedAt;
  delete clean.openaiBaseUrl;
  return clean;
}

function extractDeskEndpointKey(desk: NormalisedDesk, wrapKey: Buffer): ExtractedEndpointKey | null {
  if (!desk.gatewayEndpoint) return null;
  const source = decryptSettings(desk, wrapKey);
  if (!source) return null;
  let key = "";
  for (const slice of Object.values((source.workspaces ?? {}) as Record<string, Row>)) {
    const candidate = typeof slice.openaiApiKey === "string" ? slice.openaiApiKey.trim() : "";
    if (candidate) key = candidate;
  }
  if (!key) return null;
  const fingerprint = keyFingerprintOrNull(key);
  if (!fingerprint) throw new Error("assigned endpoint key fingerprint could not be derived");
  return {
    username: desk.username,
    email: portalPlaceholderEmail(desk.userId),
    userId: desk.userId,
    orgId: desk.orgId,
    gatewayEndpoint: desk.gatewayEndpoint,
    rawKey: key,
    keyFingerprint: fingerprint,
  };
}

function deskSettings(
  desk: NormalisedDesk,
  wrapKey: Buffer,
  extracted: ExtractedEndpointKey[],
  homeWorkspaceId?: string,
): { workspaces: Record<string, Row>; users: Record<string, Row>; locale?: unknown; rawOpenaiKey?: string } {
  const source = decryptSettings(desk, wrapKey);
  if (!source) return { workspaces: {}, users: {} };
  const workspaces: Record<string, Row> = {};
  const users: Record<string, Row> = {};
  let key = "";
  for (const slice of Object.values((source.workspaces ?? {}) as Record<string, Row>)) {
    const candidate = typeof slice.openaiApiKey === "string" ? slice.openaiApiKey.trim() : "";
    if (candidate) key = candidate;
  }
  for (const [workspaceId, original] of Object.entries((source.workspaces ?? {}) as Record<string, Row>)) {
    const effectiveWorkspaceId =
      (workspaceId === "__legacy__" || workspaceId === "__default__") && homeWorkspaceId
        ? homeWorkspaceId
        : workspaceId;
    workspaces[effectiveWorkspaceId] = desk.gatewayEndpoint ? stripGatewayKeys(original) : { ...original };
  }
  const sourceUsers = (source.users ?? {}) as Record<string, Row>;
  users[desk.userId] = { ...(sourceUsers["local-owner"] ?? {}) };
  if (source.locale !== undefined && users[desk.userId].locale === undefined) users[desk.userId].locale = source.locale;
  if (desk.gatewayEndpoint && key) {
    const fingerprint = keyFingerprintOrNull(key);
    if (!fingerprint) throw new Error("assigned endpoint key fingerprint could not be derived");
    extracted.push({
      username: desk.username,
      email: portalPlaceholderEmail(desk.userId),
      userId: desk.userId,
      orgId: desk.orgId,
      gatewayEndpoint: desk.gatewayEndpoint,
      rawKey: key,
      keyFingerprint: fingerprint,
    });
  }
  return {
    workspaces,
    users,
    ...(source.locale !== undefined ? { locale: source.locale } : {}),
    ...(key ? { rawOpenaiKey: key } : {}),
  };
}

function resaltGateState(rawJson: string, rawKey: string | undefined, wrapKey: Buffer, orgId: string): string {
  if (!rawKey) return rawJson;
  let parsed: Record<string, unknown>;
  try {
    const value = JSON.parse(rawJson) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return rawJson;
    parsed = value as Record<string, unknown>;
  } catch {
    return rawJson;
  }
  const localFpKey = createHmac("sha256", wrapKey).update("key-fingerprint-v1:local-tenant", "utf8").digest();
  const localFp = saltedKeyFingerprintOrNull(rawKey, localFpKey);
  if (!localFp || parsed.fingerprint !== localFp) return rawJson;
  const orgFpKey = createHmac("sha256", wrapKey).update(`key-fingerprint-v1:${orgId}`, "utf8").digest();
  const orgFp = saltedKeyFingerprintOrNull(rawKey, orgFpKey);
  if (!orgFp) return rawJson;
  return `${JSON.stringify({ ...parsed, fingerprint: orgFp }, null, 2)}\n`;
}

function endpointGateKey(desk: NormalisedDesk, extracted?: ExtractedEndpointKey): string {
  if (!desk.gatewayEndpoint) return companyStateKey("gateway_gate", desk.orgId);
  const fpTag = extracted ? `:${extracted.keyFingerprint.replace("sha256:", "")}` : "";
  return companyStateKey("gateway_gate", `${desk.orgId}:ep:${assignedEndpointSlotTag(desk.gatewayEndpoint)}${fpTag}`);
}

function rewriteMessageContentColumn(raw: unknown, userId: string, wrapKey: Buffer): unknown {
  if (typeof raw !== "string" || !raw.trim()) return raw;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const rewritten = rewriteMessageTextHostNotes(raw, userId);
    return rewritten.changed ? rewritten.text : raw;
  }
  if (isEnvelope(parsed)) {
    const plain = decryptJson<unknown>(parsed, wrapKey);
    const rewritten = rewriteMessageContentValue(plain, userId);
    if (!rewritten.changed) return raw;
    return JSON.stringify(
      sealPayload(rewritten.value, wrapKey, parsed.kid !== undefined ? { kid: parsed.kid } : undefined),
    );
  }
  const rewritten = rewriteMessageContentValue(parsed, userId);
  return rewritten.changed ? JSON.stringify(rewritten.value) : raw;
}

function validatePrivateUploadPaths(src: SourceDb, desk: NormalisedDesk, wrapKey: Buffer): string[] {
  const details: string[] = [];
  const present = new Set(tableNames(src));
  if (present.has("desk_files")) {
    const seenByWorkspace = new Map<string, Map<string, string>>();
    for (const row of rows(src, "desk_files")) {
      const val = row.path;
      if (typeof val !== "string" || !val) continue;
      let rewritten: string;
      try {
        rewritten = rewritePrivateUploadPath(val, desk.userId);
      } catch (error) {
        details.push(
          `${desk.username}: desk_files.${String(row.id ?? "row")}: ${error instanceof Error ? error.message : String(error)}`,
        );
        continue;
      }
      const wsId = String(row.workspace_id ?? "");
      let seen = seenByWorkspace.get(wsId);
      if (!seen) {
        seen = new Map<string, string>();
        seenByWorkspace.set(wsId, seen);
      }
      const existing = seen.get(rewritten);
      if (existing !== undefined && existing !== val) {
        details.push(`${desk.username}: desk_files path collision after rewrite (${rewritten})`);
      } else {
        seen.set(rewritten, val);
      }
    }
  }
  if (present.has("file_proposals")) {
    for (const row of rows(src, "file_proposals")) {
      const val = row.path;
      if (typeof val !== "string" || !val) continue;
      try {
        rewritePrivateUploadPath(val, desk.userId);
      } catch (error) {
        details.push(
          `${desk.username}: file_proposals.${String(row.id ?? "row")}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
  if (present.has("messages")) {
    for (const row of rows(src, "messages")) {
      if (row.content === undefined || row.content === null) continue;
      try {
        rewriteMessageContentColumn(row.content, desk.userId, wrapKey);
      } catch (error) {
        details.push(
          `${desk.username}: messages.${String(row.id ?? "row")}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
  return details;
}

function rewriteRow(
  table: string,
  input: Row,
  tenantId: string,
  desk: NormalisedDesk,
  wrapKey: Buffer,
  workspaceIdScope: WorkspaceIdScope,
): Row {
  const row = { ...input };
  if ("tenant_id" in row && typeof row.tenant_id === "string" && row.tenant_id !== "") {
    if (row.tenant_id === "local-tenant") {
      row.tenant_id = tenantId;
    } else if (row.tenant_id !== tenantId) {
      throw new Error(
        `${desk.username}: ${table} row references foreign tenant_id "${row.tenant_id}" (expected "local-tenant" or "${tenantId}")`,
      );
    }
  }
  if (
    (table === "data_sources" || table === "data_source_sync_runs") &&
    (row.organization_id === undefined || row.organization_id === null || row.organization_id === "")
  ) {
    row.organization_id = desk.orgId;
  }
  if ("organization_id" in row && typeof row.organization_id === "string" && row.organization_id !== "") {
    if (row.organization_id !== desk.orgId) {
      throw new Error(
        `${desk.username}: ${table} row references foreign organization_id "${row.organization_id}" (expected "${desk.orgId}")`,
      );
    }
  }
  const workspaceId = row.workspace_id;
  if ("workspace_id" in row && typeof workspaceId === "string" && workspaceId !== "") {
    if (!workspaceIdScope.ownWorkspaceIds.has(workspaceId)) {
      if (workspaceIdScope.foreignWorkspaceIds.has(workspaceId) || !HISTORICAL_WORKSPACE_ATTRIBUTION_TABLES.has(table)) {
        throw new Error(
          `${desk.username}: ${table} row references foreign workspace_id "${workspaceId}" outside source desk workspaces`,
        );
      }
      row.workspace_id = null;
    }
  }
  if (table === "data_sources" && typeof row.id === "string" && typeof row.tenant_id === "string") {
    const fromCtx = {
      id: row.id,
      tenantId: typeof input.tenant_id === "string" ? input.tenant_id : row.tenant_id,
      organizationId: typeof input.organization_id === "string" ? input.organization_id : null,
    };
    const toCtx = {
      id: row.id,
      tenantId: row.tenant_id,
      organizationId: typeof row.organization_id === "string" ? row.organization_id : null,
    };
    for (const col of ["config_sealed", "secret_sealed", "table_allowlist_sealed"] as const) {
      const val = row[col];
      if (typeof val === "string" && val.trim()) {
        row[col] = resealDataSourceColumnWithWrapKey(val, wrapKey, fromCtx, toCtx, col);
      }
    }
  }
  for (const col of USER_ID_COLUMNS[table as keyof typeof USER_ID_COLUMNS] ?? [])
    if (row[col] === "local-owner") row[col] = desk.userId;
  const prefix = `tenants/${tenantId}/`;
  for (const col of PATH_COLUMNS[table as keyof typeof PATH_COLUMNS] ?? []) {
    const val = row[col];
    if (typeof val === "string" && val && !val.startsWith("tenants/") && !path.isAbsolute(val))
      row[col] = `${prefix}${val}`;
    else if (typeof val === "string" && val) throw new Error(`unsafe stored path in ${table}.${col}`);
  }
  for (const col of PRIVATE_UPLOAD_PATH_COLUMNS[table as keyof typeof PRIVATE_UPLOAD_PATH_COLUMNS] ?? []) {
    const val = row[col];
    if (typeof val === "string" && val) row[col] = rewritePrivateUploadPath(val, desk.userId);
  }
  if (table === "messages" && row.content !== undefined && row.content !== null) {
    row.content = rewriteMessageContentColumn(row.content, desk.userId, wrapKey);
  }
  for (const col of EDIT_JSON_COLUMNS[table as keyof typeof EDIT_JSON_COLUMNS] ?? []) {
    const val = row[col];
    if (typeof val === "string" && val.trim()) row[col] = JSON.stringify(rewriteStoragePaths(JSON.parse(val), prefix));
  }
  return row;
}

function copyContent(
  src: SourceDb,
  dest: SourceDb,
  tenantId: string,
  desk: NormalisedDesk,
  wrapKey: Buffer,
  workspaceIdsByDesk: ReadonlyMap<string, ReadonlySet<string>>,
): void {
  const pathIssues = validatePrivateUploadPaths(src, desk, wrapKey);
  if (pathIssues.length > 0) {
    throw new Error(pathIssues[0]);
  }
  const srcTables = new Set(tableNames(src));
  const destTables = new Set(tableNames(dest));
  const ownWorkspaceIds = new Set(workspaceRows(src).map((ws) => String(ws.id)));
  const foreignWorkspaceIds = foreignWorkspaceIdsForDesk(desk, workspaceIdsByDesk, dest, destTables);
  const workspaceIdScope = { ownWorkspaceIds, foreignWorkspaceIds };
  for (const table of CONTENT_TABLES) {
    if (!srcTables.has(table) || !destTables.has(table)) continue;
    if (table === "destination_allowlist" && countRows(src, table) > 0)
      throw new Error("destination_allowlist rows require explicit re-MACing");
    const mapped = rows(src, table).map((row) => rewriteRow(table, row, tenantId, desk, wrapKey, workspaceIdScope));
    if (table === "tools") {
      insertRows(
        dest,
        table,
        mapped.filter((row) => row.organization_id === null || row.organization_id === undefined),
        true,
      );
      insertRows(
        dest,
        table,
        mapped.filter((row) => row.organization_id !== null && row.organization_id !== undefined),
      );
    } else {
      insertRows(dest, table, mapped);
    }
  }
  for (const table of FTS_TABLES) {
    if (srcTables.has(table) && destTables.has(table)) insertRows(dest, table, rows(src, table));
  }
  for (const table of SHARED_CACHE_TABLES) {
    if (srcTables.has(table) && destTables.has(table)) insertRows(dest, table, rows(src, table), true);
  }
}

function appendAudit(src: SourceDb, dest: SourceDb, tenantId: string, desk: NormalisedDesk): string | null {
  if (!tableNames(src).includes(AUDIT_TABLE)) return null;
  const events = rows(src, AUDIT_TABLE).sort((a, b) => Number(a.seq) - Number(b.seq));
  const head = events.length ? String(events.at(-1)?.row_hash) : null;
  for (const row of events) {
    appendAuditEvent(dest, {
      tenantId,
      orgId: desk.orgId,
      at: Number(row.at),
      actorKind: row.actor_kind as never,
      actorId: row.actor_id === "local-owner" ? desk.userId : (row.actor_id as string | null),
      agentId: row.agent_id as string | null,
      event: String(row.event) as never,
      targetKind: row.target_kind as string | null,
      targetId: row.target_id as string | null,
      outcome: row.outcome as never,
      durationMs: row.duration_ms as number | null,
      itemCount: row.item_count as number | null,
      refHash: row.ref_hash as string | null,
      channel: row.channel as string | null,
      rule: row.rule as string | null,
    });
  }
  return head;
}

function insertIdentity(dest: SourceDb, tenantId: string, desk: NormalisedDesk, src: SourceDb): boolean {
  const orgExists = dest.prepare("SELECT id FROM organizations WHERE id=? AND tenant_id=?").get(desk.orgId, tenantId);
  const memberExists = dest
    .prepare("SELECT id FROM organization_members WHERE organization_id=? AND user_id=?")
    .get(desk.orgId, desk.userId);
  if (orgExists && memberExists) return false;
  const srcOrg = orgRow(src);
  const now = Date.now();
  insertObject(
    dest,
    "tenants",
    {
      id: tenantId,
      slug: slugForId("tenant", tenantId),
      name: tenantId,
      status: "active",
      created_at: now,
      updated_at: now,
    },
    true,
  );
  insertObject(dest, "organizations", {
    id: desk.orgId,
    tenant_id: tenantId,
    name: srcOrg.name ?? desk.username,
    slug: slugForId("personal", desk.orgId),
    industry_pack: srcOrg.industry_pack ?? "generic",
    created_at: now,
    updated_at: now,
  });
  insertObject(
    dest,
    "user",
    {
      id: desk.userId,
      name: desk.userId,
      email: portalPlaceholderEmail(desk.userId),
      email_verified: 0,
      created_at: now,
      updated_at: now,
    },
    true,
  );
  insertObject(
    dest,
    "organization_members",
    {
      id: deterministicUuid("preview-migration-member", `${desk.orgId}:${desk.userId}`),
      organization_id: desk.orgId,
      user_id: desk.userId,
      role: desk.role,
      created_at: now,
    },
    true,
  );
  for (const ws of workspaceRows(src)) {
    if (typeof ws.organization_id === "string" && ws.organization_id !== "" && ws.organization_id !== desk.orgId) {
      throw new Error(
        `${desk.username}: workspace ${String(ws.id)} belongs to foreign organization "${ws.organization_id}" (expected "${desk.orgId}")`,
      );
    }
    const existingWorkspace = dest.prepare("SELECT organization_id FROM workspaces WHERE id = ?").get(ws.id) as
      | { organization_id: string }
      | undefined;
    if (existingWorkspace) {
      throw new Error(
        `${desk.username}: workspace ${String(ws.id)} already exists on destination under organization "${existingWorkspace.organization_id}"`,
      );
    }
    insertObject(
      dest,
      "workspaces",
      {
        id: ws.id,
        organization_id: desk.orgId,
        name: ws.name,
        slug: ws.slug,
        product_modes: ws.product_modes,
        template_pack: ws.template_pack,
        created_at: ws.created_at ?? now,
        updated_at: ws.updated_at ?? now,
      },
      false,
    );
    insertObject(
      dest,
      "workspace_members",
      {
        id: deterministicUuid("preview-migration-wsmember", `${ws.id}:${desk.userId}`),
        workspace_id: ws.id,
        organization_id: desk.orgId,
        user_id: desk.userId,
        role: desk.role,
        created_at: now,
      },
      true,
    );
  }
  return true;
}

export async function snapshotSqlite(
  sourceDbPath: string,
  destDbPath: string,
): Promise<{ ok: boolean; integrity: string }> {
  const src = new Database(sourceDbPath, { readonly: true, fileMustExist: true });
  try {
    await src.backup(destDbPath);
  } finally {
    src.close();
  }
  const copy = new Database(destDbPath);
  let integrity = "ok";
  try {
    copy.pragma("wal_checkpoint(TRUNCATE)");
    copy.pragma("journal_mode = DELETE");
    integrity = String(
      (copy.prepare("PRAGMA integrity_check").get() as { integrity_check?: string }).integrity_check ?? "ok",
    );
  } finally {
    copy.close();
  }
  for (const suffix of ["-wal", "-shm"]) {
    try {
      fs.unlinkSync(`${destDbPath}${suffix}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return { ok: integrity === "ok", integrity };
}

const CRYPTO_TABLES = [
  "messages",
  "tool_invocations",
  "agent_versions",
  "artifacts",
  "threads",
  "knowledge_sources",
  "knowledge_graph_nodes",
  "customer_conversations",
  "customer_messages",
] as const;

function tryOpenEnvelopeText(value: unknown, wrapKey: Buffer): "none" | "ok" | "bad" {
  if (typeof value !== "string" || !value.trim().startsWith("{")) return "none";
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!isEnvelope(parsed)) return "none";
    decryptJson(parsed, wrapKey);
    return "ok";
  } catch {
    return "bad";
  }
}

function verifySealedDbValues(db: SourceDb, wrapKey: Buffer, label: string): string[] {
  const failures: string[] = [];
  const present = new Set(tableNames(db));
  for (const table of CRYPTO_TABLES) {
    if (!present.has(table)) continue;
    for (const row of rows(db, table)) {
      for (const [column, value] of Object.entries(row)) {
        if (tryOpenEnvelopeText(value, wrapKey) === "bad") failures.push(`${label}.${table}.${column}`);
      }
    }
  }
  return failures;
}

function verifyDeskFileObjects(db: SourceDb, wrapKey: Buffer, mediaRoot: string, label: string): string[] {
  const failures: string[] = [];
  if (!tableNames(db).includes("desk_file_versions")) return failures;
  for (const row of rows(db, "desk_file_versions")) {
    const key = row.object_key;
    if (typeof key !== "string") continue;
    const file = path.join(mediaRoot, key);
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
      if (isEnvelope(parsed)) decryptJson(parsed, wrapKey);
    } catch {
      failures.push(`${label}.desk_file_versions.${String(row.file_id)}`);
    }
  }
  return failures;
}

function schemaCompatibilityDetails(src: SourceDb, reference: SourceDb, label: string): string[] {
  const details: string[] = [];
  const referenceTables = new Set(tableNames(reference));
  for (const table of tableNames(src)) {
    if (table.startsWith("sqlite_")) continue;
    if (!referenceTables.has(table)) {
      details.push(`${label}.${table}: table missing from destination schema`);
      continue;
    }
    const referenceColumns = new Set(columns(reference, table));
    for (const column of columns(src, table)) {
      if (!referenceColumns.has(column))
        details.push(`${label}.${table}.${column}: column missing from destination schema`);
    }
  }
  return details;
}

type EffectiveDesk = NormalisedDesk & { readonly workspaceIds: readonly string[] };

function resolveSourceDesk(desk: NormalisedDesk): EffectiveDesk {
  const src = openSource(desk);
  try {
    return {
      ...desk,
      orgId: String(orgRow(src).id),
      workspaceIds: workspaceRows(src).map((row) => String(row.id)),
    };
  } finally {
    src.close();
  }
}

function collectDeclaredWorkspaceIds(desk: NormalisedDesk): string[] {
  if (desk.knownWorkspaceIds === undefined) return [];
  if (!Array.isArray(desk.knownWorkspaceIds)) {
    throw new Error(`${desk.username}: knownWorkspaceIds must be an array of non-empty strings`);
  }
  const ids: string[] = [];
  for (const id of desk.knownWorkspaceIds) {
    if (typeof id !== "string" || id.trim().length === 0) {
      throw new Error(`${desk.username}: knownWorkspaceIds entries must be non-empty strings`);
    }
    ids.push(id.trim());
  }
  return ids;
}

function resolveWaveScope(
  allDesks: readonly NormalisedDesk[],
  wave: string,
): { desks: EffectiveDesk[]; workspaceIdsByDesk: Map<string, Set<string>> } {
  const workspaceIdsByDesk = new Map<string, Set<string>>();
  for (const desk of allDesks) {
    workspaceIdsByDesk.set(desk.username, new Set(collectDeclaredWorkspaceIds(desk)));
  }
  const selectedDesks = allDesks.filter((desk) => wave === "all" || desk.wave === wave);
  const desks = selectedDesks.map(resolveSourceDesk);
  for (const desk of desks) {
    const known = workspaceIdsByDesk.get(desk.username);
    for (const id of desk.workspaceIds) known?.add(id);
  }
  if (wave !== "all") {
    for (const other of allDesks) {
      if (other.wave === wave) continue;
      const dbPath = path.join(other.dataDir, "agentforge.sqlite");
      if (!fs.existsSync(dbPath)) continue;
      const src = openSource(other);
      try {
        const known = workspaceIdsByDesk.get(other.username);
        for (const ws of workspaceRows(src)) {
          known?.add(String(ws.id));
        }
      } finally {
        src.close();
      }
    }
  }
  return { desks, workspaceIdsByDesk };
}

function foreignWorkspaceIdsForDesk(
  desk: NormalisedDesk,
  workspaceIdsByDesk: ReadonlyMap<string, ReadonlySet<string>>,
  dest: SourceDb,
  destTables: ReadonlySet<string>,
): Set<string> {
  const foreign = new Set<string>();
  for (const [username, ids] of workspaceIdsByDesk) {
    if (username === desk.username) continue;
    for (const id of ids) foreign.add(id);
  }
  if (destTables.has("workspaces")) {
    for (const ws of rows(dest, "workspaces")) {
      if (ws.organization_id !== desk.orgId) {
        foreign.add(String(ws.id));
      }
    }
  }
  return foreign;
}

function scanDesk(desk: NormalisedDesk, wrapKey?: Buffer) {
  const db = openSource(desk);
  try {
    const tables = Object.fromEntries(tableNames(db).map((table) => [table, countRows(db, table)]));
    const files = classifyFiles(desk);
    let hasGatewayKey = false;
    if (wrapKey) {
      const settings = decryptSettings(desk, wrapKey);
      hasGatewayKey = Object.values((settings?.workspaces ?? {}) as Record<string, Row>).some(
        (slice) => typeof slice.openaiApiKey === "string" && slice.openaiApiKey.trim().length > 0,
      );
    }
    return {
      db,
      tables,
      files,
      orgId: String(orgRow(db).id),
      workspaceIds: workspaceRows(db).map((r) => String(r.id)),
      hasGatewayKey,
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

export async function inventoryDesks(manifest: MigrationManifest, options: { wrapKey?: Buffer } = {}) {
  const normalised = normaliseManifest(manifest);
  const desks = normalised.desks.map((desk) => {
    const scan = scanDesk(desk, options.wrapKey);
    scan.db.close();
    return {
      username: desk.username,
      wave: desk.wave,
      userId: desk.userId,
      orgId: scan.orgId,
      workspaceIds: scan.workspaceIds,
      tables: scan.tables,
      unknownFiles: scan.files.unknown,
      fileCount: scan.files.known.length,
      hasGatewayKey: scan.hasGatewayKey,
    };
  });
  return { tenantId: normalised.tenantId, tenantSlug: manifest.tenantSlug, desks };
}

function sourceGates(manifest: MigrationManifest, wrapKey: Buffer, wave?: string) {
  const normalised = normaliseManifest(manifest);
  const desks = normalised.desks.filter((desk) => !wave || wave === "all" || desk.wave === wave);
  const coverageDetails: string[] = [];
  const cryptoDetails: string[] = [];
  const integrityDetails: string[] = [];
  const schemaDetails: string[] = [];
  const assignedEndpointKeyDesks: string[] = [];
  for (const desk of normalised.desks) {
    try {
      collectDeclaredWorkspaceIds(desk);
    } catch (error) {
      coverageDetails.push(error instanceof Error ? error.message : String(error));
    }
  }
  const ids = new Map<string, string>();
  const reference = new Database(":memory:");
  ensureSchema(reference);
  try {
    for (const desk of desks) {
      if (ids.has(desk.userId)) coverageDetails.push(`duplicate user id ${desk.userId}`);
      ids.set(desk.userId, desk.username);
      let scan: ReturnType<typeof scanDesk>;
      try {
        scan = scanDesk(desk, wrapKey);
      } catch {
        cryptoDetails.push(`${desk.username}: sealed settings do not open`);
        continue;
      }
      if (desk.gatewayEndpoint && scan.hasGatewayKey) {
        assignedEndpointKeyDesks.push(desk.username);
      }
      const integrity = String(
        (scan.db.prepare("PRAGMA integrity_check").get() as { integrity_check?: string }).integrity_check ?? "",
      );
      if (integrity !== "ok") integrityDetails.push(`${desk.username}: integrity_check=${integrity}`);
      schemaDetails.push(...schemaCompatibilityDetails(scan.db, reference, desk.username));
      const sealedFailures = verifySealedDbValues(scan.db, wrapKey, desk.username);
      cryptoDetails.push(...sealedFailures);
      cryptoDetails.push(...verifyDeskFileObjects(scan.db, wrapKey, path.join(desk.dataDir, "media"), desk.username));
      if (sealedFailures.length === 0) {
        coverageDetails.push(...validatePrivateUploadPaths(scan.db, desk, wrapKey));
      }
      for (const [table, count] of Object.entries(scan.tables)) {
        if (count === 0) continue;
        const known =
          (CONTENT_TABLES as readonly string[]).includes(table) ||
          (FTS_TABLES as readonly string[]).includes(table) ||
          FTS_SHADOW_TABLES.includes(table) ||
          (SHARED_CACHE_TABLES as readonly string[]).includes(table) ||
          table === AUDIT_TABLE ||
          (SYSTEM_SKIP_TABLES as readonly string[]).includes(table) ||
          table.startsWith("sqlite_") ||
          ["tenants", "user", "organizations", "organization_members", "workspaces", "workspace_members"].includes(
            table,
          );
        if ((HOSTED_ONLY_TABLES as readonly string[]).includes(table))
          coverageDetails.push(`${desk.username}: hosted-only table ${table} has ${count} rows`);
        else if (!known) coverageDetails.push(`${desk.username}: unknown table ${table} has ${count} rows`);
      }
      for (const file of scan.files.unknown) coverageDetails.push(`${desk.username}: unknown file ${file}`);
      scan.db.close();
    }
  } finally {
    reference.close();
  }
  return {
    assignedEndpointKeyDesks,
    gates: [
      gate(
        "G1",
        "Source integrity & counts",
        integrityDetails.length === 0,
        integrityDetails.length ? "source integrity failures" : `${desks.length} desks pass SQLite integrity`,
        integrityDetails,
      ),
      gate(
        "G2",
        "Schema compatibility",
        schemaDetails.length === 0,
        schemaDetails.length ? "source schema is not covered by destination schema" : "source schema is covered",
        schemaDetails.slice(0, 50),
      ),
      gate(
        "G3",
        "Complete coverage",
        coverageDetails.length === 0,
        coverageDetails.length ? `${coverageDetails.length} fail-closed findings` : "all tables and files classified",
        coverageDetails,
      ),
      gate(
        "G8-source",
        "Source crypto",
        cryptoDetails.length === 0,
        cryptoDetails.length ? "sealed source material failed" : "sealed source material opens",
        cryptoDetails.slice(0, 50),
      ),
    ],
  };
}

export async function preflightDesks(manifest: MigrationManifest, options: { wrapKey: Buffer; wave?: string }) {
  const { gates, assignedEndpointKeyDesks } = sourceGates(manifest, options.wrapKey, options.wave);
  return { ok: gates.every((g) => g.ok), gates, assignedEndpointKeyDesks };
}

export const MIGRATION_STAGE_PREFIX = ".migration-stage-";
export const MIGRATION_STAGE_MARKER_FILE = ".nultron-migration-stage-marker";
export const MIGRATION_LOCK_FILE = ".migration.lock.sqlite";
const MIGRATION_STAGE_MARKER_KIND = "preview-migration-stage";

type MigrationStageMarker = {
  readonly version: 1;
  readonly kind: typeof MIGRATION_STAGE_MARKER_KIND;
  readonly stageName: string;
};

type MigrationLockHandle = {
  readonly lockPath: string;
  readonly lockKey: string;
  readonly db: SourceDb;
};

const activeMigrationLocks = new Set<string>();

function canonicalLockKey(destDataDir: string): string {
  const realDir = fs.realpathSync(destDataDir);
  const lockPath = path.join(realDir, MIGRATION_LOCK_FILE);
  return process.platform === "win32" ? lockPath.toLowerCase() : lockPath;
}

function isSqliteLockContentionError(error: unknown): boolean {
  const code = typeof (error as { code?: unknown })?.code === "string" ? String((error as { code: string }).code) : "";
  if (code.startsWith("SQLITE_BUSY") || code.startsWith("SQLITE_LOCKED")) return true;
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  return message.includes("database is locked") || message.includes("database table is locked");
}

function assertSafeLockPath(lockPath: string): void {
  for (const candidate of [lockPath, `${lockPath}-journal`, `${lockPath}-wal`, `${lockPath}-shm`]) {
    try {
      const stat = fs.lstatSync(candidate);
      if (stat.isSymbolicLink() || stat.isDirectory() || !stat.isFile()) {
        throw new Error(`refusing to use non-regular preview migration lock path: ${candidate}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    }
  }
}

function acquireMigrationLock(destDataDir: string, stageName: string): MigrationLockHandle {
  const lockPath = path.join(destDataDir, MIGRATION_LOCK_FILE);
  assertSafeLockPath(lockPath);
  const lockKey = canonicalLockKey(destDataDir);
  if (activeMigrationLocks.has(lockKey)) {
    throw new Error(`another preview migration is already running in ${destDataDir}`);
  }
  activeMigrationLocks.add(lockKey);
  let db: SourceDb | null = null;
  try {
    // Hold an OS-kernel-enforced SQLite exclusive transaction lock on `.migration.lock.sqlite`
    // (`timeout: 0` fails closed immediately on contention, and the kernel releases the lock
    // automatically on SIGKILL with no pathname stat-then-unlink recovery race).
    db = new Database(lockPath, { timeout: 0 });
    db.pragma("busy_timeout = 0");
    db.pragma("journal_mode = DELETE");
    db.pragma("locking_mode = EXCLUSIVE");
    db.exec("BEGIN EXCLUSIVE");
    db.exec(
      "CREATE TABLE IF NOT EXISTS migration_lock (id INTEGER PRIMARY KEY CHECK (id = 1), pid INTEGER NOT NULL, stage_name TEXT NOT NULL, started_at INTEGER NOT NULL)",
    );
    db.prepare("INSERT OR REPLACE INTO migration_lock (id, pid, stage_name, started_at) VALUES (1, ?, ?, ?)").run(
      process.pid,
      stageName,
      Date.now(),
    );
    return { lockPath, lockKey, db };
  } catch (error) {
    activeMigrationLocks.delete(lockKey);
    if (db?.open) {
      if (db.inTransaction) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // Best-effort rollback before closing failed lock handle.
        }
      }
      try {
        db.close();
      } catch {
        // Ignore secondary close error.
      }
    }
    if (isSqliteLockContentionError(error)) {
      throw new Error(`another preview migration is already running in ${destDataDir}`);
    }
    throw error;
  }
}

function releaseMigrationLock(handle: MigrationLockHandle): void {
  try {
    if (handle.db.open) {
      if (handle.db.inTransaction) {
        try {
          handle.db.exec("COMMIT");
        } catch {
          try {
            handle.db.exec("ROLLBACK");
          } catch {
            // Best-effort transaction end before closing the lock handle.
          }
        }
      }
      handle.db.close();
    }
  } finally {
    activeMigrationLocks.delete(handle.lockKey);
  }
}

function writeStageMarker(stageDir: string, stageName: string): void {
  const markerPath = path.join(stageDir, MIGRATION_STAGE_MARKER_FILE);
  const payload: MigrationStageMarker = {
    version: 1,
    kind: MIGRATION_STAGE_MARKER_KIND,
    stageName,
  };
  fs.writeFileSync(markerPath, `${JSON.stringify(payload)}\n`, { flag: "wx", mode: 0o600 });
}

function isOwnedMigrationStage(destDataDir: string, entryName: string): boolean {
  const stagePath = path.join(destDataDir, entryName);
  try {
    const stageStat = fs.lstatSync(stagePath);
    if (!stageStat.isDirectory() || stageStat.isSymbolicLink()) return false;
    const markerPath = path.join(stagePath, MIGRATION_STAGE_MARKER_FILE);
    const markerStat = fs.lstatSync(markerPath);
    if (!markerStat.isFile() || markerStat.isSymbolicLink()) return false;
    const parsed = JSON.parse(fs.readFileSync(markerPath, "utf8")) as Partial<MigrationStageMarker>;
    return (
      Boolean(parsed) &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      parsed.version === 1 &&
      parsed.kind === MIGRATION_STAGE_MARKER_KIND &&
      parsed.stageName === entryName
    );
  } catch {
    return false;
  }
}

function reclaimAbandonedStages(destDataDir: string, activeStageName?: string): string[] {
  const removed: string[] = [];
  if (!fs.existsSync(destDataDir)) return removed;
  for (const entry of fs.readdirSync(destDataDir, { withFileTypes: true })) {
    if (!entry.name.startsWith(MIGRATION_STAGE_PREFIX)) continue;
    if (activeStageName && entry.name === activeStageName) continue;
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    if (!isOwnedMigrationStage(destDataDir, entry.name)) continue;
    fs.rmSync(path.join(destDataDir, entry.name), { recursive: true, force: true });
    removed.push(entry.name);
  }
  return removed;
}

type DeskImportCheckpoint = {
  readonly version: 1;
  readonly username: string;
  readonly orgId: string;
  readonly dbCommitted: boolean;
  readonly filesPublished: boolean;
  readonly keysExported: boolean;
  readonly stageName?: string | null;
};

function deskCheckpointKey(desk: NormalisedDesk): string {
  return `preview_migration:desk:${desk.orgId}`;
}

function readDeskCheckpoint(dest: SourceDb, tenantId: string, desk: NormalisedDesk): DeskImportCheckpoint | null {
  const row = dest
    .prepare("SELECT value FROM tenant_state WHERE tenant_id=? AND key=?")
    .get(tenantId, deskCheckpointKey(desk)) as { value: string } | undefined;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value) as Partial<DeskImportCheckpoint>;
    if (
      parsed &&
      parsed.version === 1 &&
      typeof parsed.dbCommitted === "boolean" &&
      typeof parsed.filesPublished === "boolean" &&
      typeof parsed.keysExported === "boolean"
    ) {
      return {
        version: 1,
        username: typeof parsed.username === "string" ? parsed.username : desk.username,
        orgId: typeof parsed.orgId === "string" ? parsed.orgId : desk.orgId,
        dbCommitted: parsed.dbCommitted,
        filesPublished: parsed.filesPublished,
        keysExported: parsed.keysExported,
        stageName: typeof parsed.stageName === "string" ? parsed.stageName : null,
      };
    }
  } catch {
    return null;
  }
  return null;
}

function writeDeskCheckpoint(
  dest: SourceDb,
  tenantId: string,
  desk: NormalisedDesk,
  checkpoint: DeskImportCheckpoint,
): void {
  dest
    .prepare("INSERT OR REPLACE INTO tenant_state (tenant_id,key,value,updated_at) VALUES (?,?,?,?)")
    .run(tenantId, deskCheckpointKey(desk), `${JSON.stringify(checkpoint)}\n`, Date.now());
}

function isDeskImported(dest: SourceDb, tenantId: string, desk: NormalisedDesk): boolean {
  const orgExists = dest.prepare("SELECT id FROM organizations WHERE id=? AND tenant_id=?").get(desk.orgId, tenantId);
  const memberExists = dest
    .prepare("SELECT id FROM organization_members WHERE organization_id=? AND user_id=?")
    .get(desk.orgId, desk.userId);
  return Boolean(orgExists && memberExists);
}

function stageMergedStudioMeta(
  stage: string,
  destDataDir: string,
  tenantId: string,
  desks: readonly NormalisedDesk[],
): { stagedPath: string; finalPath: string } | null {
  const finalPath = path.join(destDataDir, "media/tenants", tenantId, "studio-meta.json");
  let touched = false;
  const merged = fs.existsSync(finalPath)
    ? (JSON.parse(fs.readFileSync(finalPath, "utf8")) as Record<string, unknown>)
    : {};
  for (const desk of desks) {
    const sourcePath = path.join(desk.dataDir, "media/studio-meta.json");
    if (!fs.existsSync(sourcePath)) continue;
    touched = true;
    const incoming = JSON.parse(fs.readFileSync(sourcePath, "utf8")) as Record<string, unknown>;
    for (const [id, value] of Object.entries(incoming)) {
      if (merged[id] !== undefined && JSON.stringify(merged[id]) !== JSON.stringify(value))
        throw new Error(`studio metadata conflict for ${id}`);
      merged[id] = value;
    }
  }
  if (!touched) return null;
  const stagedPath = path.join(stage, "__sidecars", "studio-meta.json");
  fs.mkdirSync(path.dirname(stagedPath), { recursive: true });
  fs.writeFileSync(stagedPath, `${JSON.stringify(merged, null, 2)}\n`);
  return { stagedPath, finalPath };
}

function stageMergedEditMetrics(
  stage: string,
  destDataDir: string,
  tenantId: string,
  desks: readonly NormalisedDesk[],
): { stagedPath: string; finalPath: string } | null {
  const finalPath = path.join(destDataDir, "tenants", tenantId, "edit/metrics.jsonl");
  const existingContent = fs.existsSync(finalPath) ? fs.readFileSync(finalPath, "utf8") : "";
  const seen = new Set<string>();
  for (const line of existingContent.split(/\r?\n/)) if (line.trim()) seen.add(line);
  const additions: string[] = [];
  for (const desk of desks) {
    const sourcePath = path.join(desk.dataDir, "edit/metrics.jsonl");
    if (!fs.existsSync(sourcePath)) continue;
    for (const line of fs.readFileSync(sourcePath, "utf8").split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parsed = JSON.parse(line) as Row;
      parsed.tenantId = tenantId;
      parsed.organizationId = desk.orgId;
      const stamped = JSON.stringify(parsed);
      if (!seen.has(stamped)) {
        seen.add(stamped);
        additions.push(stamped);
      }
    }
  }
  if (additions.length === 0) return null;
  const stagedPath = path.join(stage, "__sidecars", "edit-metrics.jsonl");
  fs.mkdirSync(path.dirname(stagedPath), { recursive: true });
  const prefix = existingContent && !existingContent.endsWith("\n") ? `${existingContent}\n` : existingContent;
  fs.writeFileSync(stagedPath, `${prefix}${additions.join("\n")}\n`);
  return { stagedPath, finalPath };
}

function pruneEmptyParents(filePath: string, stopDir: string): void {
  const resolvedStop = path.resolve(stopDir);
  let dir = path.dirname(path.resolve(filePath));
  while (dir !== resolvedStop && dir.startsWith(`${resolvedStop}${path.sep}`)) {
    try {
      if (fs.readdirSync(dir).length > 0) break;
      fs.rmdirSync(dir);
    } catch {
      break;
    }
    dir = path.dirname(dir);
  }
}

export async function importWave(manifest: MigrationManifest, options: MigrationOptions) {
  const wave = options.wave ?? "all";
  const normalised = normaliseManifest(manifest);
  const tenantId = normalised.tenantId;
  const preflight = await preflightDesks({ ...manifest, tenantId }, { wrapKey: options.wrapKey, wave });
  if (!preflight.ok)
    return {
      ok: false,
      wave,
      importedDesks: [] as string[],
      skippedDesks: [] as string[],
      gates: preflight.gates,
      report: { preflight: false },
      extractedEndpointKeys: [] as ExtractedEndpointKey[],
    };
  const { desks, workspaceIdsByDesk } = resolveWaveScope(normalised.desks, wave);
  fs.mkdirSync(options.destDataDir, { recursive: true });
  const destDbPath = path.join(options.destDataDir, "agentforge.sqlite");
  const stageName = `${MIGRATION_STAGE_PREFIX}${randomUUID()}`;
  const stage = path.join(options.destDataDir, stageName);
  const dbBackupPath = path.join(stage, "__dest-backup.sqlite");
  const extractedEndpointKeys: ExtractedEndpointKey[] = [];
  const importedDesks: string[] = [];
  const skippedDesks: string[] = [];
  const auditHeads: Record<string, string | null> = {};
  const plans = new Map<string, ReturnType<typeof filePlan>>();
  const fileBackups: Array<{ finalPath: string; backupPath: string | null }> = [];
  const recordedBackups = new Set<string>();
  let dest: SourceDb | null = null;
  let destDbExisted = false;
  let stageCreated = false;
  let committed = false;
  let filesPublishedCommitted = false;
  let skipRollback = false;
  let destClosed = false;
  const publishFile = (srcPath: string, finalPath: string): void => {
    const resolvedFinal = path.resolve(finalPath);
    if (!recordedBackups.has(resolvedFinal)) {
      recordedBackups.add(resolvedFinal);
      if (fs.existsSync(finalPath)) {
        const backupPath = path.join(stage, "__rollback", `file-${fileBackups.length}`);
        fs.mkdirSync(path.dirname(backupPath), { recursive: true });
        fs.copyFileSync(finalPath, backupPath);
        fileBackups.push({ finalPath, backupPath });
      } else {
        fileBackups.push({ finalPath, backupPath: null });
      }
    }
    fs.mkdirSync(path.dirname(finalPath), { recursive: true });
    const tmpPath = path.join(
      path.dirname(finalPath),
      `.${path.basename(finalPath)}.mig-${process.pid}-${randomUUID()}`,
    );
    fs.copyFileSync(srcPath, tmpPath);
    try {
      fs.renameSync(tmpPath, finalPath);
    } catch (renameErr) {
      fs.rmSync(tmpPath, { force: true });
      throw renameErr;
    }
  };
  const migrationLock = acquireMigrationLock(options.destDataDir, stageName);
  try {
    destDbExisted = fs.existsSync(destDbPath);
    // Reclaim any abandoned importer-owned `.migration-stage-*` directories left behind by a prior
    // killed run before allocating or copying into the replacement stage so retries never duplicate
    // staged files on disk. The exclusive `.migration.lock.sqlite` lock guarantees no active
    // import's stage is touched, and marker verification ensures regular files (e.g. key exports)
    // and non-stage directories are never deleted.
    reclaimAbandonedStages(options.destDataDir, stageName);
    fs.mkdirSync(stage, { recursive: false });
    stageCreated = true;
    writeStageMarker(stage, stageName);
    if (destDbExisted) {
      await snapshotSqlite(destDbPath, dbBackupPath);
    }
    const db = new Database(destDbPath);
    dest = db;
    ensureSchema(db);
    db.prepare("DELETE FROM tenants WHERE id=? AND NOT EXISTS (SELECT 1 FROM organizations WHERE tenant_id=?)").run(
      "local-tenant",
      "local-tenant",
    );
    // Track completion separately from identity creation so an interrupted run after SQL commit
    // (before file publication or before assigned-endpoint key export) resumes cleanly on retry
    // without reinserting DB rows or overwriting already-completed desks.
    const deskPlans = new Map<
      string,
      {
        readonly needsDb: boolean;
        readonly needsFiles: boolean;
        readonly needsKeys: boolean;
      }
    >();
    const desksNeedingDb: NormalisedDesk[] = [];
    const desksNeedingFiles: NormalisedDesk[] = [];
    const desksNeedingKeys: NormalisedDesk[] = [];
    for (const desk of desks) {
      const checkpoint = readDeskCheckpoint(db, tenantId, desk);
      const dbImported = isDeskImported(db, tenantId, desk);
      const needsDb = !dbImported;
      const needsFiles = needsDb || (checkpoint !== null && !checkpoint.filesPublished);
      const hasAssignedKey = extractDeskEndpointKey(desk, options.wrapKey) !== null;
      const needsKeys = needsDb ? hasAssignedKey : checkpoint !== null && !checkpoint.keysExported && hasAssignedKey;
      deskPlans.set(desk.username, { needsDb, needsFiles, needsKeys });
      if (needsDb) desksNeedingDb.push(desk);
      if (needsFiles) desksNeedingFiles.push(desk);
      if (needsKeys) desksNeedingKeys.push(desk);
      if (needsDb || needsFiles || needsKeys) importedDesks.push(desk.username);
      else skippedDesks.push(desk.username);
    }
    for (const desk of desksNeedingFiles) {
      const plan = filePlan(desk, tenantId);
      plans.set(desk.username, plan);
      for (const file of plan) {
        const target = path.join(stage, file.destRel);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(path.join(desk.dataDir, file.rel), target);
        if (sha256File(target) !== file.digest) throw new Error(`staged digest mismatch for ${file.rel}`);
      }
    }
    const stagedStudioMeta = stageMergedStudioMeta(stage, options.destDataDir, tenantId, desksNeedingFiles);
    const stagedEditMetrics = stageMergedEditMetrics(stage, options.destDataDir, tenantId, desksNeedingFiles);
    if (!destDbExisted) {
      db.prepare("DELETE FROM tenants WHERE id=? AND NOT EXISTS (SELECT 1 FROM organizations WHERE tenant_id=?)").run(
        "local-tenant",
        "local-tenant",
      );
      await db.backup(dbBackupPath);
    }
    const extractedByDesk = new Map<string, ExtractedEndpointKey>();
    if (desksNeedingDb.length > 0) {
      const dbInsertedDesks: string[] = [];
      const tx = db.transaction(() => {
        const mergedSettings = { version: 2, workspaces: {} as Record<string, Row>, users: {} as Record<string, Row> };
        const settingsRow = db
          .prepare("SELECT value FROM tenant_state WHERE tenant_id=? AND key='settings'")
          .get(tenantId) as { value: string } | undefined;
        if (settingsRow)
          Object.assign(mergedSettings, decryptJson(JSON.parse(settingsRow.value), options.wrapKey) as object);
        for (const desk of desksNeedingDb) {
          const src = openSource(desk);
          try {
            const inserted = insertIdentity(db, tenantId, desk, src);
            if (!inserted) continue;
            copyContent(src, db, tenantId, desk, options.wrapKey, workspaceIdsByDesk);
            auditHeads[desk.username] = appendAudit(src, db, tenantId, desk);
            dbInsertedDesks.push(desk.username);
            const sourceWorkspaces = workspaceRows(src);
            const homeWorkspaceId = String(
              (sourceWorkspaces.find((ws) => ws.slug === "home") ?? sourceWorkspaces[0])?.id ?? "",
            );
            const deskExtracted: ExtractedEndpointKey[] = [];
            const parts = deskSettings(desk, options.wrapKey, deskExtracted, homeWorkspaceId);
            const extracted = deskExtracted[0];
            if (extracted) extractedByDesk.set(desk.username, extracted);
            Object.assign(mergedSettings.workspaces, parts.workspaces);
            Object.assign(mergedSettings.users, parts.users);
            const gateFile = path.join(desk.dataDir, TENANT_STATE_FILENAMES.gateway_gate);
            if (fs.existsSync(gateFile)) {
              const rawGate = fs.readFileSync(gateFile, "utf8");
              const migratedGate = resaltGateState(rawGate, parts.rawOpenaiKey, options.wrapKey, desk.orgId);
              db.prepare("INSERT OR REPLACE INTO tenant_state (tenant_id,key,value,updated_at) VALUES (?,?,?,?)").run(
                tenantId,
                endpointGateKey(desk, extracted),
                migratedGate,
                Date.now(),
              );
            }
            writeDeskCheckpoint(db, tenantId, desk, {
              version: 1,
              username: desk.username,
              orgId: desk.orgId,
              dbCommitted: true,
              filesPublished: false,
              keysExported: extracted === undefined,
              stageName,
            });
          } finally {
            src.close();
          }
        }
        if (dbInsertedDesks.length > 0) {
          const envelope = encryptJson(mergedSettings, options.wrapKey);
          db.prepare("INSERT OR REPLACE INTO tenant_state (tenant_id,key,value,updated_at) VALUES (?,?,?,?)").run(
            tenantId,
            "settings",
            `${JSON.stringify(envelope)}\n`,
            Date.now(),
          );
        }
        db.prepare("DELETE FROM tenants WHERE id=? AND NOT EXISTS (SELECT 1 FROM organizations WHERE tenant_id=?)").run(
          "local-tenant",
          "local-tenant",
        );
        const violations = db.prepare("PRAGMA foreign_key_check").all();
        if (violations.length)
          throw new Error(`foreign_key_check found ${violations.length} violations: ${JSON.stringify(violations[0])}`);
        if (options.failAfterSqlForTest) throw new Error("injected migration failure");
      });
      tx();
      committed = true;
      if (options.stopAfterDbCommitForTest) {
        skipRollback = true;
        throw new Error("simulated crash after db commit");
      }
    }
    for (const desk of desksNeedingFiles) {
      for (const file of plans.get(desk.username) ?? []) {
        const finalPath = path.join(options.destDataDir, file.destRel);
        publishFile(path.join(stage, file.destRel), finalPath);
      }
    }
    if (desksNeedingFiles.length > 0) {
      if (stagedStudioMeta) publishFile(stagedStudioMeta.stagedPath, stagedStudioMeta.finalPath);
      if (stagedEditMetrics) publishFile(stagedEditMetrics.stagedPath, stagedEditMetrics.finalPath);
    }
    if (options.failDuringPublishForTest) throw new Error("injected post-commit publish failure");
    if (desksNeedingFiles.length > 0) {
      const markFilesPublished = db.transaction(() => {
        for (const desk of desksNeedingFiles) {
          const current = readDeskCheckpoint(db, tenantId, desk);
          const needsKeys = deskPlans.get(desk.username)?.needsKeys ?? false;
          writeDeskCheckpoint(db, tenantId, desk, {
            version: 1,
            username: desk.username,
            orgId: desk.orgId,
            dbCommitted: true,
            filesPublished: true,
            keysExported: current ? current.keysExported : !needsKeys,
            stageName: null,
          });
        }
      });
      markFilesPublished();
    }
    filesPublishedCommitted = true;
    for (const desk of desksNeedingKeys) {
      const extracted = extractedByDesk.get(desk.username) ?? extractDeskEndpointKey(desk, options.wrapKey);
      if (extracted) extractedEndpointKeys.push(extracted);
    }
    if (extractedEndpointKeys.length > 0 && options.onEndpointKeys) {
      await options.onEndpointKeys(extractedEndpointKeys);
    }
    if (desksNeedingKeys.length > 0) {
      const markKeysExported = db.transaction(() => {
        for (const desk of desksNeedingKeys) {
          const current = readDeskCheckpoint(db, tenantId, desk);
          writeDeskCheckpoint(db, tenantId, desk, {
            version: 1,
            username: desk.username,
            orgId: desk.orgId,
            dbCommitted: true,
            filesPublished: current ? current.filesPublished : true,
            keysExported: true,
            stageName: current && !current.filesPublished ? (current.stageName ?? null) : null,
          });
        }
      });
      markKeysExported();
    }
    fs.rmSync(stage, { recursive: true, force: true });
    return {
      ok: true,
      wave,
      importedDesks,
      skippedDesks,
      gates: preflight.gates,
      report: { tenantId, desks: desks.map((d) => d.username), importedDesks, skippedDesks, auditHeads },
      extractedEndpointKeys,
    };
  } catch (error) {
    if (!skipRollback && !filesPublishedCommitted) {
      if (committed || fileBackups.length > 0) {
        for (let i = fileBackups.length - 1; i >= 0; i -= 1) {
          const entry = fileBackups[i];
          try {
            if (entry.backupPath !== null) {
              fs.mkdirSync(path.dirname(entry.finalPath), { recursive: true });
              fs.copyFileSync(entry.backupPath, entry.finalPath);
            } else {
              fs.rmSync(entry.finalPath, { force: true });
              pruneEmptyParents(entry.finalPath, options.destDataDir);
            }
          } catch {
            // Best-effort restore of remaining files before DB rollback.
          }
        }
      }
      if (committed || (destDbExisted && fs.existsSync(dbBackupPath))) {
        if (dest && !destClosed) {
          dest.close();
          destClosed = true;
        }
        for (const suffix of ["-wal", "-shm"]) {
          fs.rmSync(`${destDbPath}${suffix}`, { force: true });
        }
        if (fs.existsSync(dbBackupPath)) {
          fs.copyFileSync(dbBackupPath, destDbPath);
        }
      }
    }
    if (!skipRollback && stageCreated) {
      fs.rmSync(stage, { recursive: true, force: true });
    }
    throw error;
  } finally {
    if (dest && !destClosed) {
      dest.close();
      destClosed = true;
    }
    releaseMigrationLock(migrationLock);
  }
}

function scanObject(value: unknown, needle: string): boolean {
  if (typeof value === "string") return value.includes(needle);
  if (Array.isArray(value)) return value.some((entry) => scanObject(entry, needle));
  if (value && typeof value === "object") return Object.values(value as Row).some((entry) => scanObject(entry, needle));
  return false;
}

function quotedList(values: readonly string[]): string {
  return values.map(() => "?").join(",");
}

const AUDIT_SEMANTIC_COLUMNS = [
  "tenant_id",
  "org_id",
  "at",
  "actor_kind",
  "actor_id",
  "agent_id",
  "event",
  "target_kind",
  "target_id",
  "outcome",
  "duration_ms",
  "item_count",
  "ref_hash",
  "channel",
  "rule",
] as const;

function stableJsonValue(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return { $b64: Buffer.from(value).toString("base64") };
  }
  if (Array.isArray(value)) return value.map(stableJsonValue);
  if (typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Row)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, stableJsonValue(v)]),
    );
  }
  return value;
}

const DATA_SOURCE_SEALED_COLS = new Set<string>(["config_sealed", "secret_sealed", "table_allowlist_sealed"]);

function canonicalizeColumnValue(table: string, col: string, value: unknown, wrapKey: Buffer, row?: Row): unknown {
  if (value === undefined || value === null) return null;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return { $b64: Buffer.from(value).toString("base64") };
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("{")) {
      if (
        table === "data_sources" &&
        DATA_SOURCE_SEALED_COLS.has(col) &&
        row &&
        typeof row.id === "string" &&
        typeof row.tenant_id === "string"
      ) {
        const opened = tryOpenDataSourceColumnWithWrapKey(
          value,
          wrapKey,
          {
            id: row.id,
            tenantId: row.tenant_id,
            organizationId: typeof row.organization_id === "string" ? row.organization_id : null,
          },
          col as SealedDataSourceColumn,
        );
        if (opened.ok) {
          return { $sealed: stableJsonValue(opened.value) };
        }
      }
      try {
        const parsed = JSON.parse(value) as unknown;
        if (isEnvelope(parsed)) {
          return { $sealed: stableJsonValue(decryptJson(parsed, wrapKey)) };
        }
        if ((EDIT_JSON_COLUMNS[table] ?? []).includes(col)) {
          return { $json: stableJsonValue(parsed) };
        }
      } catch {
        // Keep raw string if JSON parsing or decryption fails.
      }
    }
    return value;
  }
  return value;
}

function rowsDigest(table: string, rowList: readonly Row[], cols: readonly string[], wrapKey: Buffer): string {
  const sortedCols = [...cols].sort();
  const rowHashes = rowList
    .map((row) => {
      const projected: Row = {};
      for (const col of sortedCols) {
        projected[col] = canonicalizeColumnValue(table, col, row[col], wrapKey, row);
      }
      return createHash("sha256").update(JSON.stringify(projected), "utf8").digest("hex");
    })
    .sort();
  return createHash("sha256").update(rowHashes.join("\n"), "utf8").digest("hex");
}

function scopedRows(dest: SourceDb, table: string, tenantId: string, desk: EffectiveDesk): Row[] | null {
  if (!tableNames(dest).includes(table)) return [];
  const cols = columns(dest, table);
  const all = (sql: string, params: readonly unknown[]) =>
    dest.prepare(`SELECT * FROM "${table}" ${sql}`).all(...params) as Row[];
  if (cols.includes("organization_id")) return all("WHERE organization_id=?", [desk.orgId]);
  if (cols.includes("workspace_id") && desk.workspaceIds.length > 0)
    return all(`WHERE workspace_id IN (${quotedList(desk.workspaceIds)})`, desk.workspaceIds);
  if (cols.includes("project_id"))
    return all("WHERE project_id IN (SELECT id FROM edit_projects WHERE organization_id=?)", [desk.orgId]);
  if (cols.includes("file_id") && desk.workspaceIds.length > 0)
    return all(
      `WHERE file_id IN (SELECT id FROM desk_files WHERE workspace_id IN (${quotedList(desk.workspaceIds)}))`,
      desk.workspaceIds,
    );
  if (cols.includes("channel_id") && desk.workspaceIds.length > 0)
    return all(
      `WHERE channel_id IN (SELECT id FROM email_channels WHERE workspace_id IN (${quotedList(desk.workspaceIds)}))`,
      desk.workspaceIds,
    );
  if (cols.includes("agent_id"))
    return all("WHERE agent_id IN (SELECT id FROM agents WHERE organization_id=?)", [desk.orgId]);
  if (cols.includes("tenant_id")) return all("WHERE tenant_id=?", [tenantId]);
  return null;
}

function verifyEditJsonPaths(dest: SourceDb, tenantId: string, destDataDir: string): string[] {
  const details: string[] = [];
  const present = new Set(tableNames(dest));
  const collect = (value: unknown, output: string[]): void => {
    if (typeof value === "string") return;
    if (Array.isArray(value)) {
      for (const entry of value) collect(entry, output);
      return;
    }
    if (value && typeof value === "object") {
      for (const [key, entry] of Object.entries(value as Row)) {
        if (key === "storagePath" && typeof entry === "string") output.push(entry);
        else collect(entry, output);
      }
    }
  };
  for (const [table, jsonColumns] of Object.entries(EDIT_JSON_COLUMNS)) {
    if (!present.has(table)) continue;
    for (const row of rows(dest, table)) {
      for (const column of jsonColumns) {
        const raw = row[column];
        if (typeof raw !== "string" || !raw.trim()) continue;
        const found: string[] = [];
        try {
          collect(JSON.parse(raw), found);
        } catch {
          details.push(`${table}.${column}: invalid JSON`);
          continue;
        }
        for (const storagePath of found) {
          const mediaPath = path.join(destDataDir, "media", storagePath);
          const tenantPath = path.join(destDataDir, storagePath);
          const withoutTenant = storagePath.slice(`tenants/${tenantId}/`.length);
          const editPath = path.join(destDataDir, "tenants", tenantId, "edit", withoutTenant);
          if (
            !storagePath.startsWith(`tenants/${tenantId}/`) ||
            (!fs.existsSync(mediaPath) && !fs.existsSync(tenantPath) && !fs.existsSync(editPath))
          )
            details.push(`${table}.${column}: missing or unprefixed storagePath`);
        }
      }
    }
  }
  return details;
}

export async function verifyMigration(manifest: MigrationManifest, options: MigrationOptions) {
  const normalised = normaliseManifest(manifest);
  const tenantId = normalised.tenantId;
  const wave = options.wave ?? "all";
  const { desks, workspaceIdsByDesk } = resolveWaveScope(normalised.desks, wave);
  const destPath = path.join(options.destDataDir, "agentforge.sqlite");
  const dest = new Database(destPath, { readonly: true, fileMustExist: true });
  const gates: GateResult[] = [];
  const copyDir = fs.mkdtempSync(path.join(os.tmpdir(), "preview-migration-verify-"));
  const copyPath = path.join(copyDir, "agentforge.sqlite");
  try {
    gates.push(...sourceGates(manifest, options.wrapKey, wave).gates);

    const settingsRow = dest
      .prepare("SELECT value FROM tenant_state WHERE tenant_id=? AND key='settings'")
      .get(tenantId) as { value: string } | undefined;
    let settings: SettingsPayload | null = null;
    let settingsOpen = false;
    if (settingsRow) {
      try {
        settings = decryptJson<SettingsPayload>(JSON.parse(settingsRow.value), options.wrapKey);
        settingsOpen = true;
      } catch {
        settings = null;
      }
    }

    const localDetails: string[] = [];
    for (const table of tableNames(dest)) {
      if (FTS_SHADOW_TABLES.includes(table) || table.startsWith("sqlite_")) continue;
      for (const row of rows(dest, table)) {
        if (scanObject(row, "local-tenant") || scanObject(row, "local-owner")) {
          localDetails.push(`${table} contains legacy identity`);
          break;
        }
      }
    }
    if (tableNames(dest).includes("messages")) {
      for (const row of rows(dest, "messages")) {
        const raw = row.content;
        if (typeof raw !== "string" || !raw.trim()) continue;
        try {
          const parsed = JSON.parse(raw) as unknown;
          const plain = isEnvelope(parsed) ? decryptJson<unknown>(parsed, options.wrapKey) : parsed;
          if (hasLegacyHostNotePath(plain)) {
            localDetails.push("messages contains legacy host note path");
            break;
          }
        } catch {
          if (hasLegacyHostNotePath(raw)) {
            localDetails.push("messages contains legacy host note path");
            break;
          }
        }
      }
    }
    if (settingsOpen && settings && (scanObject(settings, "local-tenant") || scanObject(settings, "local-owner")))
      localDetails.push("settings contain legacy identity");
    const metricsPath = path.join(options.destDataDir, "tenants", tenantId, "edit", "metrics.jsonl");
    if (fs.existsSync(metricsPath)) {
      const metrics = fs.readFileSync(metricsPath, "utf8");
      if (metrics.includes("local-tenant") || metrics.includes("local-owner"))
        localDetails.push("edit metrics contain legacy identity");
    }
    gates.push(
      gate(
        "G4",
        "Legacy identities removed",
        localDetails.length === 0,
        localDetails.length ? "legacy identities remain" : "no legacy identities",
        localDetails.slice(0, 50),
      ),
    );

    const pathDetails: string[] = [];
    for (const table of ["media", "datasets", "desk_file_versions"]) {
      if (!tableNames(dest).includes(table)) continue;
      const column = table === "desk_file_versions" ? "object_key" : "storage_path";
      for (const row of rows(dest, table)) {
        const value = row[column];
        const root = table === "datasets" ? "datasets" : "media";
        const full = typeof value === "string" ? path.join(options.destDataDir, root, value) : "";
        if (typeof value !== "string" || !value.startsWith(`tenants/${tenantId}/`) || !fs.existsSync(full))
          pathDetails.push(`${table}.${column} invalid for ${String(row.id ?? row.file_id ?? "row")}`);
      }
    }
    pathDetails.push(...verifyEditJsonPaths(dest, tenantId, options.destDataDir));
    gates.push(
      gate(
        "G5",
        "Stored paths",
        pathDetails.length === 0,
        pathDetails.length ? "path failures" : "stored paths exist",
        pathDetails.slice(0, 50),
      ),
    );

    const countDetails: string[] = [];
    for (const desk of desks) {
      const src = openSource(desk);
      try {
        const srcTableSet = new Set(tableNames(src));
        const destTableSet = new Set(tableNames(dest));
        const ownWorkspaceIds = new Set(workspaceRows(src).map((ws) => String(ws.id)));
        const foreignWorkspaceIds = foreignWorkspaceIdsForDesk(desk, workspaceIdsByDesk, dest, destTableSet);
        const workspaceIdScope = { ownWorkspaceIds, foreignWorkspaceIds };
        for (const table of CONTENT_TABLES) {
          if (!srcTableSet.has(table) || !destTableSet.has(table) || table === "destination_allowlist") continue;
          if (table === "tools") {
            const sourceOrgTools = rows(src, table)
              .filter((row) => row.organization_id !== null && row.organization_id !== undefined)
              .map((row) => rewriteRow(table, row, tenantId, desk, options.wrapKey, workspaceIdScope));
            const destOrgTools = dest.prepare("SELECT * FROM tools WHERE organization_id=?").all(desk.orgId) as Row[];
            if (sourceOrgTools.length !== destOrgTools.length) {
              countDetails.push(
                `${desk.username}.${table}: source ${sourceOrgTools.length}, destination ${destOrgTools.length}`,
              );
            } else if (sourceOrgTools.length > 0) {
              const destCols = columns(dest, table);
              const srcDigest = rowsDigest(table, sourceOrgTools, destCols, options.wrapKey);
              const dstDigest = rowsDigest(table, destOrgTools, destCols, options.wrapKey);
              if (srcDigest !== dstDigest) countDetails.push(`${desk.username}.${table}: row digest mismatch`);
            }
            continue;
          }
          const sourceRows = rows(src, table);
          const destRows = scopedRows(dest, table, tenantId, desk);
          if (destRows === null) {
            if (sourceRows.length > 0) countDetails.push(`${desk.username}.${table}: no scoping rule`);
          } else if (sourceRows.length !== destRows.length) {
            countDetails.push(`${desk.username}.${table}: source ${sourceRows.length}, destination ${destRows.length}`);
          } else if (sourceRows.length > 0) {
            const mappedSourceRows = sourceRows.map((row) =>
              rewriteRow(table, row, tenantId, desk, options.wrapKey, workspaceIdScope),
            );
            const destCols = columns(dest, table);
            const srcDigest = rowsDigest(table, mappedSourceRows, destCols, options.wrapKey);
            const dstDigest = rowsDigest(table, destRows, destCols, options.wrapKey);
            if (srcDigest !== dstDigest) countDetails.push(`${desk.username}.${table}: row digest mismatch`);
          }
        }
        if (srcTableSet.has(AUDIT_TABLE)) {
          const sourceAuditRows = rows(src, AUDIT_TABLE).map((row) => ({
            tenant_id: tenantId,
            org_id: desk.orgId,
            at: Number(row.at),
            actor_kind: row.actor_kind ?? null,
            actor_id: row.actor_id === "local-owner" ? desk.userId : (row.actor_id ?? null),
            agent_id: row.agent_id ?? null,
            event: String(row.event),
            target_kind: row.target_kind ?? null,
            target_id: row.target_id ?? null,
            outcome: row.outcome ?? null,
            duration_ms: row.duration_ms ?? null,
            item_count: row.item_count ?? null,
            ref_hash: row.ref_hash ?? null,
            channel: row.channel ?? null,
            rule: row.rule ?? null,
          }));
          const destAuditRows = dest
            .prepare("SELECT * FROM audit_events WHERE tenant_id=? AND org_id=?")
            .all(tenantId, desk.orgId) as Row[];
          if (sourceAuditRows.length !== destAuditRows.length) {
            countDetails.push(
              `${desk.username}.audit_events: source ${sourceAuditRows.length}, destination ${destAuditRows.length}`,
            );
          } else if (sourceAuditRows.length > 0) {
            const srcDigest = rowsDigest(AUDIT_TABLE, sourceAuditRows, AUDIT_SEMANTIC_COLUMNS, options.wrapKey);
            const dstDigest = rowsDigest(AUDIT_TABLE, destAuditRows, AUDIT_SEMANTIC_COLUMNS, options.wrapKey);
            if (srcDigest !== dstDigest) countDetails.push(`${desk.username}.audit_events: row digest mismatch`);
          }
        }
        if (
          srcTableSet.has("knowledge_chunks") &&
          destTableSet.has("knowledge_chunks") &&
          desk.workspaceIds.length > 0
        ) {
          const sourceChunkRows = rows(src, "knowledge_chunks");
          const destChunkRows = dest
            .prepare(`SELECT * FROM knowledge_chunks WHERE workspace_id IN (${quotedList(desk.workspaceIds)})`)
            .all(...desk.workspaceIds) as Row[];
          if (sourceChunkRows.length !== destChunkRows.length) {
            countDetails.push(
              `${desk.username}.knowledge_chunks: source ${sourceChunkRows.length}, destination ${destChunkRows.length}`,
            );
          } else if (sourceChunkRows.length > 0) {
            const chunkCols = columns(dest, "knowledge_chunks");
            const srcDigest = rowsDigest("knowledge_chunks", sourceChunkRows, chunkCols, options.wrapKey);
            const dstDigest = rowsDigest("knowledge_chunks", destChunkRows, chunkCols, options.wrapKey);
            if (srcDigest !== dstDigest) countDetails.push(`${desk.username}.knowledge_chunks: row digest mismatch`);
          }
        }
      } finally {
        src.close();
      }
    }
    gates.push(
      gate(
        "G6",
        "Row counts and digests",
        countDetails.length === 0,
        countDetails.length ? "row count or digest mismatches" : "row counts and digests match",
        countDetails.slice(0, 50),
      ),
    );

    const fileDetails: string[] = [];
    for (const desk of desks) {
      const checkpoint = readDeskCheckpoint(dest, tenantId, desk);
      if (checkpoint && !checkpoint.filesPublished) {
        fileDetails.push(`${desk.username}: file publication incomplete`);
      }
      for (const file of filePlan(desk, tenantId)) {
        const finalPath = path.join(options.destDataDir, file.destRel);
        if (!fs.existsSync(finalPath) || sha256File(finalPath) !== file.digest)
          fileDetails.push(`${desk.username}:${file.rel}`);
      }
    }
    gates.push(
      gate(
        "G7",
        "File digests",
        fileDetails.length === 0,
        fileDetails.length ? "file digest failures" : "copied files match",
        fileDetails,
      ),
    );

    const cryptoDetails: string[] = [];
    if (!settingsOpen) cryptoDetails.push("tenant settings do not open");
    cryptoDetails.push(...verifySealedDbValues(dest, options.wrapKey, "destination"));
    cryptoDetails.push(
      ...verifyDeskFileObjects(dest, options.wrapKey, path.join(options.destDataDir, "media"), "destination"),
    );
    for (const desk of desks) {
      const source = decryptSettings(desk, options.wrapKey);
      const sourceWorkspaces = (source?.workspaces ?? {}) as Record<string, Row>;
      const src = openSource(desk);
      let homeWorkspaceId = desk.workspaceIds[0] ?? "";
      try {
        const wsRows = workspaceRows(src);
        homeWorkspaceId = String((wsRows.find((ws) => ws.slug === "home") ?? wsRows[0])?.id ?? homeWorkspaceId);
      } finally {
        src.close();
      }
      let sourceKey = "";
      for (const slice of Object.values(sourceWorkspaces)) {
        const candidate = typeof slice.openaiApiKey === "string" ? slice.openaiApiKey.trim() : "";
        if (candidate) sourceKey = candidate;
      }
      if (source) {
        for (const sourceWorkspaceId of Object.keys(sourceWorkspaces)) {
          const isLegacyAlias = sourceWorkspaceId === "__legacy__" || sourceWorkspaceId === "__default__";
          const expectedWorkspaceId = isLegacyAlias && homeWorkspaceId ? homeWorkspaceId : sourceWorkspaceId;
          if (!(settings?.workspaces?.[expectedWorkspaceId] as Row | undefined)) {
            cryptoDetails.push(
              isLegacyAlias
                ? `${desk.username}: legacy settings slice missing`
                : `${desk.username}: workspace settings missing (${expectedWorkspaceId})`,
            );
          }
        }
      }
      if (sourceKey && !desk.gatewayEndpoint) {
        const fingerprint = keyFingerprintOrNull(sourceKey);
        const destinationKeys = Object.values((settings?.workspaces ?? {}) as Record<string, Row>)
          .map((slice) => (typeof slice.openaiApiKey === "string" ? keyFingerprintOrNull(slice.openaiApiKey) : null))
          .filter(Boolean);
        if (!fingerprint || !destinationKeys.includes(fingerprint))
          cryptoDetails.push(`${desk.username}: gateway key fingerprint mismatch`);
      }
      if (sourceKey && desk.gatewayEndpoint && scanObject(settings ?? {}, sourceKey))
        cryptoDetails.push(`${desk.username}: assigned endpoint key material remains in settings`);
      const gateFile = path.join(desk.dataDir, TENANT_STATE_FILENAMES.gateway_gate);
      if (fs.existsSync(gateFile)) {
        const fingerprint = sourceKey ? keyFingerprintOrNull(sourceKey) : null;
        const expected = desk.gatewayEndpoint
          ? gateSlot(desk.orgId, desk.gatewayEndpoint, fingerprint)
          : gateSlot(desk.orgId);
        const row = dest.prepare("SELECT value FROM tenant_state WHERE tenant_id=? AND key=?").get(tenantId, expected);
        if (!row) cryptoDetails.push(`${desk.username}: gateway gate row missing`);
      }
      const checkpoint = readDeskCheckpoint(dest, tenantId, desk);
      if (checkpoint && !checkpoint.keysExported) {
        cryptoDetails.push(`${desk.username}: assigned endpoint key export incomplete`);
      }
    }
    gates.push(
      gate(
        "G8",
        "Destination crypto and settings",
        cryptoDetails.length === 0,
        cryptoDetails.length
          ? "crypto/settings failures"
          : "sealed values open, settings slices and gateway states are present",
        cryptoDetails.slice(0, 50),
      ),
    );

    let sqliteOk = false;
    let sqliteSummary = "destination backup failed";
    const provisioningDetails: string[] = [];
    try {
      await dest.backup(copyPath);
      const copy = new Database(copyPath);
      try {
        const fkCount = copy.prepare("PRAGMA foreign_key_check").all().length;
        const integrity = String(
          (copy.prepare("PRAGMA integrity_check").get() as { integrity_check?: string }).integrity_check ?? "",
        );
        const ftsDetails: string[] = [];
        for (const table of FTS_TABLES) {
          if (!tableNames(copy).includes(table)) continue;
          try {
            copy.prepare(`INSERT INTO ${table}(${table}) VALUES('integrity-check')`).run();
          } catch (error) {
            ftsDetails.push(`${table}: ${error instanceof Error ? error.message : "integrity-check failed"}`);
          }
        }
        sqliteOk = fkCount === 0 && integrity === "ok" && ftsDetails.length === 0;
        sqliteSummary = `integrity=${integrity}; foreign-key violations=${fkCount}; fts=${ftsDetails.length ? ftsDetails.join("; ") : "ok"}`;

        const beforeChanges = Number((copy.prepare("SELECT total_changes() AS n").get() as { n: number }).n);
        const orm = drizzle(copy, { schema: portalOwnerSchema });
        for (const desk of desks) {
          const before = Number((copy.prepare("SELECT total_changes() AS n").get() as { n: number }).n);
          await ensurePortalOwner(orm as never, { tenantId, orgId: desk.orgId, userId: desk.userId, role: desk.role });
          const after = Number((copy.prepare("SELECT total_changes() AS n").get() as { n: number }).n);
          if (after !== before)
            provisioningDetails.push(`${desk.username}: ensurePortalOwner changed ${after - before} rows`);
        }
        const afterChanges = Number((copy.prepare("SELECT total_changes() AS n").get() as { n: number }).n);
        if (afterChanges < beforeChanges) provisioningDetails.push("total_changes regressed");
      } finally {
        copy.close();
      }
    } catch (error) {
      sqliteSummary = error instanceof Error ? error.message : "destination verification copy failed";
      provisioningDetails.push(sqliteSummary);
    }
    gates.push(gate("G9", "SQLite and FTS integrity", sqliteOk, sqliteSummary));
    gates.push(
      gate(
        "G10",
        "Portal provisioning no-op",
        provisioningDetails.length === 0,
        provisioningDetails.length
          ? "ensurePortalOwner would change rows"
          : "ensurePortalOwner changes zero rows for every desk",
        provisioningDetails,
      ),
    );

    const auditOk =
      verifyAuditChain(dest).ok && desks.every((desk) => verifyAuditChain(dest, { tenantId, orgId: desk.orgId }).ok);
    gates.push(
      gate(
        "G14",
        "Audit chain",
        auditOk,
        auditOk ? "audit chain verifies globally and per organisation" : "audit chain verification failed",
      ),
    );
    const serialized = JSON.stringify({
      gates,
      tenantId,
      desks: desks.map((desk) => ({ username: desk.username, userId: desk.userId, orgId: desk.orgId })),
    });
    const secretLeak =
      serialized.includes("sk-") ||
      /\$2[aby]\$/.test(serialized) ||
      serialized.includes(options.wrapKey.toString("hex"));
    gates.push(
      gate(
        "G15",
        "Secret-free report",
        !secretLeak,
        secretLeak ? "report contains secret-shaped material" : "report contains no secret-shaped material",
      ),
    );
  } finally {
    dest.close();
    fs.rmSync(copyDir, { recursive: true, force: true });
  }
  return { ok: gates.every((result) => result.ok), gates };
}

export function gateSlot(orgId: string, endpoint?: string | null, keyFingerprint?: string | null): string {
  if (!endpoint) return companyStateKey("gateway_gate", orgId);
  const fpTag = keyFingerprint ? `:${keyFingerprint.replace("sha256:", "")}` : "";
  return companyStateKey("gateway_gate", `${orgId}:ep:${assignedEndpointSlotTag(endpoint)}${fpTag}`);
}

export function foldEditMetrics(lines: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const line of lines) {
    if (!line.trim()) continue;
    const row = JSON.parse(line) as Row;
    const key = `${row.tenantId ?? "none"}:${row.organizationId ?? "none"}:${String(row.op ?? row.event ?? row.kind ?? "metric")}`;
    out[key] = (out[key] ?? 0) + 1;
  }
  return out;
}
