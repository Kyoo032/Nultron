import { CHAT_DOCUMENT_DESK_DIR } from "@agentforge/core/chat-documents";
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

export function rewritePrivateUploadPath(logicalPath: string, userId: string): string {
  const legacyPrefix = `${CHAT_DOCUMENT_DESK_DIR}/${privateFolderFor("local-owner")}`;
  const targetPrefix = `${CHAT_DOCUMENT_DESK_DIR}/${privateFolderFor(userId)}`;
  if (logicalPath === legacyPrefix) return targetPrefix;
  if (logicalPath.startsWith(`${legacyPrefix}/`)) return `${targetPrefix}${logicalPath.slice(legacyPrefix.length)}`;
  return logicalPath;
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
