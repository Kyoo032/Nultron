import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encryptJson, keyFingerprintOrNull, sealPayload, wrappingKeyFromSecret } from "@agentforge/core";
import { ensureSchema } from "@agentforge/db";
import { appendAuditEvent } from "../audit/store";
import {
  foldEditMetrics,
  gateSlot,
  importWave,
  inventoryDesks,
  preflightDesks,
  snapshotSqlite,
  verifyMigration,
} from "./index";
import { deriveTenantId, deriveUserId, normaliseManifest, type DeskSourceSpec, type MigrationManifest } from "./types";
import {
  compareDeskBeforeAfter,
  compareDeskBeforeAfterDetailed,
  createHostDispatchRunner,
  runIsolationCheck,
} from "./ab-verify";

const SECRET = "7f3a91c5e08b42d6a1f09c834e65bd27ca931f08e2b4765d90a4c1e8f6b3d209";
const wrapKey = wrappingKeyFromSecret(SECRET);
const PUSAT_ENDPOINT = "https://www.pusattokenai.com/v1";
const PUSAT_KEY = "sk-pusat-test-key-not-real";
const TOKO_KEY = "sk-toko-test-key-not-real";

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

function copyDir(source: string, dest: string): void {
  fs.cpSync(source, dest, { recursive: true });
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
    path.join(dir, "settings.enc"),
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
  const orgId = `${spec.username}-org`;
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
      path.join(dataDir, "gateway-gate.json"),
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

function fixture(): MigrationManifest {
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

function digestTree(dir: string): string {
  const out: string[] = [];
  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(`${path.relative(dir, full)}:${fs.statSync(full).size}`);
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out.sort().join("\n");
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "preview-migration-"));
});
afterEach(() => {
  try {
    if (!process.env.PM_KEEP) fs.rmSync(root, { recursive: true, force: true });
  } catch {
    /* Windows can hold SQLite handles briefly after a failed fixture. */
  }
});

describe("preview migration engine", () => {
  it("inventory and preflight are read-only and pass valid desks", async () => {
    const manifest = fixture();
    const before = manifest.desks.map((desk) => digestTree(desk.dataDir)).join("|");
    const inventory = await inventoryDesks(manifest, { wrapKey });
    expect(inventory.desks).toHaveLength(4);
    expect(inventory.desks.every((desk) => desk.unknownFiles.length === 0)).toBe(true);
    const preflight = await preflightDesks(manifest, { wrapKey });
    expect(preflight.ok).toBe(true);
    expect(preflight.gates.map((g) => g.gate)).toEqual(["G1", "G2", "G3", "G8-source"]);
    expect(manifest.desks.map((desk) => digestTree(desk.dataDir)).join("|")).toBe(before);
  });

  it("fails closed on unknown files, unknown tables, hosted-only rows, and wrong keys", async () => {
    const manifest = fixture();
    fs.writeFileSync(path.join(manifest.desks[0].dataDir, "rogue.bin"), "x");
    const badFile = await preflightDesks(manifest, { wrapKey });
    expect(badFile.ok).toBe(false);
    expect(badFile.gates.find((g) => g.gate === "G3")?.details?.join("\n")).toContain("rogue.bin");
    fs.rmSync(path.join(manifest.desks[0].dataDir, "rogue.bin"));
    const db = new Database(path.join(manifest.desks[0].dataDir, "agentforge.sqlite"));
    db.exec("CREATE TABLE rogue_table (id text)");
    db.prepare("INSERT INTO rogue_table VALUES ('x')").run();
    db.prepare(
      "INSERT INTO auth_sessions (id,tenant_id,user_id,org_id,created_at,last_seen_at,expires_at,absolute_expires_at) VALUES ('s','local-tenant','local-owner','o',1,1,2,3)",
    ).run();
    db.close();
    const badTables = await preflightDesks(manifest, { wrapKey });
    expect(badTables.gates.find((g) => g.gate === "G3")?.details?.join("\n")).toContain("rogue_table");
    expect(badTables.gates.find((g) => g.gate === "G3")?.details?.join("\n")).toContain("auth_sessions");
    const wrongKey = await preflightDesks(fixture(), { wrapKey: wrappingKeyFromSecret("wrong") });
    expect(wrongKey.gates.find((g) => g.gate === "G8-source")?.ok).toBe(false);
  });

  it("imports two waves, preserves wave one, is idempotent, verifies, and isolates endpoint keys", async () => {
    const manifest = fixture();
    const destDataDir = temp("dest");
    const first = await importWave(manifest, { destDataDir, wrapKey, wave: "owner" });
    expect(first.ok).toBe(true);
    const second = await importWave(manifest, { destDataDir, wrapKey, wave: "rest" });
    expect(second.ok).toBe(true);
    expect(second.importedDesks.sort()).toEqual(["pusat03", "tester02", "tester03"]);
    const extracted = second.extractedEndpointKeys;
    expect(extracted).toHaveLength(1);
    expect(extracted[0].rawKey).toBe(PUSAT_KEY);
    expect(extracted[0].keyFingerprint).toBe(keyFingerprintOrNull(PUSAT_KEY));
    const db = new Database(path.join(destDataDir, "agentforge.sqlite"), { readonly: true });
    const count = (table: string) => Number((db.prepare(`SELECT count(*) n FROM "${table}"`).get() as { n: number }).n);
    expect(count("organizations")).toBe(4);
    expect(count("workspaces")).toBe(5);
    expect(count("media")).toBe(3);
    const tester02UserId = deriveUserId(manifest.tenantSlug, "tester02");
    const privatePath = `uploads/~${tester02UserId}/chat-upload.md`;
    expect(
      (db.prepare("SELECT path FROM desk_files WHERE id='tester02-private-file'").get() as { path: string }).path,
    ).toBe(privatePath);
    expect(
      (db.prepare("SELECT path FROM file_proposals WHERE id='tester02-private-proposal'").get() as { path: string })
        .path,
    ).toBe(privatePath);
    expect(
      db
        .prepare("SELECT count(*) n FROM desk_files WHERE path LIKE '%local-owner%' OR path LIKE '%local-tenant%'")
        .get(),
    ).toEqual({ n: 0 });
    expect(
      db
        .prepare("SELECT count(*) n FROM file_proposals WHERE path LIKE '%local-owner%' OR path LIKE '%local-tenant%'")
        .get(),
    ).toEqual({ n: 0 });
    const settingsValue = (db.prepare("SELECT value FROM tenant_state WHERE key='settings'").get() as { value: string })
      .value;
    db.close();
    expect(settingsValue).not.toContain(PUSAT_KEY);
    const normalised = normaliseManifest(manifest);
    const pusat = { orgId: "pusat03-org" };
    const expectedSlot = gateSlot(pusat.orgId, PUSAT_ENDPOINT, keyFingerprintOrNull(PUSAT_KEY));
    const db2 = new Database(path.join(destDataDir, "agentforge.sqlite"), { readonly: true });
    expect(db2.prepare("SELECT value FROM tenant_state WHERE key=?").get(expectedSlot)).toBeTruthy();
    db2.close();
    const rowsBefore = digestTree(destDataDir);
    const againOwner = await importWave(manifest, { destDataDir, wrapKey, wave: "owner" });
    const againRest = await importWave(manifest, { destDataDir, wrapKey, wave: "rest" });
    expect(againOwner.importedDesks).toEqual([]);
    expect(againRest.importedDesks).toEqual([]);
    expect(digestTree(destDataDir)).toBe(rowsBefore);
    const verified = await verifyMigration(manifest, { destDataDir, wrapKey });
    for (const result of verified.gates.filter((entry) => !entry.ok))
      console.log("FAILING_GATE", result.gate, result.details);
    expect(Object.fromEntries(verified.gates.map((g) => [g.gate, g.ok]))).toMatchObject({
      G1: true,
      G2: true,
      G3: true,
      G4: true,
      G5: true,
      G6: true,
      G7: true,
      G8: true,
      G9: true,
      G10: true,
      G14: true,
      G15: true,
    });
    const report = JSON.stringify(verified);
    expect(report).not.toContain(TOKO_KEY);
    expect(report).not.toContain(PUSAT_KEY);
    expect(report).not.toContain(SECRET);
    const metrics = fs
      .readFileSync(path.join(destDataDir, "tenants", normalised.tenantId, "edit", "metrics.jsonl"), "utf8")
      .split(/\r?\n/);
    expect(foldEditMetrics(metrics)).toBeTruthy();
    expect(metrics.join("\n")).not.toContain("local-tenant");
  });

  it("snapshotSqlite normalizes WAL sources into single-file rollback-journal snapshots", async () => {
    const sourcePath = path.join(temp("wal-source"), "agentforge.sqlite");
    const source = new Database(sourcePath);
    source.pragma("journal_mode = WAL");
    source.exec("CREATE TABLE sample (id TEXT PRIMARY KEY, body TEXT)");
    source.prepare("INSERT INTO sample VALUES ('a','body')").run();
    source.close();
    expect(fs.existsSync(`${sourcePath}-wal`) || sourcePath.length > 0).toBe(true);
    const destPath = path.join(temp("wal-dest"), "agentforge.sqlite");
    const snapshot = await snapshotSqlite(sourcePath, destPath);
    expect(snapshot).toEqual({ ok: true, integrity: "ok" });
    const copy = new Database(destPath, { readonly: true, fileMustExist: true });
    expect(copy.pragma("journal_mode", { simple: true })).toBe("delete");
    expect(copy.prepare("SELECT body FROM sample WHERE id='a'").get()).toEqual({ body: "body" });
    copy.close();
    expect(fs.existsSync(`${destPath}-wal`)).toBe(false);
    expect(fs.existsSync(`${destPath}-shm`)).toBe(false);
  });

  it("rolls back sqlite and staging files when a wave fails", async () => {
    const manifest = fixture();
    const destDataDir = temp("dest-rollback");
    await expect(
      importWave(manifest, { destDataDir, wrapKey, wave: "owner", failAfterSqlForTest: true }),
    ).rejects.toThrow("injected migration failure");
    expect(fs.readdirSync(destDataDir).filter((name) => name.startsWith(".migration-stage-"))).toEqual([]);
    const db = new Database(path.join(destDataDir, "agentforge.sqlite"), { readonly: true });
    expect(Number((db.prepare("SELECT count(*) n FROM organizations").get() as { n: number }).n)).toBe(0);
    db.close();
  });

  it("A/B helper compares equivalent API runners and isolation helper requires refusals", async () => {
    const payload = { workspaces: [{ id: "ws", name: "Home" }], gateway: { status: "ok" } };
    const runner = async () => ({ status: 200, body: payload });
    const same = await compareDeskBeforeAfter(runner, runner);
    expect(same.ok).toBe(true);
    const different = await compareDeskBeforeAfter(runner, async () => ({ status: 200, body: { workspaces: [] } }));
    expect(different.ok).toBe(false);
    const isolation = await runIsolationCheck(async () => ({ status: 404, body: { error: "not_found" } }), {
      threadId: "thread",
      agentId: "agent",
      mediaId: "media",
      artifactId: "artifact",
      datasetId: "dataset",
      deskFileId: "file",
      editProjectId: "edit",
    });
    expect(isolation.ok).toBe(true);
    expect(isolation.checked.length).toBeGreaterThanOrEqual(7);
    const leak = await runIsolationCheck(async () => ({ status: 200, body: { id: "thread" } }), { threadId: "thread" });
    expect(leak.ok).toBe(false);
  });

  it("compares real host-router before/after behavior and enforces cross-user isolation", async () => {
    const manifest = fixture();
    const destDataDir = temp("dest-router-ab");
    await importWave(manifest, { destDataDir, wrapKey, wave: "owner" });
    const rest = await importWave(manifest, { destDataDir, wrapKey, wave: "rest" });
    const gatewayNames = JSON.stringify({ [PUSAT_ENDPOINT]: "Pusat Token" });
    const endpointKeys = new Map(rest.extractedEndpointKeys.map((key) => [key.userId, key]));
    const runners: Array<{ close: () => Promise<void> }> = [];
    try {
      const hostedRunners = new Map<string, ReturnType<typeof createHostDispatchRunner>>();
      for (const desk of manifest.desks) {
        const userId = deriveUserId(manifest.tenantSlug, desk.username);
        const orgId = `${desk.username}-org`;
        const sourceCopy = temp(`router-side-a-${desk.username}`);
        copyDir(desk.dataDir, sourceCopy);
        const sideA = createHostDispatchRunner({
          dataDir: sourceCopy,
          secretsKey: SECRET,
          serverMode: false,
          gatewayNames,
          previewGatewayEndpoint: desk.gatewayEndpoint ?? null,
        });
        const extracted = endpointKeys.get(userId);
        const sideB = createHostDispatchRunner({
          dataDir: destDataDir,
          secretsKey: SECRET,
          serverMode: true,
          gatewayNames,
          session: {
            tenantId: deriveTenantId(manifest.tenantSlug),
            orgId,
            userId,
            gatewayEndpoint: desk.gatewayEndpoint ?? null,
          },
          endpointKey: extracted?.rawKey ?? null,
        });
        runners.push(sideA, sideB);
        hostedRunners.set(desk.username, sideB);
        const comparison = await compareDeskBeforeAfterDetailed(sideA, sideB, {
          ignoreOpenaiKeyFingerprint: Boolean(desk.gatewayEndpoint),
          userId,
        });
        if (comparison.mismatches.length)
          console.log(`AB_MISMATCH ${desk.username}`, comparison.mismatches, sideA.stderr(), sideB.stderr());
        expect(comparison.mismatches).toEqual([]);
        expect(comparison.ok).toBe(true);
      }

      const attacker = hostedRunners.get("nultron");
      if (!attacker) throw new Error("nultron hosted runner was not created");
      for (const victim of ["tester02", "pusat03"] as const) {
        const victimUserId = deriveUserId(manifest.tenantSlug, victim);
        const isolation = await runIsolationCheck(attacker, {
          threadId: `${victim}-thread`,
          agentId: `${victim}-agent`,
          mediaId: `${victim}-media`,
          artifactId: `${victim}-artifact`,
          ...(victim === "tester02"
            ? {
                datasetId: `${victim}-dataset`,
                deskFileId: `uploads/~${victimUserId}/chat-upload.md`,
                editProjectId: `${victim}-edit`,
              }
            : {}),
        });
        expect(isolation.violations).toEqual([]);
        expect(isolation.ok).toBe(true);
      }
    } finally {
      await Promise.all(runners.map((runner) => runner.close()));
    }
  }, 120000);

  it("operator CLI runs inventory, preflight, import, and verify without leaking secrets", () => {
    const manifest = fixture();
    const manifestPath = path.join(root, "manifest.json");
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    const env = { ...process.env, TEST_WRAP: SECRET };
    for (const command of ["inventory", "preflight"]) {
      const output = execFileSync(
        process.execPath,
        [
          path.resolve(process.cwd(), "../../node_modules/tsx/dist/cli.mjs"),
          "scripts/migrate-preview-desks.ts",
          command,
          "--manifest",
          manifestPath,
          "--wrap-key-env",
          "TEST_WRAP",
        ],
        { cwd: path.resolve(process.cwd(), "../.."), env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
      expect(output).not.toContain(TOKO_KEY);
      expect(output).not.toContain(PUSAT_KEY);
      expect(output).not.toContain(SECRET);
    }
    const cliDest = path.join(root, "cli-dest");
    for (const command of ["import", "verify"]) {
      const output = execFileSync(
        process.execPath,
        [
          path.resolve(process.cwd(), "../../node_modules/tsx/dist/cli.mjs"),
          "scripts/migrate-preview-desks.ts",
          command,
          "--manifest",
          manifestPath,
          "--dest",
          cliDest,
          "--wave",
          "all",
          "--wrap-key-env",
          "TEST_WRAP",
        ],
        { cwd: path.resolve(process.cwd(), "../.."), env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
      expect(output).not.toContain(TOKO_KEY);
      expect(output).not.toContain(PUSAT_KEY);
      expect(output).not.toContain(SECRET);
    }
  });
});
