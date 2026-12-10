/**
 * Phase 4 — rotating the key that every tenant's secrets and encrypted stores are sealed under.
 *
 * One wrap key (`AGENTFORGE_SECRETS_KEY`, or `.master-key` on a desk) encrypts every tenant's
 * `settings` payload, the per-session secrets on `auth_sessions` (`refresh_sealed`,
 * `endpoint_key_sealed`, and the `gateway_endpoint_mac` keyed from it), and all at-rest
 * encrypted columns/objects (`messages.content`, `tool_invocations.input/output`,
 * `agent_versions.system_prompt`, `artifacts.body`, `threads.title`, `knowledge_sources.name` on
 * thread cards, `knowledge_graph_nodes.label`, `customer_conversations`, `customer_messages`, and
 * `desk_files` objects) through `packages/core/src/crypto/envelope.ts`.
 *
 * **Decrypt everything before writing anything.** Every sealed payload across every store is opened
 * and re-sealed in memory first, and only if ALL of them opened does anything get written. A key
 * that is wrong for any single row or file therefore costs nothing.
 *
 * **A run that stops while writing is finished by running it again.** The writes go store by store,
 * so a failure partway (a full disk, a busy database) leaves some payloads under the new key and the
 * rest under the old. A payload that already opens with the new key is therefore left as it is: it
 * is already where the rotation would put it, and only a holder of the new key could have sealed it
 * (the envelope is authenticated), so the same command run again re-seals only what is left and
 * needs no journal. A failure after writing began is reported as
 * `WrapKeyRotationError.written`, never as a refusal that wrote nothing.
 *
 * **Verify after writing.** Each stored payload is read back and opened with the new key before the
 * run reports success.
 *
 * Desk file objects in COS (`AGENTFORGE_STORAGE=cos`) are not reachable from this synchronous drill,
 * so a run that finds one refuses before writing rather than strand it under the retired key.
 *
 * What is NOT rotated, and does not need to be: the gate verdict (`gateway_gate`) is plain JSON
 * carrying a key fingerprint, never a key, so no wrap key opens or closes it.
 */
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import {
  decryptJson,
  type EncryptedEnvelope,
  encryptJson,
  isEnvelope,
  isServerMode,
  LOCAL_TENANT_ID,
  objectStorageKind,
  wrappingKeyFromSecret,
} from "@agentforge/core";
import {
  decodeVaultKey,
  hasKeyLikeVariety,
  localDataDir,
  MIN_VAULT_KEY_BYTES,
  sqliteFilePath,
} from "@agentforge/db/vault-key";
import {
  endpointMac,
  endpointMacVerify,
  openEndpointKey,
  openRefresh,
  sealEndpointKey,
  sealRefresh,
} from "./auth/session-secrets";
import { sealDataSourceColumnWithWrapKey, tryOpenDataSourceColumnWithWrapKey } from "./data-sources/crypto";
import { mediaRoot } from "./media-root";
import { resolveInsideTenantRoot, TENANTS_DIR } from "./tenant-paths";
import { openReadOnlySqliteSnapshot } from "./tenant-state-db-readonly";
import {
  registeredTenantStateSql,
  tenantStateBackend,
  type TenantStateBackend,
  type TenantStateSql,
} from "./tenant-state-store";
import { log } from "./log";

/** The sealed refresh tokens on `auth_sessions`, as the rotation reads and rewrites them. */
export interface SealedSessionTokens {
  /** Every live session holding one: its stored id (the digest) and the sealed string. */
  list(): Array<{ readonly id: string; readonly sealed: string }>;
  /** Write `next` only if the row still holds `expected` and is live. Whether it did. */
  replace(id: string, expected: string, next: string): boolean;
  read(id: string): string | null;
}

/** A desk's database: the desktop and webdev never sign in, so there is nothing to carry. */
const NO_SESSION_TOKENS: SealedSessionTokens = {
  list: () => [],
  replace: () => false,
  read: () => null,
};

/** The session tokens over the hosted store's own connection. */
export function sqlSessionTokens(sql: TenantStateSql): SealedSessionTokens {
  return {
    list() {
      const rows = sql
        .prepare(
          "SELECT id, refresh_sealed FROM auth_sessions WHERE refresh_sealed IS NOT NULL AND revoked_at IS NULL ORDER BY id",
        )
        .all() as Array<{ id: string; refresh_sealed: string }>;
      return rows.map((row) => ({ id: row.id, sealed: row.refresh_sealed }));
    },
    replace(id, expected, next) {
      const result = sql
        .prepare(
          "UPDATE auth_sessions SET refresh_sealed = ? WHERE id = ? AND refresh_sealed = ? AND revoked_at IS NULL",
        )
        .run(next, id, expected) as { changes?: number };
      return Number(result.changes ?? 0) === 1;
    },
    read(id) {
      const row = sql.prepare("SELECT refresh_sealed FROM auth_sessions WHERE id = ?").get(id) as
        | { refresh_sealed: string | null }
        | undefined;
      return row?.refresh_sealed ?? null;
    },
  };
}

function defaultSessionTokens(): SealedSessionTokens {
  return isServerMode() ? sqlSessionTokens(registeredTenantStateSql()) : NO_SESSION_TOKENS;
}

/** A live session's assigned endpoint, its MAC, and its sealed bearer key (migration 0025). */
export type SessionEndpointSecrets = {
  readonly endpoint: string | null;
  readonly mac: string | null;
  readonly keySealed: string | null;
};

/** The endpoint MACs and sealed endpoint keys on `auth_sessions`, as the rotation reads and rewrites them. */
export interface SealedSessionEndpoints {
  /** Every live session holding a MAC or a sealed endpoint key. */
  list(): Array<{ readonly id: string } & SessionEndpointSecrets>;
  /** Write `next` only if the row still holds exactly `expected` and is live. Whether it did. */
  replace(id: string, expected: SessionEndpointSecrets, next: Omit<SessionEndpointSecrets, "endpoint">): boolean;
  read(id: string): SessionEndpointSecrets | null;
}

const NO_SESSION_ENDPOINTS: SealedSessionEndpoints = {
  list: () => [],
  replace: () => false,
  read: () => null,
};

/** The session endpoint secrets over the hosted store's own connection. */
export function sqlSessionEndpoints(sql: TenantStateSql): SealedSessionEndpoints {
  type Row = { gateway_endpoint: string | null; gateway_endpoint_mac: string | null; endpoint_key_sealed: string | null };
  const secrets = (row: Row): SessionEndpointSecrets => ({
    endpoint: row.gateway_endpoint,
    mac: row.gateway_endpoint_mac,
    keySealed: row.endpoint_key_sealed,
  });
  return {
    list() {
      const rows = sql
        .prepare(
          `SELECT id, gateway_endpoint, gateway_endpoint_mac, endpoint_key_sealed FROM auth_sessions
           WHERE revoked_at IS NULL AND (gateway_endpoint_mac IS NOT NULL OR endpoint_key_sealed IS NOT NULL)
           ORDER BY id`,
        )
        .all() as Array<Row & { id: string }>;
      return rows.map((row) => ({ id: row.id, ...secrets(row) }));
    },
    replace(id, expected, next) {
      const result = sql
        .prepare(
          `UPDATE auth_sessions SET gateway_endpoint_mac = ?, endpoint_key_sealed = ?
           WHERE id = ? AND revoked_at IS NULL AND gateway_endpoint IS ? AND gateway_endpoint_mac IS ?
             AND endpoint_key_sealed IS ?`,
        )
        .run(next.mac, next.keySealed, id, expected.endpoint, expected.mac, expected.keySealed) as {
        changes?: number;
      };
      return Number(result.changes ?? 0) === 1;
    },
    read(id) {
      const row = sql
        .prepare("SELECT gateway_endpoint, gateway_endpoint_mac, endpoint_key_sealed FROM auth_sessions WHERE id = ?")
        .get(id) as Row | undefined;
      return row ? secrets(row) : null;
    },
  };
}

function defaultSessionEndpoints(): SealedSessionEndpoints {
  return isServerMode() ? sqlSessionEndpoints(registeredTenantStateSql()) : NO_SESSION_ENDPOINTS;
}

/** Synchronous reader/writer for sealed `desk_files` objects stored by `object_key`. */
export interface DeskFileObjects {
  read(objectKey: string): string | null;
  write(objectKey: string, content: string): void;
}

function tenantIdForObjectKey(objectKey: string): string {
  const prefix = `${TENANTS_DIR}/`;
  if (!objectKey.startsWith(prefix)) {
    return LOCAL_TENANT_ID;
  }
  return objectKey.slice(prefix.length).split("/")[0] || LOCAL_TENANT_ID;
}

function localDeskFilePath(objectKey: string): string | null {
  const root = mediaRoot();
  const tenantId = tenantIdForObjectKey(objectKey);
  return resolveInsideTenantRoot(root, tenantId, path.resolve(root, objectKey));
}

const fileDeskFileObjects: DeskFileObjects = {
  read(objectKey) {
    if (objectStorageKind() !== "file") {
      throw new WrapKeyRotationError(
        `desk_files(${objectKey}) is in COS object storage (AGENTFORGE_STORAGE=cos), which this drill cannot ` +
          "re-seal, so NOTHING has been rotated: rotating the rest would strand every desk file under the old key.",
      );
    }
    const target = localDeskFilePath(objectKey);
    if (!target || !existsSync(target)) {
      return null;
    }
    return readFileSync(target, "utf8");
  },
  write(objectKey, content) {
    if (objectStorageKind() !== "file") {
      throw new WrapKeyRotationError(`Cannot synchronously write remote object ${objectKey} during wrap-key rotation.`);
    }
    const target = localDeskFilePath(objectKey);
    if (!target) {
      throw new WrapKeyRotationError(`Invalid desk file object key ${objectKey}.`);
    }
    const temp = `${target}.tmp`;
    writeFileSync(temp, content, "utf8");
    renameSync(temp, target);
  },
};

/** Synchronous lister/reader/writer for sealed delegation session files under `<dataDir>/delegations/`. */
export interface DelegationFiles {
  list(): string[];
  read(filePath: string): string | null;
  write(filePath: string, content: string): void;
}

function walkJsonFiles(dir: string, out: string[]): void {
  if (!existsSync(dir)) {
    return;
  }
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkJsonFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith(".json")) {
      out.push(full);
    }
  }
}

const localDelegationFiles: DelegationFiles = {
  list() {
    const files: string[] = [];
    walkJsonFiles(path.join(localDataDir(), "delegations"), files);
    return files.sort();
  },
  read(filePath) {
    if (!existsSync(filePath)) {
      return null;
    }
    return readFileSync(filePath, "utf8");
  },
  write(filePath, content) {
    const temp = `${filePath}.tmp`;
    writeFileSync(temp, content, { encoding: "utf8", mode: 0o600 });
    renameSync(temp, filePath);
  },
};

/** A session named in a refusal: the first characters of its digest, never the digest, never a token. */
function sessionLabel(id: string): string {
  return `${id.slice(0, 8)}…`;
}

/** The payloads the wrap key seals. The other `TenantStateKey` values hold no secret. */
const SETTINGS_KEY = "settings" as const;
const MODEL_ALLOWLIST_KEY = "model_allowlist" as const;

export type RotateWrapKeyInput = {
  /** The secret the payloads are sealed under today, in the shapes `vault-key.ts` accepts. */
  from: string;
  /** The secret to seal them under. Refused unless it is at least as strong as `from` must be. */
  to: string;
  /** Open and re-seal everything, report, and write nothing. The rehearsal half of the drill. */
  dryRun?: boolean;
  /** Injected by the tests; defaults to the backend this process's mode selects. */
  backend?: TenantStateBackend;
  /** Injected by the tests; defaults to `auth_sessions` in server mode and to nothing on a desk. */
  sessionTokens?: SealedSessionTokens;
  /** Injected by the tests; defaults to `auth_sessions` in server mode and to nothing on a desk. */
  sessionEndpoints?: SealedSessionEndpoints;
  /** Injected by the tests; defaults to `registeredTenantStateSql()` for db backend or local sqlite file when present. */
  sql?: TenantStateSql | null;
  /** Injected by the tests; defaults to the local `mediaRoot()` object tree. */
  deskFiles?: DeskFileObjects;
  /** Injected by the tests; defaults to `<localDataDir()>/delegations` JSON files. */
  delegationFiles?: DelegationFiles;
};

export type EncryptedStoreRotationCounts = {
  messages: number;
  toolInvocations: number;
  agentVersions: number;
  artifacts: number;
  threads: number;
  customerConversations: number;
  customerMessages: number;
  deskFiles: number;
  knowledgeSources: number;
  knowledgeGraphNodes: number;
  knowledgeVectors: number;
  fileProposals: number;
  delegations: number;
  dataSources: number;
  apiJobs: number;
};

export type RotateWrapKeyResult = {
  /** Tenants whose payload was re-sealed, or would have been on a dry run. */
  rotated: string[];
  /** Tenants that hold no sealed payload at all. Reported so a count can be reconciled. */
  skipped: string[];
  /** Session refresh tokens re-sealed, or that would have been on a dry run. */
  sessionTokens: number;
  /** Sessions whose endpoint MAC and sealed endpoint key were re-sealed, or would have been. */
  sessionEndpoints: number;
  /**
   * Session rows the running app replaced or ended between the read and the write. Not written;
   * each of those sessions ends cleanly at its next check under the new key.
   */
  sessionTokensChanged: number;
  /** Counts of rows/objects re-sealed across all additional encrypted stores. */
  encryptedStores: EncryptedStoreRotationCounts;
  /** Payloads found already sealed under the new key, written by an earlier run that stopped. Left as they are. */
  alreadyRotated: number;
  dryRun: boolean;
  backend: "file" | "db";
};

export class WrapKeyRotationError extends Error {
  readonly tenantId: string | null;
  /**
   * True when the run had started writing: the stores may hold both keys until the same command runs
   * again. False for a refusal, which wrote nothing.
   */
  readonly written: boolean;

  constructor(message: string, tenantId: string | null = null, written = false) {
    super(message);
    this.name = "WrapKeyRotationError";
    this.tenantId = tenantId;
    this.written = written;
  }
}

/**
 * The same floor `getLocalVaultKey` enforces in server mode, applied to both keys here.
 */
function assertUsableSecret(secret: string, label: string, requireVariety: boolean): void {
  const bytes = decodeVaultKey(secret);
  if (bytes.length < MIN_VAULT_KEY_BYTES) {
    throw new WrapKeyRotationError(
      `The ${label} wrap key is not a usable key: it must be at least ${MIN_VAULT_KEY_BYTES} random bytes, ` +
        "written as hex or canonical base64 exactly as `openssl rand -hex 32` produces them.",
    );
  }
  if (requireVariety && !hasKeyLikeVariety(bytes)) {
    throw new WrapKeyRotationError(
      `The ${label} wrap key is the right length but is not random: its bytes repeat far more than a ` +
        "generated key's ever would. Generate one with `openssl rand -hex 32`.",
    );
  }
}

type Resealed = { tenantId: string; value: string };
type ResealedColumnUpdate = {
  table: string;
  idColumn: string;
  idValue: string;
  column: string;
  value: string;
};
type ResealedDeskFile = {
  objectKey: string;
  value: string;
};
type ResealedDelegationFile = {
  filePath: string;
  value: string;
};
type DataSourceColumnUpdate = {
  id: string;
  tenantId: string;
  organizationId: string | null;
  column: "config_sealed" | "secret_sealed" | "table_allowlist_sealed";
  value: string;
};

function tableExists(sql: TenantStateSql, name: string): boolean {
  const row = sql.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) as
    | { found: number }
    | undefined;
  return Boolean(row?.found);
}

/** A payload that opens with the new key: an earlier run of this rotation wrote it before it stopped. */
const ALREADY_ROTATED: unique symbol = Symbol("already-rotated");

/**
 * The payload sealed in `envelope`, opened with the old key, or `ALREADY_ROTATED` when only the new
 * key opens it. Throws `refusal()` when neither does.
 */
function openForRotation(
  envelope: EncryptedEnvelope,
  oldKey: Buffer,
  newKey: Buffer,
  refusal: () => WrapKeyRotationError,
): { readonly payload: unknown } | typeof ALREADY_ROTATED {
  try {
    return { payload: decryptJson<unknown>(envelope, oldKey) };
  } catch {
    // Not sealed under the old key; the new key is the only other one allowed.
  }
  try {
    decryptJson<unknown>(envelope, newKey);
    return ALREADY_ROTATED;
  } catch {
    throw refusal();
  }
}

/**
 * Re-seal a single stored string column if it holds an `EncryptedEnvelope`.
 * Legacy plaintext values (non-JSON or JSON without envelope shape) return `null` so they are left intact.
 */
function resealEnvelopeString(
  raw: unknown,
  oldKey: Buffer,
  newKey: Buffer,
  label: string,
  tenantId: string | null = null,
): string | typeof ALREADY_ROTATED | null {
  if (typeof raw !== "string" || raw.length === 0) {
    return null;
  }
  const parsed = safeJson(raw);
  if (!isEnvelope(parsed)) {
    return null;
  }
  const opened = openForRotation(
    parsed,
    oldKey,
    newKey,
    () =>
      new WrapKeyRotationError(
        `${label} does not open with the current wrap key, so NOTHING has been rotated. ` +
          "Check that --from is the key these secrets were sealed with.",
        tenantId,
      ),
  );
  return opened === ALREADY_ROTATED ? ALREADY_ROTATED : JSON.stringify(encryptJson(opened.payload, newKey));
}

/**
 * A live session's endpoint MAC and sealed endpoint key under the new key, or `ALREADY_ROTATED`.
 * A null MAC stays null: it marks an endpoint nobody authenticated, and the rotation must not.
 */
function resealSessionEndpoint(
  id: string,
  row: SessionEndpointSecrets,
  oldKey: Buffer,
  newKey: Buffer,
): Omit<SessionEndpointSecrets, "endpoint"> | typeof ALREADY_ROTATED {
  const refusal = (what: string) =>
    new WrapKeyRotationError(
      `Session ${sessionLabel(id)} holds ${what} that does not open with the current wrap key, so NOTHING has ` +
        "been rotated. Check that --from is the key the app runs under. If it is, that one session cannot be " +
        "carried across: delete its auth_sessions row (that person signs in again) and run the drill again.",
    );
  const { endpoint } = row;
  let { mac, keySealed } = row;
  let resealed = false;
  if (row.mac !== null) {
    if (endpoint && endpointMacVerify(id, endpoint, row.mac, oldKey)) {
      mac = endpointMac(id, endpoint, newKey);
      resealed = true;
    } else if (!endpoint || !endpointMacVerify(id, endpoint, row.mac, newKey)) {
      throw refusal("a gateway endpoint MAC");
    }
  }
  if (row.keySealed !== null) {
    const bearer = endpoint ? openEndpointKey(id, row.keySealed, endpoint, oldKey) : null;
    if (endpoint && bearer !== null) {
      keySealed = sealEndpointKey(id, endpoint, bearer, newKey);
      resealed = true;
    } else if (!endpoint || openEndpointKey(id, row.keySealed, endpoint, newKey) === null) {
      throw refusal("a sealed gateway endpoint key");
    }
  }
  return resealed ? { mac, keySealed } : ALREADY_ROTATED;
}

function sessionEndpointOpensWith(id: string, stored: SessionEndpointSecrets | null, key: Buffer): boolean {
  if (!stored?.endpoint) {
    return false;
  }
  const macOk = stored.mac === null || endpointMacVerify(id, stored.endpoint, stored.mac, key);
  const keyOk = stored.keySealed === null || openEndpointKey(id, stored.keySealed, stored.endpoint, key) !== null;
  return macOk && keyOk;
}

function verifyEnvelopeString(raw: unknown, newKey: Buffer, label: string, tenantId: string | null = null): void {
  if (typeof raw !== "string") {
    throw new WrapKeyRotationError(`${label} did not read back as text after rotation.`, tenantId);
  }
  const parsed = safeJson(raw);
  if (!parsed || !isEnvelope(parsed)) {
    throw new WrapKeyRotationError(`${label} did not read back as a sealed envelope after rotation.`, tenantId);
  }
  try {
    decryptJson<unknown>(parsed, newKey);
  } catch {
    throw new WrapKeyRotationError(`${label} was written but does not open with the new wrap key.`, tenantId);
  }
}

function resolveSqlHandle(
  input: RotateWrapKeyInput,
  backend: TenantStateBackend,
): { sql: TenantStateSql | null; closeOwnedDb: (() => void) | null } {
  if (input.sql !== undefined) {
    return { sql: input.sql, closeOwnedDb: null };
  }
  if (backend.kind === "db") {
    return { sql: registeredTenantStateSql(), closeOwnedDb: null };
  }
  const dbPath = sqliteFilePath();
  if (!existsSync(dbPath)) {
    return { sql: null, closeOwnedDb: null };
  }
  if (input.dryRun) {
    const snapshot = openReadOnlySqliteSnapshot(dbPath);
    return { sql: snapshot.db as unknown as TenantStateSql, closeOwnedDb: snapshot.close };
  }
  const db = new Database(dbPath, { fileMustExist: true, readonly: false });
  return { sql: db as unknown as TenantStateSql, closeOwnedDb: () => db.close() };
}

type SingleColumnTableSpec = {
  table: string;
  column: string;
  countKey: keyof EncryptedStoreRotationCounts;
  where?: string;
};

const SINGLE_COLUMN_TABLES: readonly SingleColumnTableSpec[] = [
  { table: "messages", column: "content", countKey: "messages" },
  { table: "agent_versions", column: "system_prompt", countKey: "agentVersions" },
  { table: "artifacts", column: "body", countKey: "artifacts" },
  { table: "threads", column: "title", countKey: "threads" },
  { table: "knowledge_sources", column: "name", countKey: "knowledgeSources", where: "origin_kind = 'thread'" },
  { table: "knowledge_graph_nodes", column: "label", countKey: "knowledgeGraphNodes" },
  { table: "knowledge_vectors", column: "body", countKey: "knowledgeVectors" },
  { table: "file_proposals", column: "after_body", countKey: "fileProposals" },
  { table: "customer_messages", column: "text", countKey: "customerMessages" },
  { table: "api_jobs", column: "result_sealed", countKey: "apiJobs" },
];

type MultiColumnTableSpec = {
  table: string;
  columns: readonly string[];
  countKey: keyof EncryptedStoreRotationCounts;
};

const MULTI_COLUMN_TABLES: readonly MultiColumnTableSpec[] = [
  { table: "tool_invocations", columns: ["input", "output"], countKey: "toolInvocations" },
  {
    table: "customer_conversations",
    columns: ["contact_name", "last_message_preview"],
    countKey: "customerConversations",
  },
];

/**
 * Re-seal every tenant's settings payload, active session refresh tokens, encrypted DB rows, and
 * desk file objects from one wrap key to another.
 *
 * Throws `WrapKeyRotationError` — before writing anything — if either key is unusable or if any
 * sealed payload opens under neither `from` nor `to`. Any failure once writing has begun is thrown as
 * a `WrapKeyRotationError` with `written` set.
 */
export function rotateWrapKey(input: RotateWrapKeyInput): RotateWrapKeyResult {
  assertUsableSecret(input.from, "current", false);
  assertUsableSecret(input.to, "new", true);
  if (input.from.trim() === input.to.trim()) {
    throw new WrapKeyRotationError("The new wrap key is the same as the current one; there is nothing to rotate.");
  }

  const backend = input.backend ?? tenantStateBackend();
  const oldKey = wrappingKeyFromSecret(input.from.trim());
  const newKey = wrappingKeyFromSecret(input.to.trim());
  const deskFiles = input.deskFiles ?? fileDeskFileObjects;
  const delegationFiles = input.delegationFiles ?? localDelegationFiles;

  const { sql, closeOwnedDb } = resolveSqlHandle(input, backend);

  try {
    const tenants = backend.tenantsWith(SETTINGS_KEY);
    const resealed: Resealed[] = [];
    const skipped: string[] = [];
    let alreadyRotated = 0;

    // Phase one: open everything. Nothing is written in this phase, on purpose.
    for (const tenantId of tenants) {
      const stored = backend.read(tenantId, SETTINGS_KEY);
      if (!stored) {
        skipped.push(tenantId);
        continue;
      }
      let envelope: unknown;
      try {
        envelope = JSON.parse(stored.value);
      } catch (error) {
        throw new WrapKeyRotationError(
          `${backend.describe(tenantId, SETTINGS_KEY)} is not valid JSON, so it cannot be re-sealed: ${detail(error)}`,
          tenantId,
        );
      }
      if (!isEnvelope(envelope)) {
        throw new WrapKeyRotationError(
          `${backend.describe(tenantId, SETTINGS_KEY)} is not a sealed envelope, so it cannot be re-sealed.`,
          tenantId,
        );
      }
      const opened = openForRotation(
        envelope,
        oldKey,
        newKey,
        () =>
          new WrapKeyRotationError(
            `This tenant's settings do not open with the current wrap key, so NOTHING has been rotated. ` +
              "Check that --from is the key these settings were sealed with.",
            tenantId,
          ),
      );
      if (opened === ALREADY_ROTATED) {
        alreadyRotated += 1;
        continue;
      }
      resealed.push({ tenantId, value: `${JSON.stringify(encryptJson(opened.payload, newKey))}\n` });
    }

    const resealedAllowlists: Resealed[] = [];
    for (const tenantId of backend.tenantsWith(MODEL_ALLOWLIST_KEY)) {
      const stored = backend.read(tenantId, MODEL_ALLOWLIST_KEY);
      if (!stored) {
        continue;
      }
      let envelope: unknown;
      try {
        envelope = JSON.parse(stored.value);
      } catch (error) {
        throw new WrapKeyRotationError(
          `${backend.describe(tenantId, MODEL_ALLOWLIST_KEY)} is not valid JSON, so it cannot be re-sealed: ${detail(error)}`,
          tenantId,
        );
      }
      if (!isEnvelope(envelope)) {
        throw new WrapKeyRotationError(
          `${backend.describe(tenantId, MODEL_ALLOWLIST_KEY)} is not a sealed envelope, so it cannot be re-sealed.`,
          tenantId,
        );
      }
      const opened = openForRotation(
        envelope,
        oldKey,
        newKey,
        () =>
          new WrapKeyRotationError(
            `This tenant's model allowlist does not open with the current wrap key, so NOTHING has been rotated. ` +
              "Check that --from is the key it was sealed with.",
            tenantId,
          ),
      );
      if (opened === ALREADY_ROTATED) {
        alreadyRotated += 1;
        continue;
      }
      resealedAllowlists.push({ tenantId, value: `${JSON.stringify(encryptJson(opened.payload, newKey))}\n` });
    }

    const sessionTokens = input.sessionTokens ?? defaultSessionTokens();
    const resealedSessions: Array<{ id: string; expected: string; next: string }> = [];
    for (const { id, sealed } of sessionTokens.list()) {
      const opened = openRefresh(id, sealed, oldKey);
      if (!opened && openRefresh(id, sealed, newKey)) {
        alreadyRotated += 1;
        continue;
      }
      if (!opened) {
        throw new WrapKeyRotationError(
          `Session ${sessionLabel(id)} holds a stored portal token that does not open with the current wrap key, ` +
            "so NOTHING has been rotated. Check that --from is the key the app runs under. If it is, that " +
            "one session cannot be carried across: delete its auth_sessions row (that person signs in again) " +
            "and run the drill again.",
        );
      }
      resealedSessions.push({ id, expected: sealed, next: sealRefresh(id, opened, newKey) });
    }

    const sessionEndpoints = input.sessionEndpoints ?? defaultSessionEndpoints();
    const resealedEndpoints: Array<{
      id: string;
      expected: SessionEndpointSecrets;
      next: Omit<SessionEndpointSecrets, "endpoint">;
    }> = [];
    for (const { id, ...expected } of sessionEndpoints.list()) {
      const next = resealSessionEndpoint(id, expected, oldKey, newKey);
      if (next === ALREADY_ROTATED) {
        alreadyRotated += 1;
        continue;
      }
      resealedEndpoints.push({ id, expected, next });
    }

    const columnUpdates: ResealedColumnUpdate[] = [];
    const dataSourceUpdates: DataSourceColumnUpdate[] = [];
    const resealedDeskFiles: ResealedDeskFile[] = [];
    const resealedDelegationFiles: ResealedDelegationFile[] = [];
    const encryptedStores: EncryptedStoreRotationCounts = {
      messages: 0,
      toolInvocations: 0,
      agentVersions: 0,
      artifacts: 0,
      threads: 0,
      customerConversations: 0,
      customerMessages: 0,
      deskFiles: 0,
      knowledgeSources: 0,
      knowledgeGraphNodes: 0,
      knowledgeVectors: 0,
      fileProposals: 0,
      delegations: 0,
      dataSources: 0,
      apiJobs: 0,
    };
    /** The re-sealed string, or null for a value to leave as it is: plaintext, or already rotated. */
    const reseal = (raw: unknown, label: string): string | null => {
      const next = resealEnvelopeString(raw, oldKey, newKey, label);
      if (next === ALREADY_ROTATED) {
        alreadyRotated += 1;
        return null;
      }
      return next;
    };

    if (sql) {
      for (const spec of SINGLE_COLUMN_TABLES) {
        if (!tableExists(sql, spec.table)) {
          continue;
        }
        const where = spec.where ? ` WHERE ${spec.where}` : "";
        const rows = sql
          .prepare(`SELECT id, ${spec.column} AS val FROM ${spec.table}${where} ORDER BY id`)
          .all() as Array<{ id: string; val: unknown }>;
        for (const row of rows) {
          const next = reseal(row.val, `${spec.table}(${row.id}).${spec.column}`);
          if (next !== null) {
            columnUpdates.push({
              table: spec.table,
              idColumn: "id",
              idValue: row.id,
              column: spec.column,
              value: next,
            });
            encryptedStores[spec.countKey] += 1;
          }
        }
      }

      for (const spec of MULTI_COLUMN_TABLES) {
        if (!tableExists(sql, spec.table)) {
          continue;
        }
        const cols = spec.columns.join(", ");
        const rows = sql.prepare(`SELECT id, ${cols} FROM ${spec.table} ORDER BY id`).all() as Array<
          Record<string, unknown> & { id: string }
        >;
        for (const row of rows) {
          let rowTouched = false;
          for (const col of spec.columns) {
            const next = reseal(row[col], `${spec.table}(${row.id}).${col}`);
            if (next !== null) {
              columnUpdates.push({
                table: spec.table,
                idColumn: "id",
                idValue: row.id,
                column: col,
                value: next,
              });
              rowTouched = true;
            }
          }
          if (rowTouched) {
            encryptedStores[spec.countKey] += 1;
          }
        }
      }

      if (tableExists(sql, "desk_file_versions")) {
        const versionRows = sql
          .prepare("SELECT file_id, version, object_key FROM desk_file_versions ORDER BY file_id, version")
          .all() as Array<{ file_id: string; version: number; object_key: string }>;
        for (const row of versionRows) {
          const rawObj = deskFiles.read(row.object_key);
          if (rawObj === null) {
            continue;
          }
          const parsed = safeJson(rawObj);
          if (!isEnvelope(parsed)) {
            throw new WrapKeyRotationError(
              `desk_files(${row.object_key}) is not a sealed envelope, so it cannot be re-sealed.`,
            );
          }
          const next = reseal(rawObj, `desk_files(${row.object_key})`);
          if (next !== null) {
            resealedDeskFiles.push({ objectKey: row.object_key, value: next });
            encryptedStores.deskFiles += 1;
          }
        }
      }

      if (tableExists(sql, "data_sources")) {
        const dsRows = sql
          .prepare(
            "SELECT id, tenant_id, organization_id, config_sealed, secret_sealed, table_allowlist_sealed FROM data_sources ORDER BY id",
          )
          .all() as Array<{
          id: string;
          tenant_id: string;
          organization_id: string | null;
          config_sealed: string | null;
          secret_sealed: string | null;
          table_allowlist_sealed: string | null;
        }>;
        const dsColumns = ["config_sealed", "secret_sealed", "table_allowlist_sealed"] as const;
        for (const row of dsRows) {
          const ctx = { id: row.id, tenantId: row.tenant_id, organizationId: row.organization_id };
          let rowTouched = false;
          for (const col of dsColumns) {
            const raw = row[col];
            if (typeof raw !== "string" || raw.length === 0) {
              continue;
            }
            const opened = tryOpenDataSourceColumnWithWrapKey(raw, oldKey, ctx, col);
            if (!opened.ok && tryOpenDataSourceColumnWithWrapKey(raw, newKey, ctx, col).ok) {
              alreadyRotated += 1;
              continue;
            }
            if (!opened.ok) {
              throw new WrapKeyRotationError(
                `data_sources(${row.id}).${col} does not open with the current wrap key, so NOTHING has been rotated. ` +
                  "Check that --from is the key these secrets were sealed with.",
                row.tenant_id,
              );
            }
            const next = sealDataSourceColumnWithWrapKey(opened.value, newKey, ctx, col);
            dataSourceUpdates.push({
              id: row.id,
              tenantId: row.tenant_id,
              organizationId: row.organization_id,
              column: col,
              value: next,
            });
            rowTouched = true;
          }
          if (rowTouched) {
            encryptedStores.dataSources += 1;
          }
        }
      }
    }

    for (const filePath of delegationFiles.list()) {
      const raw = delegationFiles.read(filePath);
      if (raw === null || raw.trim().length === 0) {
        continue;
      }
      const next = reseal(raw, `delegations(${filePath})`);
      if (next !== null) {
        resealedDelegationFiles.push({ filePath, value: next });
        encryptedStores.delegations += 1;
      }
    }

    const rotated = resealed.map((entry) => entry.tenantId);
    if (input.dryRun) {
      log.info("wrap_key_rotation_dry_run", {
        backend: backend.kind,
        rotated: rotated.length,
        skipped: skipped.length,
        resealedSignIns: resealedSessions.length,
        resealedEndpoints: resealedEndpoints.length,
        alreadyRotated,
        encryptedStores,
      });
      return {
        rotated,
        skipped,
        sessionTokens: resealedSessions.length,
        sessionEndpoints: resealedEndpoints.length,
        sessionTokensChanged: 0,
        encryptedStores,
        alreadyRotated,
        dryRun: true,
        backend: backend.kind,
      };
    }

    /** Phase two: write, then prove every write can be opened with the new key. */
    const writeAndVerify = (): { sessions: number; endpoints: number; changed: number } => {
      for (const entry of resealed) {
        backend.write(entry.tenantId, SETTINGS_KEY, entry.value);
      }
      for (const entry of resealedAllowlists) {
        backend.write(entry.tenantId, MODEL_ALLOWLIST_KEY, entry.value);
      }
      const writtenSessions = resealedSessions.filter((entry) =>
        sessionTokens.replace(entry.id, entry.expected, entry.next),
      );
      const writtenEndpoints = resealedEndpoints.filter((entry) =>
        sessionEndpoints.replace(entry.id, entry.expected, entry.next),
      );
      if (sql && (columnUpdates.length > 0 || dataSourceUpdates.length > 0)) {
        sql.prepare("BEGIN IMMEDIATE").run();
        try {
          for (const update of columnUpdates) {
            sql
              .prepare(`UPDATE ${update.table} SET ${update.column} = ? WHERE ${update.idColumn} = ?`)
              .run(update.value, update.idValue);
          }
          for (const update of dataSourceUpdates) {
            sql.prepare(`UPDATE data_sources SET ${update.column} = ? WHERE id = ?`).run(update.value, update.id);
          }
          sql.prepare("COMMIT").run();
        } catch (error) {
          try {
            sql.prepare("ROLLBACK").run();
          } catch {
            // Ignore rollback failure when already rolled back.
          }
          throw error;
        }
      }
      for (const file of resealedDeskFiles) {
        deskFiles.write(file.objectKey, file.value);
      }
      for (const file of resealedDelegationFiles) {
        delegationFiles.write(file.filePath, file.value);
      }

      // Read-back verification across ALL stores.
      for (const entry of writtenSessions) {
        const stored = sessionTokens.read(entry.id);
        if (stored === null || !openRefresh(entry.id, stored, newKey)) {
          throw new WrapKeyRotationError(
            `Session ${sessionLabel(entry.id)}'s stored portal token was written but does not open with the new wrap key.`,
          );
        }
      }
      for (const entry of writtenEndpoints) {
        if (!sessionEndpointOpensWith(entry.id, sessionEndpoints.read(entry.id), newKey)) {
          throw new WrapKeyRotationError(
            `Session ${sessionLabel(entry.id)}'s gateway endpoint secrets were written but do not open with the new wrap key.`,
          );
        }
      }
      const changed =
        resealedSessions.length - writtenSessions.length + (resealedEndpoints.length - writtenEndpoints.length);
      for (const entry of resealed) {
        const stored = backend.read(entry.tenantId, SETTINGS_KEY);
        const parsed: unknown = stored ? safeJson(stored.value) : null;
        if (!parsed || !isEnvelope(parsed)) {
          throw new WrapKeyRotationError(
            `${backend.describe(entry.tenantId, SETTINGS_KEY)} did not read back as a sealed envelope after rotation.`,
            entry.tenantId,
          );
        }
        try {
          decryptJson<unknown>(parsed, newKey);
        } catch {
          throw new WrapKeyRotationError(
            `${backend.describe(entry.tenantId, SETTINGS_KEY)} was written but does not open with the new wrap key.`,
            entry.tenantId,
          );
        }
      }
      for (const entry of resealedAllowlists) {
        const stored = backend.read(entry.tenantId, MODEL_ALLOWLIST_KEY);
        const parsed: unknown = stored ? safeJson(stored.value) : null;
        if (!parsed || !isEnvelope(parsed)) {
          throw new WrapKeyRotationError(
            `${backend.describe(entry.tenantId, MODEL_ALLOWLIST_KEY)} did not read back as a sealed envelope after rotation.`,
            entry.tenantId,
          );
        }
        try {
          decryptJson<unknown>(parsed, newKey);
        } catch {
          throw new WrapKeyRotationError(
            `${backend.describe(entry.tenantId, MODEL_ALLOWLIST_KEY)} was written but does not open with the new wrap key.`,
            entry.tenantId,
          );
        }
      }
      if (sql) {
        for (const update of columnUpdates) {
          const row = sql
            .prepare(`SELECT ${update.column} AS val FROM ${update.table} WHERE ${update.idColumn} = ?`)
            .get(update.idValue) as { val: unknown } | undefined;
          verifyEnvelopeString(row?.val, newKey, `${update.table}(${update.idValue}).${update.column}`);
        }
        for (const update of dataSourceUpdates) {
          const row = sql.prepare(`SELECT ${update.column} AS val FROM data_sources WHERE id = ?`).get(update.id) as
            | { val: unknown }
            | undefined;
          const ok =
            typeof row?.val === "string" &&
            tryOpenDataSourceColumnWithWrapKey(
              row.val,
              newKey,
              { id: update.id, tenantId: update.tenantId, organizationId: update.organizationId },
              update.column,
            ).ok;
          if (!ok) {
            throw new WrapKeyRotationError(
              `data_sources(${update.id}).${update.column} was written but does not open with the new wrap key.`,
              update.tenantId,
            );
          }
        }
      }
      for (const file of resealedDeskFiles) {
        const stored = deskFiles.read(file.objectKey);
        verifyEnvelopeString(stored, newKey, `desk_files(${file.objectKey})`);
      }
      for (const file of resealedDelegationFiles) {
        const stored = delegationFiles.read(file.filePath);
        verifyEnvelopeString(stored, newKey, `delegations(${file.filePath})`);
      }
      return { sessions: writtenSessions.length, endpoints: writtenEndpoints.length, changed };
    };

    let written: { sessions: number; endpoints: number; changed: number };
    try {
      written = writeAndVerify();
    } catch (error) {
      throw new WrapKeyRotationError(
        `The rotation stopped after it had started writing (${detail(error)}). Some payloads may now be sealed ` +
          "under the new key and the rest under the old one. Fix the cause, then run the same command " +
          "again, with the same --from and --to: it re-seals what is left and leaves what is done. Do not start " +
          "the app until a run finishes.",
        error instanceof WrapKeyRotationError ? error.tenantId : null,
        true,
      );
    }

    log.info("wrap_key_rotated", {
      backend: backend.kind,
      rotated: rotated.length,
      skipped: skipped.length,
      resealedSignIns: written.sessions,
      resealedEndpoints: written.endpoints,
      changedSignIns: written.changed,
      alreadyRotated,
      encryptedStores,
    });
    return {
      rotated,
      skipped,
      sessionTokens: written.sessions,
      sessionEndpoints: written.endpoints,
      sessionTokensChanged: written.changed,
      encryptedStores,
      alreadyRotated,
      dryRun: false,
      backend: backend.kind,
    };
  } finally {
    closeOwnedDb?.();
  }
}

function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function detail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
