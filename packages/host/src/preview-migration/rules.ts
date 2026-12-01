import { createHash } from "node:crypto";
import { CHAT_DOCUMENT_DESK_DIR, isHostNoteLine } from "@agentforge/core/chat-documents";
import { isFileRefusal, MAX_PATH_CHARS, MAX_SEGMENT_CHARS, parseDeskPath } from "@agentforge/core/tools/files";
import { privateFolderFor } from "../desk-files/private-uploads";

export const IDENTITY_TABLES = [
  "tenants",
  "user",
  "organizations",
  "organization_members",
  "workspaces",
  "workspace_members",
] as const;

export const CONTENT_TABLES = [
  "tools",
  "agents",
  "agent_versions",
  "agent_tool_bindings",
  "agent_tool_allowlist",
  "agent_api_keys",
  "threads",
  "messages",
  "runs",
  "tool_invocations",
  "artifacts",
  "media",
  "datasets",
  "edit_projects",
  "edit_ops",
  "edit_snapshots",
  "edit_jobs",
  "edit_cards",
  "edit_unplaced",
  "desk_files",
  "desk_file_versions",
  "file_proposals",
  "knowledge_soul",
  "knowledge_memories",
  "knowledge_sources",
  "knowledge_workspace_backend",
  "knowledge_backend_outbox",
  "knowledge_settings",
  "knowledge_vectors",
  "knowledge_retrievals",
  "knowledge_graph_nodes",
  "knowledge_graph_edges",
  "knowledge_verify",
  "knowledge_maps",
  "tenant_usage",
  "channel_endpoints",
  "customer_conversations",
  "customer_messages",
  "email_channels",
  "email_sender_allowlist",
  "email_inbound_seen",
  "email_threads",
  "data_sources",
  "data_source_sync_runs",
  "destination_allowlist",
  "api_jobs",
] as const;

export const FTS_TABLES = ["knowledge_chunks", "market_news_fts"] as const;
export const FTS_SHADOW_TABLES = FTS_TABLES.flatMap((table) => [
  `${table}_config`,
  `${table}_content`,
  `${table}_data`,
  `${table}_docsize`,
  `${table}_idx`,
]) as readonly string[];
export const AUDIT_TABLE = "audit_events";
export const SHARED_CACHE_TABLES = ["market_cache"] as const;
export const HOSTED_ONLY_TABLES = [
  "auth_sessions",
  "tenant_state",
  "tenant_plan",
  "tenant_seat",
  "tenant_storage",
  "tenant_reset_audit",
  "billing_events",
  "audit_checkpoints",
] as const;
export const SYSTEM_SKIP_TABLES = ["__drizzle_migrations", "audit_purge_window"] as const;

export const SQLITE_FILES = new Set(["agentforge.sqlite", "agentforge.sqlite-wal", "agentforge.sqlite-shm"]);
export const IGNORED_FILES = new Set([
  "models-cache.json",
  "models-dev-cache.json",
  "models-dev-cache.meta.json",
  "workspace-id.txt",
  ".master-key",
]);
export const COPY_PREFIXES = [
  ["media/", "media/tenants/"],
  ["datasets/", "datasets/tenants/"],
  ["edit/", "tenants/"],
  ["knowledge/", "tenants/"],
  ["meetings/", "meetings/tenants/"],
  ["legal/", "legal/tenants/"],
] as const;

export const TENANT_ID_TABLES = new Set([
  "agent_api_keys",
  "api_jobs",
  "data_source_sync_runs",
  "data_sources",
  "tenant_usage",
]);
export const USER_ID_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  agents: ["created_by_user_id"],
  threads: ["user_id"],
  media: ["user_id"],
  tenant_usage: ["user_id"],
  desk_file_versions: ["author_id"],
  email_sender_allowlist: ["user_id"],
  agent_api_keys: ["created_by"],
  data_sources: ["created_by"],
  edit_ops: ["actor"],
};
export const PATH_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  media: ["storage_path"],
  datasets: ["storage_path"],
  desk_file_versions: ["object_key"],
};

export const PRIVATE_UPLOAD_PATH_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  desk_files: ["path"],
  file_proposals: ["path"],
};

const SAVED_NOTE_RE =
  /^(\[Saved on this desk as )(.+?)(\. Use read_file, search_files or run_code to work with all of it\..*\])$/;
const FIGURES_NOTE_RE =
  /^(\[Figures kept: )(.+?)(\. To answer a question about these figures, call finance_task with this path as file\.\])$/;
const CUT_NOTE_RE = /^(\[Cut: .*? The rest is in )(.+?)(\.\])$/;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function shortenPrivateUploadPath(logicalPath: string, targetPrefix: string, rest: string): string {
  const hash = createHash("sha256").update(logicalPath, "utf8").digest("hex").slice(0, 12);
  const segments = rest.split("/");
  const fileName = segments.at(-1) ?? "";
  const dirSegments = segments.slice(0, -1);
  let ext = "";
  if (fileName.toLowerCase().endsWith(".figures.json")) {
    ext = fileName.slice(-".figures.json".length);
  } else {
    const dot = fileName.lastIndexOf(".");
    if (dot > 0 && fileName.length - dot <= 8) {
      ext = fileName.slice(dot);
    }
  }
  const stem = ext ? fileName.slice(0, -ext.length) : fileName;
  const suffix = `-${hash}${ext}`;
  const maxRestLen = MAX_PATH_CHARS - targetPrefix.length - 1;
  const makeFile = (budget: number): string => {
    const cappedBudget = Math.min(budget, MAX_SEGMENT_CHARS);
    const stemRoom = cappedBudget - suffix.length;
    if (stemRoom <= 0) {
      return `f${suffix}`;
    }
    const trimmed = stem.slice(0, stemRoom).replace(/[. ]+$/, "");
    return trimmed.length > 0 ? `${trimmed}${suffix}` : `f${suffix}`;
  };
  for (let keepDirs = dirSegments.length; keepDirs >= 0; keepDirs -= 1) {
    const dirPrefix = keepDirs > 0 ? `${dirSegments.slice(0, keepDirs).join("/")}/` : "";
    const fileBudget = maxRestLen - dirPrefix.length;
    if (fileBudget >= suffix.length + 1) {
      const candidate = `${targetPrefix}/${dirPrefix}${makeFile(fileBudget)}`;
      if (!isFileRefusal(parseDeskPath(candidate))) {
        return candidate;
      }
    }
  }
  return `${targetPrefix}/f${suffix}`;
}

export function rewritePrivateUploadPath(logicalPath: string, userId: string): string {
  const legacyPrefix = `${CHAT_DOCUMENT_DESK_DIR}/${privateFolderFor("local-owner")}`;
  const targetPrefix = `${CHAT_DOCUMENT_DESK_DIR}/${privateFolderFor(userId)}`;
  if (logicalPath !== legacyPrefix && !logicalPath.startsWith(`${legacyPrefix}/`)) {
    return logicalPath;
  }
  const sourceParsed = parseDeskPath(logicalPath);
  if (isFileRefusal(sourceParsed)) {
    throw new Error(`invalid source private upload path: ${sourceParsed.message}`);
  }
  if (logicalPath === legacyPrefix) {
    const rootParsed = parseDeskPath(targetPrefix);
    if (isFileRefusal(rootParsed)) {
      throw new Error(`invalid rewritten private upload root: ${rootParsed.message}`);
    }
    return rootParsed;
  }
  const rest = logicalPath.slice(legacyPrefix.length + 1);
  const direct = `${targetPrefix}/${rest}`;
  const directParsed = parseDeskPath(direct);
  if (!isFileRefusal(directParsed)) {
    return directParsed;
  }
  if (direct.length <= MAX_PATH_CHARS) {
    throw new Error(`invalid rewritten private upload path: ${directParsed.message}`);
  }
  const shortened = shortenPrivateUploadPath(logicalPath, targetPrefix, rest);
  const shortenedParsed = parseDeskPath(shortened);
  if (isFileRefusal(shortenedParsed)) {
    throw new Error(`shortened private upload path failed validation: ${shortenedParsed.message}`);
  }
  return shortenedParsed;
}

export function rewriteHostNoteLine(line: string, userId: string): string {
  const hasCr = line.endsWith("\r");
  const clean = hasCr ? line.slice(0, -1) : line;
  if (!isHostNoteLine(clean)) {
    return line;
  }
  const legacyPrefix = `${CHAT_DOCUMENT_DESK_DIR}/${privateFolderFor("local-owner")}`;
  if (!clean.includes(legacyPrefix)) {
    return line;
  }
  let rewritten: string | null = null;
  for (const pattern of [SAVED_NOTE_RE, FIGURES_NOTE_RE, CUT_NOTE_RE]) {
    const match = pattern.exec(clean);
    if (match) {
      const nextPath = rewritePrivateUploadPath(match[2], userId);
      rewritten = `${match[1]}${nextPath}${match[3]}`;
      break;
    }
  }
  if (rewritten === null) {
    const fallbackRe = new RegExp(
      `(${escapeRegExp(legacyPrefix)}(?:/[^\\]<>:"|?*\\r\\n]*?))(?=\\.(?:\\s|\\])|\\]|$)`,
      "g",
    );
    rewritten = clean.replace(fallbackRe, (found) => rewritePrivateUploadPath(found, userId));
  }
  return hasCr ? `${rewritten}\r` : rewritten;
}

export function rewriteMessageTextHostNotes(
  text: string,
  userId: string,
): { readonly text: string; readonly changed: boolean } {
  const legacyPrefix = `${CHAT_DOCUMENT_DESK_DIR}/${privateFolderFor("local-owner")}`;
  if (!text.includes(legacyPrefix)) {
    return { text, changed: false };
  }
  const lines = text.split("\n");
  let changed = false;
  const nextLines = lines.map((line) => {
    const next = rewriteHostNoteLine(line, userId);
    if (next !== line) changed = true;
    return next;
  });
  return changed ? { text: nextLines.join("\n"), changed: true } : { text, changed: false };
}

export function rewriteMessageContentValue(
  value: unknown,
  userId: string,
): { readonly value: unknown; readonly changed: boolean } {
  if (typeof value === "string") {
    const rewritten = rewriteMessageTextHostNotes(value, userId);
    return rewritten.changed ? { value: rewritten.text, changed: true } : { value, changed: false };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((part) => {
      if (part && typeof part === "object" && !Array.isArray(part)) {
        const rec = part as Record<string, unknown>;
        if (rec.type === "text" && typeof rec.text === "string") {
          const rewritten = rewriteMessageTextHostNotes(rec.text, userId);
          if (rewritten.changed) {
            changed = true;
            return { ...rec, text: rewritten.text };
          }
        }
      }
      return part;
    });
    return changed ? { value: next, changed: true } : { value, changed: false };
  }
  return { value, changed: false };
}

export function hasLegacyHostNotePath(value: unknown): boolean {
  const legacyPrefix = `${CHAT_DOCUMENT_DESK_DIR}/${privateFolderFor("local-owner")}`;
  const checkText = (text: string): boolean =>
    text.includes(legacyPrefix) &&
    text
      .split("\n")
      .some((raw) => {
        const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
        return isHostNoteLine(line) && line.includes(legacyPrefix);
      });
  if (typeof value === "string") {
    return checkText(value);
  }
  if (Array.isArray(value)) {
    return value.some((part) => {
      if (part && typeof part === "object" && !Array.isArray(part)) {
        const rec = part as Record<string, unknown>;
        return rec.type === "text" && typeof rec.text === "string" && checkText(rec.text);
      }
      return false;
    });
  }
  return false;
}
export const EDIT_JSON_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  edit_projects: ["review_json"],
  edit_ops: ["payload_json", "inverse_json"],
  edit_snapshots: ["doc_json"],
  edit_jobs: ["request_json"],
  edit_cards: ["thumbs_json"],
};

export function rewriteStoragePaths(value: unknown, tenantPrefix: string): unknown {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => rewriteStoragePaths(entry, tenantPrefix));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] =
        key === "storagePath" && typeof entry === "string" && !entry.startsWith("/") && !entry.startsWith("tenants/")
          ? `${tenantPrefix}${entry}`
          : rewriteStoragePaths(entry, tenantPrefix);
    }
    return out;
  }
  return value;
}
