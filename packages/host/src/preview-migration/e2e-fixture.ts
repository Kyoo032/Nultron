import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { encryptJson, keyFingerprintOrNull, sealPayload, wrappingKeyFromSecret } from "@agentforge/core";
import { ensureSchema } from "@agentforge/db";
import { appendAuditEvent } from "../audit/store";
import { TENANT_STATE_FILENAMES } from "../tenant-state-store";
import { PREVIEW_MIGRATION_NAMESPACE, deterministicUuid, type DeskSourceSpec, type MigrationManifest } from "./types";

export const E2E_WRAP_SECRET = "7f3a91c5e08b42d6a1f09c834e65bd27ca931f08e2b4765d90a4c1e8f6b3d209";
export const E2E_PUSAT_ENDPOINT = "https://www.pusattokenai.com/v1";
export const E2E_PUSAT_KEY = "sk-pusat-test-key-not-real";
export const E2E_TOKO_KEY = "sk-toko-test-key-not-real";

const wrapKey = wrappingKeyFromSecret(E2E_WRAP_SECRET);
const PUSAT_ENDPOINT = E2E_PUSAT_ENDPOINT;
const PUSAT_KEY = E2E_PUSAT_KEY;
const TOKO_KEY = E2E_TOKO_KEY;

type Row = Record<string, unknown>;
let root = "";

function temp(name: string): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function put(db: Database.Database, table: string, row: Row): void {
  const keys = Object.keys(row);
  db.prepare(
    `INSERT OR REPLACE INTO "${table}" (${keys.map((k) => `"${k}"`).join(",")}) VALUES (${keys.map(() => "?").join(",")})`,
  ).run(...keys.map((k) => row[k]));
}

function writeSettings(
  dir: string,
  workspaceId: string,
  key: string | null,
  locale = "id",
  extraWorkspaceId?: string,
): void {
  const slice: Row = { guideCompleted: true };
  if (key) slice.openaiApiKey = key;
  if (key === PUSAT_KEY) slice.openaiBaseUrl = PUSAT_ENDPOINT;
  fs.writeFileSync(
    path.join(dir, TENANT_STATE_FILENAMES.settings),
    `${JSON.stringify(encryptJson({ version: 2, locale, users: { "local-owner": { locale } }, workspaces: { [workspaceId]: slice, ...(extraWorkspaceId ? { [extraWorkspaceId]: { guideCompleted: true } } : {}) } }, wrapKey))}\n`,
  );
}

function makeDesk(
  spec: Omit<DeskSourceSpec, "dataDir"> & { kind: "owner" | "edit" | "pusat" | "empty" },
): DeskSourceSpec {
  const dataDir = temp(`src-${spec.username}`);
  const dbPath = path.join(dataDir, "agentforge.sqlite");
  const db = new Database(dbPath);
  ensureSchema(db);
  const orgId = deterministicUuid(PREVIEW_MIGRATION_NAMESPACE, `org:nultron-preview-e2e:${spec.username}`);
  const ws = `${spec.username}-ws`;
  const now = 1_700_000_000_000;
  put(db, "tenants", { id: "local-tenant", slug: "local", name: "Local", status: "active", created_at: now });
  put(db, "user", {
    id: "local-owner",
    name: spec.username,
    email: "local@agentforge.local",
    email_verified: 0,
    created_at: now,
    updated_at: now,
  });
  put(db, "organizations", {
    id: orgId,
    name: `${spec.username} org`,
    slug: "personal",
    industry_pack: "generic",
    created_at: now,
    tenant_id: "local-tenant",
  });
  put(db, "organization_members", {
    id: `${spec.username}-member`,
    organization_id: orgId,
    user_id: "local-owner",
    role: "owner",
  });
  put(db, "workspaces", {
    id: ws,
    organization_id: orgId,
    name: "Default",
    slug: "home",
    created_at: now,
    product_modes: JSON.stringify(["chat"]),
    template_pack: null,
  });
  put(db, "workspace_members", {
    id: `${spec.username}-wsm`,
    workspace_id: ws,
    organization_id: orgId,
    user_id: "local-owner",
    role: "owner",
  });
  if (spec.kind === "owner") {
    put(db, "workspaces", {
      id: `${spec.username}-ws2`,
      organization_id: orgId,
      name: "Research",
      slug: "research",
      created_at: now,
      product_modes: JSON.stringify(["chat", "research"]),
      template_pack: null,
    });
    put(db, "workspace_members", {
      id: `${spec.username}-wsm2`,
      workspace_id: `${spec.username}-ws2`,
      organization_id: orgId,
      user_id: "local-owner",
      role: "owner",
    });
  }
  if (spec.kind !== "empty") {
    put(db, "agents", {
      id: `${spec.username}-agent`,
      organization_id: orgId,
      workspace_id: ws,
      name: "Agent",
      slug: "agent",
      description: "",
      visibility: "private",
      created_by_user_id: "local-owner",
      created_at: now,
      updated_at: now,
    });
    put(db, "agent_versions", {
      id: `${spec.username}-av`,
      agent_id: `${spec.username}-agent`,
      organization_id: orgId,
      version: 1,
      system_prompt: JSON.stringify(sealPayload("secret prompt", wrapKey)),
      model: "model",
      input_modalities: JSON.stringify(["text"]),
      config: "{}",
      created_at: now,
    });
    db.prepare("UPDATE agents SET current_version_id=? WHERE id=?").run(
      `${spec.username}-av`,
      `${spec.username}-agent`,
    );
    put(db, "threads", {
      id: `${spec.username}-thread`,
      organization_id: orgId,
      workspace_id: ws,
      agent_id: `${spec.username}-agent`,
      user_id: "local-owner",
      title: JSON.stringify(sealPayload("Thread", wrapKey)),
      created_at: now,
    });
    put(db, "messages", {
      id: `${spec.username}-message`,
      organization_id: orgId,
      thread_id: `${spec.username}-thread`,
      role: "user",
      content: JSON.stringify(sealPayload("hello", wrapKey)),
      created_at: now,
    });
    put(db, "knowledge_sources", {
      id: `${spec.username}-kb`,
      workspace_id: ws,
      name: "KB",
      type: "text",
      status: "Indexed",
      chunks: 1,
      created_at: now,
    });
    db.prepare("INSERT INTO knowledge_chunks (source_id, workspace_id, body) VALUES (?,?,?)").run(
      `${spec.username}-kb`,
      ws,
      "body",
    );
    put(db, "runs", {
      id: `${spec.username}-run`,
      organization_id: orgId,
      thread_id: `${spec.username}-thread`,
      agent_version_id: `${spec.username}-av`,
      modality: "text",
      status: "complete",
      usage: "{}",
      started_at: now,
      finished_at: now + 1,
    });
    put(db, "tool_invocations", {
      id: `${spec.username}-tool`,
      organization_id: orgId,
      run_id: `${spec.username}-run`,
      tool_key: "echo",
      input: JSON.stringify(sealPayload("input", wrapKey)),
      output: JSON.stringify(sealPayload("output", wrapKey)),
      status: "ok",
    });
    put(db, "knowledge_vectors", {
      id: `${spec.username}-vector`,
      workspace_id: ws,
      source_id: `${spec.username}-kb`,
      chunk_index: 0,
      body: JSON.stringify(sealPayload("body", wrapKey)),
      embedding: JSON.stringify([0.1]),
      model: "embedding",
      created_at: now,
    });
    put(db, "knowledge_graph_nodes", {
      id: `${spec.username}-kb`,
      workspace_id: ws,
      kind: "source",
      label: JSON.stringify(sealPayload("Node", wrapKey)),
      payload: "{}",
      updated_at: now,
    });
    put(db, "knowledge_graph_edges", {
      workspace_id: ws,
      from_id: `${spec.username}-kb`,
      to_id: `${spec.username}-kb`,
      kind: "related",
      weight: 1,
      updated_at: now,
    });
    put(db, "artifacts", {
      id: `${spec.username}-artifact`,
      workspace_id: ws,
      mode: "documents",
      kind: "document",
      title: "Artifact",
      mime: "text/markdown",
      body: JSON.stringify(sealPayload("artifact body", wrapKey)),
      meta: "{}",
      size_bytes: 10,
      created_at: now,
      updated_at: now,
    });
    put(db, "tenant_usage", {
      id: `${spec.username}-usage`,
      tenant_id: "local-tenant",
      organization_id: orgId,
      workspace_id: ws,
      user_id: "local-owner",
      mode: "chat",
      model: "model",
      unit: "tokens",
      quantity: 1,
      input_tokens: 1,
      output_tokens: 1,
      cost_usd_micros: 1,
      run_id: `${spec.username}-run`,
      at: now,
      billing_period_start: now,
    });
    appendAuditEvent(db, {
      tenantId: "local-tenant",
      orgId,
      at: now,
      actorKind: "user",
      actorId: "local-owner",
      event: "auth.sign_in",
      outcome: "ok",
    });
  }
  if (spec.kind === "owner" || spec.kind === "pusat" || spec.kind === "edit") {
    const bytes = Buffer.from(`${spec.username} image bytes`);
    const rel = `${orgId}/image.png`;
    fs.mkdirSync(path.join(dataDir, "media", orgId), { recursive: true });
    fs.writeFileSync(path.join(dataDir, "media", rel), bytes);
    put(db, "media", {
      id: `${spec.username}-media`,
      organization_id: orgId,
      user_id: "local-owner",
      kind: "image",
      mime: "image/png",
      size_bytes: bytes.length,
      storage_path: rel,
      url: "",
      created_at: now,
    });
    fs.writeFileSync(
      path.join(dataDir, "media", "studio-meta.json"),
      JSON.stringify({ [`${spec.username}-media`]: { prompt: "image" } }),
    );
  }
  if (spec.kind === "edit") {
    const csv = "a,b\n1,2\n";
    const datasetRel = `${ws}/dataset.csv`;
    fs.mkdirSync(path.join(dataDir, "datasets", ws), { recursive: true });
    fs.writeFileSync(path.join(dataDir, "datasets", datasetRel), csv);
    put(db, "datasets", {
      id: `${spec.username}-dataset`,
      workspace_id: ws,
      name: "Dataset",
      filename: "dataset.csv",
      rows: 1,
      cols: 2,
      columns: JSON.stringify(["a", "b"]),
      storage_path: datasetRel,
      size_bytes: csv.length,
      created_at: now,
    });
    const objectRel = "desk-files/object.bin";
    fs.mkdirSync(path.join(dataDir, "media", "desk-files"), { recursive: true });
    fs.writeFileSync(path.join(dataDir, "media", objectRel), JSON.stringify(sealPayload("file", wrapKey)));
    const fileSha256 = createHash("sha256").update("file").digest("hex");
    put(db, "desk_files", {
      id: `${spec.username}-file`,
      workspace_id: ws,
      path: "note.txt",
      head_version: 1,
      bytes: 4,
      mime: "text/plain",
      sha256: fileSha256,
      created_at: now,
      updated_at: now,
    });
    put(db, "desk_file_versions", {
      file_id: `${spec.username}-file`,
      version: 1,
      object_key: objectRel,
      bytes: 4,
      sha256: fileSha256,
      author_kind: "user",
      author_id: "local-owner",
      mode: "write",
      created_at: now,
    });
    const privateObjectRel = "desk-files/private-object.bin";
    const privateText = "private upload";
    fs.writeFileSync(path.join(dataDir, "media", privateObjectRel), JSON.stringify(sealPayload(privateText, wrapKey)));
    const privateSha256 = createHash("sha256").update(privateText).digest("hex");
    put(db, "desk_files", {
      id: `${spec.username}-private-file`,
      workspace_id: ws,
      path: "uploads/~local-owner/chat-upload.md",
      head_version: 1,
      bytes: privateText.length,
      mime: "text/markdown",
      sha256: privateSha256,
      created_at: now,
      updated_at: now,
    });
    put(db, "desk_file_versions", {
      file_id: `${spec.username}-private-file`,
      version: 1,
      object_key: privateObjectRel,
      bytes: privateText.length,
      sha256: privateSha256,
      author_kind: "user",
      author_id: "local-owner",
      mode: "write",
      created_at: now,
    });
    put(db, "file_proposals", {
      id: `${spec.username}-private-proposal`,
      workspace_id: ws,
      run_id: `${spec.username}-run`,
      path: "uploads/~local-owner/chat-upload.md",
      kind: "write",
      before_sha256: null,
      after_body: JSON.stringify(sealPayload(privateText, wrapKey)),
      status: "applied",
      created_at: now,
      decided_at: now,
    });
    put(db, "edit_projects", {
      id: `${spec.username}-edit`,
      organization_id: orgId,
      workspace_id: ws,
      name: "Edit",
      fps: 30,
      width: 1920,
      height: 1080,
      seq: 0,
      review_json: JSON.stringify({ storagePath: `${ws}/clip.mp4` }),
      created_at: now,
      updated_at: now,
    });
    put(db, "edit_snapshots", {
      id: `${spec.username}-snapshot`,
      project_id: `${spec.username}-edit`,
      up_to_seq: 0,
      doc_json: JSON.stringify({ clips: [{ storagePath: `${ws}/clip.mp4` }] }),
      created_at: now,
    });
    fs.mkdirSync(path.join(dataDir, "edit", ws), { recursive: true });
    fs.writeFileSync(path.join(dataDir, "edit", ws, "clip.mp4"), "clip bytes");
    fs.writeFileSync(
      path.join(dataDir, "edit", "metrics.jsonl"),
      `${JSON.stringify({ event: "edit.cut", at: new Date().toISOString(), tenantId: "local-tenant" })}\n${JSON.stringify({ event: "edit.cut", at: new Date().toISOString() })}\n`,
    );
  }
  if (spec.kind !== "empty") {
    const key = spec.kind === "pusat" ? PUSAT_KEY : TOKO_KEY;
    writeSettings(dataDir, ws, key, "id", spec.kind === "owner" ? `${spec.username}-ws2` : undefined);
    fs.writeFileSync(
      path.join(dataDir, TENANT_STATE_FILENAMES.gateway_gate),
      JSON.stringify({
        version: 1,
        fingerprint: keyFingerprintOrNull(key),
        endpoint: spec.kind === "pusat" ? PUSAT_ENDPOINT : "https://api.tokotokenai.com/v1",
        status: spec.kind === "edit" ? "invalid_key" : "ok",
        checkedAt: new Date().toISOString(),
        lastOkAt: spec.kind === "edit" ? null : new Date().toISOString(),
      }),
    );
  }
  db.close();
  return { ...spec, dataDir };
}

function buildFixture(): MigrationManifest {
  return {
    tenantSlug: "nultron-preview",
    tenantName: "Nultron Preview",
    desks: [
      makeDesk({ username: "nultron", wave: "owner", role: "owner", kind: "owner" }),
      makeDesk({ username: "tester02", wave: "rest", role: "owner", kind: "edit" }),
      makeDesk({ username: "pusat03", wave: "rest", role: "owner", kind: "pusat", gatewayEndpoint: PUSAT_ENDPOINT }),
      makeDesk({ username: "tester03", wave: "rest", role: "owner", kind: "empty" }),
    ],
  };
}

export function createPreviewMigrationFixture(rootDir: string): MigrationManifest {
  root = rootDir;
  return buildFixture();
}
