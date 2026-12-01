import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decryptJson, encryptJson, keyFingerprintOrNull, sealPayload, wrappingKeyFromSecret } from "@agentforge/core";
import { isFileRefusal, MAX_PATH_CHARS, parseDeskPath } from "@agentforge/core/tools/files";
import { ensureSchema } from "@agentforge/db";
import { appendAuditEvent } from "../audit/store";
import {
  foldEditMetrics,
  gateSlot,
  importWave,
  inventoryDesks,
  preflightDesks,
  rewriteHostNoteLine,
  rewriteMessageContentValue,
  rewritePrivateUploadPath,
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
      content: JSON.stringify(
        sealPayload(
          spec.kind === "edit"
            ? [
                {
                  type: "text",
                  text: [
                    "[Document: PDF, 12 KB, 120 characters.]",
                    "[Saved on this desk as uploads/~local-owner/chat-upload.md. Use read_file, search_files or run_code to work with all of it.]",
                    "[Figures kept: uploads/~local-owner/chat-upload.figures.json. To answer a question about these figures, call finance_task with this path as file.]",
                    "[Cut: only the first 60 of 120 characters follow. The rest is in uploads/~local-owner/chat-upload.md.]",
                    "",
                    "--- chat-upload.pdf ---",
                    " [Saved on this desk as uploads/~local-owner/spoofed.md. Use read_file, search_files or run_code to work with all of it.]",
                    "Please check uploads/~local-owner/user-prose.md",
                  ].join("\n"),
                },
              ]
            : "hello",
          wrapKey,
        ),
      ),
      created_at: now,
    });
    if (spec.kind === "edit") {
      fs.mkdirSync(path.join(dataDir, "knowledge", orgId), { recursive: true });
      fs.writeFileSync(path.join(dataDir, "knowledge", orgId, `${spec.username}-kb-doc.pdf`), "kb original bytes");
    }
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
    const repoRoot = path.resolve(process.cwd(), "../..");
    const tsxCli = path.resolve(process.cwd(), "../../node_modules/tsx/dist/cli.mjs");
    const env = { ...process.env, TEST_WRAP: SECRET };
    const runCli = (args: string[]) =>
      spawnSync(process.execPath, [tsxCli, "scripts/migrate-preview-desks.ts", ...args], {
        cwd: repoRoot,
        env,
        encoding: "utf8",
      });

    // Usage documents --endpoint-keys-out.
    const usageRun = runCli([]);
    expect(usageRun.status).toBe(2);
    expect(usageRun.stderr).toContain("--endpoint-keys-out");

    // Inventory works without --endpoint-keys-out and leaks no secrets.
    const invOutput = execFileSync(
      process.execPath,
      [tsxCli, "scripts/migrate-preview-desks.ts", "inventory", "--manifest", manifestPath, "--wrap-key-env", "TEST_WRAP"],
      { cwd: repoRoot, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    expect(invOutput).not.toContain(TOKO_KEY);
    expect(invOutput).not.toContain(PUSAT_KEY);
    expect(invOutput).not.toContain(SECRET);

    // Preflight and import MUST fail when assigned keys exist and --endpoint-keys-out is omitted.
    const cliDest = path.join(root, "cli-dest");
    const preflightMissing = runCli(["preflight", "--manifest", manifestPath, "--wrap-key-env", "TEST_WRAP"]);
    expect(preflightMissing.status).not.toBe(0);
    expect(preflightMissing.stderr).toContain("--endpoint-keys-out");
    expect(preflightMissing.stderr).toContain("pusat03");

    const importMissing = runCli([
      "import",
      "--manifest",
      manifestPath,
      "--dest",
      cliDest,
      "--wave",
      "all",
      "--wrap-key-env",
      "TEST_WRAP",
    ]);
    expect(importMissing.status).not.toBe(0);
    expect(importMissing.stderr).toContain("--endpoint-keys-out");
    expect(fs.existsSync(cliDest)).toBe(false);

    // A wave without assigned endpoint keys succeeds without --endpoint-keys-out.
    const ownerPreflight = runCli([
      "preflight",
      "--manifest",
      manifestPath,
      "--wave",
      "owner",
      "--wrap-key-env",
      "TEST_WRAP",
    ]);
    expect(ownerPreflight.status).toBe(0);

    // Unusable --endpoint-keys-out (missing parent dir or existing directory) must fail BEFORE mutating cliDest.
    const missingParentKeys = path.join(root, "does-not-exist", "keys.json");
    for (const badTarget of [missingParentKeys, root]) {
      const badPreflight = runCli([
        "preflight",
        "--manifest",
        manifestPath,
        "--endpoint-keys-out",
        badTarget,
        "--wrap-key-env",
        "TEST_WRAP",
      ]);
      expect(badPreflight.status).not.toBe(0);
      expect(badPreflight.stderr).toContain("--endpoint-keys-out");

      const badImport = runCli([
        "import",
        "--manifest",
        manifestPath,
        "--dest",
        cliDest,
        "--wave",
        "all",
        "--endpoint-keys-out",
        badTarget,
        "--wrap-key-env",
        "TEST_WRAP",
      ]);
      expect(badImport.status).not.toBe(0);
      expect(badImport.stderr).toContain("--endpoint-keys-out");
      expect(fs.existsSync(cliDest)).toBe(false);
    }

    // Providing --endpoint-keys-out succeeds (even replacing a pre-existing loose-mode file atomically),
    // writes 0600 key file with no leftover temp sibling, and keeps stdout secret-free.
    const keysOut = path.join(root, "extracted-endpoint-keys.json");
    const preflightWithOut = runCli([
      "preflight",
      "--manifest",
      manifestPath,
      "--endpoint-keys-out",
      keysOut,
      "--wrap-key-env",
      "TEST_WRAP",
    ]);
    expect(preflightWithOut.status).toBe(0);
    expect(fs.existsSync(keysOut)).toBe(false);

    // Pre-create keysOut with loose permissions to prove atomic temp+rename replaces it at 0o600 cleanly.
    fs.writeFileSync(keysOut, "stale", { mode: 0o644 });

    for (const command of ["import", "verify"]) {
      const output = execFileSync(
        process.execPath,
        [
          tsxCli,
          "scripts/migrate-preview-desks.ts",
          command,
          "--manifest",
          manifestPath,
          "--dest",
          cliDest,
          "--wave",
          "all",
          ...(command === "import" ? ["--endpoint-keys-out", keysOut] : []),
          "--wrap-key-env",
          "TEST_WRAP",
        ],
        { cwd: repoRoot, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
      expect(output).not.toContain(TOKO_KEY);
      expect(output).not.toContain(PUSAT_KEY);
      expect(output).not.toContain(SECRET);
    }
    const writtenKeys = JSON.parse(fs.readFileSync(keysOut, "utf8")) as Array<{ username: string; rawKey: string }>;
    expect(writtenKeys).toHaveLength(1);
    expect(writtenKeys[0].username).toBe("pusat03");
    expect(writtenKeys[0].rawKey).toBe(PUSAT_KEY);
    expect(fs.readdirSync(root).filter((name) => name.includes(".tmp-"))).toEqual([]);
    if (process.platform !== "win32") {
      expect(fs.statSync(keysOut).mode & 0o777).toBe(0o600);
    }
  }, 120_000);

  it("rewrites host attachment/figure notes in sealed messages.content and preserves knowledge/ upload prefix", async () => {
    const manifest = fixture();
    const destDataDir = temp("dest-notes-kb");
    const res = await importWave(manifest, { destDataDir, wrapKey, wave: "all" });
    expect(res.ok).toBe(true);

    const normalised = normaliseManifest(manifest);
    const tester02UserId = deriveUserId(manifest.tenantSlug, "tester02");
    const db = new Database(path.join(destDataDir, "agentforge.sqlite"), { readonly: true });
    const rawMsg = (
      db.prepare("SELECT content FROM messages WHERE id='tester02-message'").get() as { content: string }
    ).content;
    db.close();

    const opened = decryptJson<Array<{ type: string; text: string }>>(JSON.parse(rawMsg), wrapKey);
    const text = opened[0].text;
    expect(text).toContain(`[Saved on this desk as uploads/~${tester02UserId}/chat-upload.md. Use read_file`);
    expect(text).toContain(`[Figures kept: uploads/~${tester02UserId}/chat-upload.figures.json. To answer`);
    expect(text).toContain(`The rest is in uploads/~${tester02UserId}/chat-upload.md.]`);
    // Space-escaped spoofed lines inside file body and normal user prose stay untouched.
    expect(text).toContain(" [Saved on this desk as uploads/~local-owner/spoofed.md.");
    expect(text).toContain("Please check uploads/~local-owner/user-prose.md");

    // Knowledge Base upload preserves the `knowledge/` directory prefix under tenants/<id>/knowledge/<orgId>/...
    const kbPreserved = path.join(
      destDataDir,
      "tenants",
      normalised.tenantId,
      "knowledge",
      "tester02-org",
      "tester02-kb-doc.pdf",
    );
    const kbDropped = path.join(destDataDir, "tenants", normalised.tenantId, "tester02-org", "tester02-kb-doc.pdf");
    expect(fs.existsSync(kbPreserved)).toBe(true);
    expect(fs.readFileSync(kbPreserved, "utf8")).toBe("kb original bytes");
    expect(fs.existsSync(kbDropped)).toBe(false);

    // Direct unit check on rewriteHostNoteLine & rewriteMessageContentValue with spaces in filenames.
    const spacedLine =
      "[Saved on this desk as uploads/~local-owner/Q3 Report (Final).pdf.md. Use read_file, search_files or run_code to work with all of it.]";
    expect(rewriteHostNoteLine(spacedLine, "user-abc")).toBe(
      "[Saved on this desk as uploads/~user-abc/Q3 Report (Final).pdf.md. Use read_file, search_files or run_code to work with all of it.]",
    );
    expect(rewriteMessageContentValue("uploads/~local-owner/plain-prose.md", "user-abc")).toEqual({
      value: "uploads/~local-owner/plain-prose.md",
      changed: false,
    });

    const verified = await verifyMigration(manifest, { destDataDir, wrapKey });
    expect(verified.ok).toBe(true);
  });

  it("rolls back destination DB, published files, and sidecars cleanly on post-commit publish failure", async () => {
    const manifest = fixture();
    const destDataDir = temp("dest-publish-rollback");
    const first = await importWave(manifest, { destDataDir, wrapKey, wave: "owner" });
    expect(first.ok).toBe(true);
    const normalised = normaliseManifest(manifest);
    const studioMetaPath = path.join(destDataDir, "media", "tenants", normalised.tenantId, "studio-meta.json");
    const studioMetaBefore = fs.readFileSync(studioMetaPath, "utf8");
    const treeBefore = digestTree(destDataDir);

    await expect(
      importWave(manifest, { destDataDir, wrapKey, wave: "rest", failDuringPublishForTest: true }),
    ).rejects.toThrow("injected post-commit publish failure");

    expect(fs.readdirSync(destDataDir).filter((name) => name.startsWith(".migration-stage-"))).toEqual([]);
    expect(fs.readFileSync(studioMetaPath, "utf8")).toBe(studioMetaBefore);
    expect(digestTree(destDataDir)).toBe(treeBefore);
    const db = new Database(path.join(destDataDir, "agentforge.sqlite"), { readonly: true });
    expect(Number((db.prepare("SELECT count(*) n FROM organizations").get() as { n: number }).n)).toBe(1);
    db.close();
    const verified = await verifyMigration(manifest, { destDataDir, wrapKey, wave: "owner" });
    expect(verified.ok).toBe(true);

    // Setup failure (corrupt existing destination DB failing snapshotSqlite inside try) must not leak .migration-stage-*.
    const corruptDest = temp("dest-setup-fail");
    const corruptDb = path.join(corruptDest, "agentforge.sqlite");
    fs.writeFileSync(corruptDb, "not a valid sqlite file");
    await expect(importWave(manifest, { destDataDir: corruptDest, wrapKey, wave: "owner" })).rejects.toThrow();
    expect(fs.readdirSync(corruptDest).filter((name) => name.startsWith(".migration-stage-"))).toEqual([]);
    expect(fs.readFileSync(corruptDb, "utf8")).toBe("not a valid sqlite file");
  });

  it("skips settings, gateway_gate, and file publication on reruns for already-imported desks", async () => {
    const manifest = fixture();
    const destDataDir = temp("dest-rerun-preserve");
    const first = await importWave(manifest, { destDataDir, wrapKey, wave: "all" });
    expect(first.ok).toBe(true);

    const normalised = normaliseManifest(manifest);
    const db = new Database(path.join(destDataDir, "agentforge.sqlite"));
    const settingsRow = db
      .prepare("SELECT value FROM tenant_state WHERE tenant_id=? AND key='settings'")
      .get(normalised.tenantId) as { value: string };
    const liveSettings = decryptJson<Record<string, Record<string, Record<string, unknown>>>>(
      JSON.parse(settingsRow.value),
      wrapKey,
    );
    liveSettings.workspaces["nultron-ws"].openaiApiKey = "sk-rotated-live-key";
    liveSettings.users[deriveUserId(manifest.tenantSlug, "nultron")].locale = "en";
    db.prepare("UPDATE tenant_state SET value=? WHERE tenant_id=? AND key='settings'").run(
      `${JSON.stringify(encryptJson(liveSettings, wrapKey))}\n`,
      normalised.tenantId,
    );
    const ownerGateKey = gateSlot("nultron-org");
    const liveGate = JSON.stringify({ version: 1, status: "live-updated" });
    db.prepare("UPDATE tenant_state SET value=? WHERE tenant_id=? AND key=?").run(
      liveGate,
      normalised.tenantId,
      ownerGateKey,
    );
    db.close();

    const mediaFile = path.join(destDataDir, "media", "tenants", normalised.tenantId, "nultron-org", "image.png");
    fs.writeFileSync(mediaFile, "live-mutated-bytes");

    const rerun = await importWave(manifest, { destDataDir, wrapKey, wave: "all" });
    expect(rerun.ok).toBe(true);
    expect(rerun.importedDesks).toEqual([]);
    expect(rerun.skippedDesks.sort()).toEqual(["nultron", "pusat03", "tester02", "tester03"]);
    expect(rerun.extractedEndpointKeys).toEqual([]);

    const dbCheck = new Database(path.join(destDataDir, "agentforge.sqlite"), { readonly: true });
    const afterSettings = decryptJson<Record<string, Record<string, Record<string, unknown>>>>(
      JSON.parse(
        (
          dbCheck
            .prepare("SELECT value FROM tenant_state WHERE tenant_id=? AND key='settings'")
            .get(normalised.tenantId) as { value: string }
        ).value,
      ),
      wrapKey,
    );
    const afterGate = (
      dbCheck
        .prepare("SELECT value FROM tenant_state WHERE tenant_id=? AND key=?")
        .get(normalised.tenantId, ownerGateKey) as { value: string }
    ).value;
    dbCheck.close();

    expect(afterSettings.workspaces["nultron-ws"].openaiApiKey).toBe("sk-rotated-live-key");
    expect(afterSettings.users[deriveUserId(manifest.tenantSlug, "nultron")].locale).toBe("en");
    expect(afterGate).toBe(liveGate);
    expect(fs.readFileSync(mediaFile, "utf8")).toBe("live-mutated-bytes");
  });

  it("G8 passes on multi-workspace desks with unsaved secondary workspace settings and legacy alias slices", async () => {
    const manifest = fixture();
    const ownerDesk = manifest.desks[0];
    // Overwrite owner settings.enc with ONLY a __legacy__ slice (omitting nultron-ws2 completely).
    fs.writeFileSync(
      path.join(ownerDesk.dataDir, "settings.enc"),
      `${JSON.stringify(
        encryptJson(
          {
            version: 2,
            locale: "id",
            users: { "local-owner": { locale: "id" } },
            workspaces: { __legacy__: { guideCompleted: true, openaiApiKey: TOKO_KEY } },
          },
          wrapKey,
        ),
      )}\n`,
    );
    const destDataDir = temp("dest-g8-secondary");
    const imported = await importWave(manifest, { destDataDir, wrapKey, wave: "owner" });
    expect(imported.ok).toBe(true);
    const verified = await verifyMigration(manifest, { destDataDir, wrapKey, wave: "owner" });
    expect(verified.gates.find((g) => g.gate === "G8")?.ok).toBe(true);
    expect(verified.ok).toBe(true);
  });

  it("G6 catches canonical row value mutations even when row counts match", async () => {
    const manifest = fixture();
    const destDataDir = temp("dest-g6-digest");
    const imported = await importWave(manifest, { destDataDir, wrapKey, wave: "all" });
    expect(imported.ok).toBe(true);

    const db = new Database(path.join(destDataDir, "agentforge.sqlite"));
    db.prepare("UPDATE desk_files SET mime='application/octet-stream' WHERE id='tester02-file'").run();
    db.prepare("UPDATE messages SET content=? WHERE id='nultron-message'").run(
      JSON.stringify(sealPayload("tampered message", wrapKey)),
    );
    db.exec("DROP TRIGGER IF EXISTS audit_events_no_update");
    db.prepare("UPDATE audit_events SET outcome='denied' WHERE org_id='nultron-org'").run();
    db.close();

    const verified = await verifyMigration(manifest, { destDataDir, wrapKey, wave: "all" });
    const g6 = verified.gates.find((g) => g.gate === "G6");
    expect(g6?.ok).toBe(false);
    const detailText = (g6?.details ?? []).join("\n");
    expect(detailText).toContain("tester02.desk_files: row digest mismatch");
    expect(detailText).toContain("nultron.messages: row digest mismatch");
    expect(detailText).toContain("nultron.audit_events: row digest mismatch");
  });

  it("validates and deterministically shortens overlong private upload paths and fails on collisions", async () => {
    const userId = deriveUserId("nultron-preview", "tester02");
    const longDir = "a".repeat(95);
    const longDir2 = "b".repeat(95);
    const longPathA = `uploads/~local-owner/${longDir}/${longDir2}/report-a.figures.json`;
    const longPathB = `uploads/~local-owner/${longDir}/${longDir2}/report-b.figures.json`;
    expect(isFileRefusal(parseDeskPath(longPathA))).toBe(false);
    expect(longPathA.length).toBeLessThanOrEqual(MAX_PATH_CHARS);
    expect(longPathA.length + userId.length - "local-owner".length).toBeGreaterThan(MAX_PATH_CHARS);

    const rewrittenA = rewritePrivateUploadPath(longPathA, userId);
    const rewrittenB = rewritePrivateUploadPath(longPathB, userId);
    expect(rewrittenA.length).toBeLessThanOrEqual(MAX_PATH_CHARS);
    expect(isFileRefusal(parseDeskPath(rewrittenA))).toBe(false);
    expect(rewrittenA.startsWith(`uploads/~${userId}/`)).toBe(true);
    expect(rewrittenA.endsWith(".figures.json")).toBe(true);
    expect(rewrittenA).toBe(rewritePrivateUploadPath(longPathA, userId));
    expect(rewrittenA).not.toBe(rewrittenB);

    // Invalid source path under uploads/~local-owner throws.
    expect(() => rewritePrivateUploadPath("uploads/~local-owner/../escape.md", userId)).toThrow(/invalid source/);

    // Collision in desk_files fails preflight G3 cleanly.
    const manifest = fixture();
    const editDesk = manifest.desks.find((d) => d.username === "tester02");
    if (!editDesk) throw new Error("expected tester02 desk in fixture");
    const db = new Database(path.join(editDesk.dataDir, "agentforge.sqlite"));
    put(db, "desk_files", {
      id: "tester02-collision-file",
      workspace_id: "tester02-ws",
      path: `uploads/~${userId}/chat-upload.md`,
      head_version: 1,
      bytes: 4,
      mime: "text/markdown",
      sha256: createHash("sha256").update("dup").digest("hex"),
      created_at: 1_700_000_000_000,
      updated_at: 1_700_000_000_000,
    });
    db.close();
    const preflight = await preflightDesks(manifest, { wrapKey, wave: "rest" });
    expect(preflight.ok).toBe(false);
    expect(preflight.gates.find((g) => g.gate === "G3")?.details?.join("\n")).toContain("path collision");
  });

  it("A/B detailed verifier loops workspace-scoped routes over secondary workspaces and checks rewritten host notes", async () => {
    const userId = deriveUserId("nultron-preview", "tester02");
    const makeRunner = (options: {
      secondaryDiverges?: boolean;
      unrewrittenNote?: boolean;
      sideB?: boolean;
    }) => {
      const noteText = options.sideB && !options.unrewrittenNote
        ? `[Saved on this desk as uploads/~${userId}/doc.md. Use read_file, search_files or run_code to work with all of it.]`
        : "[Saved on this desk as uploads/~local-owner/doc.md. Use read_file, search_files or run_code to work with all of it.]";
      return async (method: string, route: string, req?: { workspaceId?: string }) => {
        const ws = req?.workspaceId ?? "ws1";
        if (route === "/api/v1/workspaces") {
          return {
            status: 200,
            body: {
              workspaces: [
                { id: "ws1", name: "Home", slug: "home", productModes: ["chat"] },
                { id: "ws2", name: "Second", slug: "second", productModes: ["chat"] },
              ],
            },
          };
        }
        if (route.endsWith("/agents")) return { status: 200, body: { agents: [] } };
        if (route === "/api/v1/threads") {
          return {
            status: 200,
            body: {
              threads:
                ws === "ws2"
                  ? options.secondaryDiverges
                    ? []
                    : [{ id: "t-ws2", title: "Secondary Thread", agentId: "a1" }]
                  : [{ id: "t-ws1", title: "Home Thread", agentId: "a1" }],
            },
          };
        }
        if (route === "/api/v1/threads/t-ws1") {
          return { status: 200, body: { messages: [{ id: "m1", role: "user", content: noteText }] } };
        }
        if (route === "/api/v1/threads/t-ws2") {
          return { status: 200, body: { messages: [{ id: "m2", role: "user", content: "secondary msg" }] } };
        }
        if (route === "/api/v1/knowledge") {
          return { status: 200, body: { sources: ws === "ws2" ? [{ id: "k2", name: "KB2", status: "Indexed", chunks: 1 }] : [] } };
        }
        if (route === "/api/v1/knowledge/graph") return { status: 200, body: { nodes: [], edges: [] } };
        if (route === "/api/v1/artifacts") return { status: 200, body: { artifacts: [] } };
        if (route === "/api/v1/images" || route === "/api/v1/videos" || route === "/api/v1/music")
          return { status: 200, body: { items: [] } };
        if (route === "/api/v1/datasets") return { status: 200, body: { datasets: [] } };
        if (route === "/api/v1/files") {
          const filePath = options.sideB ? `uploads/~${userId}/doc.md` : "uploads/~local-owner/doc.md";
          return {
            status: 200,
            body: { files: ws === "ws2" ? [{ id: "f2", path: filePath, size: 4, sha256: "abc" }] : [] },
          };
        }
        if (route.startsWith("/api/v1/files/content")) {
          const filePath = options.sideB ? `uploads/~${userId}/doc.md` : "uploads/~local-owner/doc.md";
          return { status: 200, body: { path: filePath, text: "body", sha256: "abc", bytes: 4, version: 1 } };
        }
        if (route === "/api/v1/edit/projects") return { status: 200, body: { projects: [] } };
        if (route === "/api/v1/edit/metrics") return { status: 200, body: { range: "week", counts: {}, events: [] } };
        if (route.startsWith("/api/v1/usage")) return { status: 200, body: { range: "week", desk: {} } };
        if (route === "/api/v1/audit/events") return { status: 200, body: { events: [] } };
        if (method === "POST" && route === "/api/v1/audit/verify") return { status: 200, body: { ok: true } };
        if (route === "/api/v1/settings") return { status: 200, body: { gateway: { status: "ok", allowed: true }, locale: "id" } };
        return { status: 404, body: {} };
      };
    };

    const okRes = await compareDeskBeforeAfterDetailed(makeRunner({}), makeRunner({ sideB: true }), { userId });
    expect(okRes.mismatches).toEqual([]);
    expect(okRes.ok).toBe(true);
    expect(okRes.compared).toContain("threads ws2");
    expect(okRes.compared).toContain("desk files ws2");

    const ws2Diff = await compareDeskBeforeAfterDetailed(
      makeRunner({}),
      makeRunner({ sideB: true, secondaryDiverges: true }),
      { userId },
    );
    expect(ws2Diff.ok).toBe(false);
    expect(ws2Diff.mismatches.join("\n")).toContain("threads ws2");

    const unrewrittenNote = await compareDeskBeforeAfterDetailed(
      makeRunner({}),
      makeRunner({ sideB: true, unrewrittenNote: true }),
      { userId },
    );
    expect(unrewrittenNote.ok).toBe(false);
    expect(unrewrittenNote.mismatches.join("\n")).toContain("thread messages t-ws1");
  });

  it("populates organization_id on migrated data_sources and data_source_sync_runs rows and passes G6", async () => {
    const manifest = fixture();
    const deskA = manifest.desks.find((d) => d.username === "nultron");
    const deskB = manifest.desks.find((d) => d.username === "tester02");
    if (!deskA || !deskB) throw new Error("expected nultron and tester02 in fixture");

    for (const [desk, id] of [
      [deskA, "ds-nultron"],
      [deskB, "ds-tester02"],
    ] as const) {
      const db = new Database(path.join(desk.dataDir, "agentforge.sqlite"));
      put(db, "data_sources", {
        id,
        tenant_id: "local-tenant",
        organization_id: null,
        workspace_id: null,
        kind: "s3",
        name: `Bucket ${desk.username}`,
        config_sealed: JSON.stringify(sealPayload({ kind: "s3", endpoint: "https://s3.example.com", region: "us-east-1", bucket: id }, wrapKey)),
        secret_sealed: JSON.stringify(sealPayload({ kind: "s3", s3AccessKeyId: "ak", s3SecretAccessKey: "sk-1234" }, wrapKey)),
        secret_last4: "1234",
        status: "active",
        table_allowlist_sealed: null,
        last_sync_at: null,
        last_sync_result: null,
        created_by: "local-owner",
        created_at: 1_700_000_000_000,
        updated_at: 1_700_000_000_000,
      });
      put(db, "data_source_sync_runs", {
        id: `${id}-run1`,
        tenant_id: "local-tenant",
        organization_id: null,
        data_source_id: id,
        started_at: 1_700_000_000_100,
        finished_at: 1_700_000_000_200,
        files_ok: 2,
        files_failed: 0,
        error_code: null,
      });
      db.close();
    }

    const destDataDir = temp("dest-data-sources");
    const imp = await importWave(manifest, { destDataDir, wrapKey, wave: "all" });
    expect(imp.ok).toBe(true);

    const ver = await verifyMigration(manifest, { destDataDir, wrapKey, wave: "all" });
    expect(ver.ok).toBe(true);
    expect(ver.gates.find((g) => g.gate === "G6")?.ok).toBe(true);

    const dest = new Database(path.join(destDataDir, "agentforge.sqlite"), { readonly: true });
    try {
      const dsRows = dest
        .prepare("SELECT id, tenant_id, organization_id, created_by FROM data_sources ORDER BY id")
        .all() as Array<{ id: string; tenant_id: string; organization_id: string | null; created_by: string | null }>;
      expect(dsRows).toEqual([
        {
          id: "ds-nultron",
          tenant_id: normaliseManifest(manifest).tenantId,
          organization_id: "nultron-org",
          created_by: deriveUserId(manifest.tenantSlug, "nultron"),
        },
        {
          id: "ds-tester02",
          tenant_id: normaliseManifest(manifest).tenantId,
          organization_id: "tester02-org",
          created_by: deriveUserId(manifest.tenantSlug, "tester02"),
        },
      ]);
      const runRows = dest
        .prepare("SELECT id, organization_id FROM data_source_sync_runs ORDER BY id")
        .all() as Array<{ id: string; organization_id: string | null }>;
      expect(runRows).toEqual([
        { id: "ds-nultron-run1", organization_id: "nultron-org" },
        { id: "ds-tester02-run1", organization_id: "tester02-org" },
      ]);
    } finally {
      dest.close();
    }
  });

  it("resumes unfinished file publication and endpoint key export after a post-commit crash without overwriting completed desks", async () => {
    const manifest = fixture();
    const normalised = normaliseManifest(manifest);
    const destDataDir = temp("dest-resume-crash");

    // Wave 1 (owner) finishes completely, then receives live edits that retries must preserve.
    const first = await importWave(manifest, { destDataDir, wrapKey, wave: "owner" });
    expect(first.ok).toBe(true);
    const ownerMedia = path.join(destDataDir, "media", "tenants", normalised.tenantId, "nultron-org", "image.png");
    fs.writeFileSync(ownerMedia, "live-owner-bytes");

    // Wave 2 (rest) stops abruptly right after SQLite commit, before publishing files or exporting keys.
    await expect(
      importWave(manifest, { destDataDir, wrapKey, wave: "rest", stopAfterDbCommitForTest: true }),
    ).rejects.toThrow("simulated crash after db commit");

    // Abrupt crash leaves the unfinished wave's stage on disk and records its name in the checkpoint.
    const crashedStages = fs.readdirSync(destDataDir).filter((name) => name.startsWith(".migration-stage-"));
    expect(crashedStages).toHaveLength(1);
    const crashedStageName = crashedStages[0];
    const preRetryDb = new Database(path.join(destDataDir, "agentforge.sqlite"), { readonly: true });
    const preRetryCheckpoint = JSON.parse(
      (
        preRetryDb
          .prepare("SELECT value FROM tenant_state WHERE tenant_id=? AND key=?")
          .get(normalised.tenantId, "preview_migration:desk:tester02-org") as { value: string }
      ).value,
    ) as { stageName?: string | null; filesPublished?: boolean };
    preRetryDb.close();
    expect(preRetryCheckpoint.filesPublished).toBe(false);
    expect(preRetryCheckpoint.stageName).toBe(crashedStageName);

    // Destination DB has rest-wave identities, but files and key export are incomplete -> verify fails G7 & G8.
    const editClip = path.join(destDataDir, "tenants", normalised.tenantId, "edit", "tester02-ws", "clip.mp4");
    expect(fs.existsSync(editClip)).toBe(false);
    const preRetryVerify = await verifyMigration(manifest, { destDataDir, wrapKey, wave: "rest" });
    expect(preRetryVerify.ok).toBe(false);
    expect(preRetryVerify.gates.find((g) => g.gate === "G7")?.details?.join("\n")).toContain(
      "tester02: file publication incomplete",
    );
    expect(preRetryVerify.gates.find((g) => g.gate === "G8")?.details?.join("\n")).toContain(
      "pusat03: assigned endpoint key export incomplete",
    );

    // Retry reclaims the abandoned stage BEFORE staging a replacement (never duplicating staged files)
    // and resumes file publication + key export without touching owner's live file or reinserting DB rows.
    const exportedKeys: Array<{ username: string; rawKey: string }> = [];
    let stagesDuringRetry: string[] = [];
    const retry = await importWave(manifest, {
      destDataDir,
      wrapKey,
      wave: "all",
      onEndpointKeys: (keys) => {
        stagesDuringRetry = fs.readdirSync(destDataDir).filter((name) => name.startsWith(".migration-stage-"));
        exportedKeys.push(...keys.map((k) => ({ username: k.username, rawKey: k.rawKey })));
      },
    });
    expect(retry.ok).toBe(true);
    expect(stagesDuringRetry).toHaveLength(1);
    expect(stagesDuringRetry[0]).not.toBe(crashedStageName);
    expect(fs.readdirSync(destDataDir).filter((name) => name.startsWith(".migration-stage-"))).toEqual([]);
    expect(fs.existsSync(path.join(destDataDir, ".migration.lock"))).toBe(false);
    expect(retry.skippedDesks).toEqual(["nultron"]);
    expect(retry.importedDesks.sort()).toEqual(["pusat03", "tester02", "tester03"]);
    expect(exportedKeys).toEqual([{ username: "pusat03", rawKey: PUSAT_KEY }]);
    expect(fs.existsSync(editClip)).toBe(true);
    expect(fs.readFileSync(ownerMedia, "utf8")).toBe("live-owner-bytes");

    const postRetryDb = new Database(path.join(destDataDir, "agentforge.sqlite"), { readonly: true });
    const postRetryCheckpoint = JSON.parse(
      (
        postRetryDb
          .prepare("SELECT value FROM tenant_state WHERE tenant_id=? AND key=?")
          .get(normalised.tenantId, "preview_migration:desk:tester02-org") as { value: string }
      ).value,
    ) as { stageName?: string | null; filesPublished?: boolean };
    postRetryDb.close();
    expect(postRetryCheckpoint.filesPublished).toBe(true);
    expect(postRetryCheckpoint.stageName).toBeNull();

    const postRetryVerify = await verifyMigration(manifest, { destDataDir, wrapKey, wave: "rest" });
    expect(postRetryVerify.ok).toBe(true);

    // A subsequent rerun sees all desks complete and skips everything cleanly.
    const third = await importWave(manifest, { destDataDir, wrapKey, wave: "all" });
    expect(third.ok).toBe(true);
    expect(third.importedDesks).toEqual([]);
    expect(third.skippedDesks.sort()).toEqual(["nultron", "pusat03", "tester02", "tester03"]);
    expect(third.extractedEndpointKeys).toEqual([]);
  });

  it("replays only assigned endpoint key export when key file writing fails after commit and file publication", async () => {
    const manifest = fixture();
    const normalised = normaliseManifest(manifest);
    const destDataDir = temp("dest-resume-keys");

    await expect(
      importWave(manifest, {
        destDataDir,
        wrapKey,
        wave: "all",
        onEndpointKeys: () => {
          throw new Error("ENOSPC: no space left on device");
        },
      }),
    ).rejects.toThrow("ENOSPC");

    // Files are published, but verify flags pusat03's missing key export in G8.
    const pusatMedia = path.join(destDataDir, "media", "tenants", normalised.tenantId, "pusat03-org", "image.png");
    expect(fs.existsSync(pusatMedia)).toBe(true);
    const preRetryVerify = await verifyMigration(manifest, { destDataDir, wrapKey, wave: "all" });
    expect(preRetryVerify.ok).toBe(false);
    expect(preRetryVerify.gates.find((g) => g.gate === "G7")?.ok).toBe(true);
    expect(preRetryVerify.gates.find((g) => g.gate === "G8")?.details?.join("\n")).toContain(
      "pusat03: assigned endpoint key export incomplete",
    );

    // Mutate pusat03's published file to prove key-only retry does not re-publish files or rewrite DB rows.
    fs.writeFileSync(pusatMedia, "live-pusat-bytes");
    const exportedKeys: Array<{ username: string; rawKey: string }> = [];
    const retry = await importWave(manifest, {
      destDataDir,
      wrapKey,
      wave: "all",
      onEndpointKeys: (keys) => {
        exportedKeys.push(...keys.map((k) => ({ username: k.username, rawKey: k.rawKey })));
      },
    });
    expect(retry.ok).toBe(true);
    expect(retry.importedDesks).toEqual(["pusat03"]);
    expect(retry.skippedDesks.sort()).toEqual(["nultron", "tester02", "tester03"]);
    expect(exportedKeys).toEqual([{ username: "pusat03", rawKey: PUSAT_KEY }]);
    expect(fs.readFileSync(pusatMedia, "utf8")).toBe("live-pusat-bytes");

    const postRetryVerify = await verifyMigration(manifest, { destDataDir, wrapKey, wave: "all" });
    expect(postRetryVerify.gates.find((g) => g.gate === "G8")?.ok).toBe(true);

    const third = await importWave(manifest, { destDataDir, wrapKey, wave: "all" });
    expect(third.importedDesks).toEqual([]);
    expect(third.extractedEndpointKeys).toEqual([]);
  });

  it("reclaims orphaned .migration-stage-* directories and stale locks before staging while protecting an active import", async () => {
    const manifest = fixture();
    const destDataDir = temp("dest-stale-stage");
    fs.mkdirSync(destDataDir, { recursive: true });

    // Pre-create an orphaned stage from a prior SIGKILL plus a stale lock pointing to a dead PID.
    const staleStage = path.join(destDataDir, ".migration-stage-stale-sigkill");
    fs.mkdirSync(path.join(staleStage, "media", "tenants"), { recursive: true });
    fs.writeFileSync(path.join(staleStage, "media", "tenants", "orphaned.bin"), "stale staged bytes");
    fs.writeFileSync(path.join(staleStage, "__dest-backup.sqlite"), "stale backup");
    const deadChild = spawnSync(process.execPath, ["-e", ""]);
    expect(deadChild.pid).toBeTruthy();
    fs.writeFileSync(
      path.join(destDataDir, ".migration.lock"),
      JSON.stringify({
        version: 1,
        pid: deadChild.pid,
        token: "dead-sigkill-token",
        stageName: ".migration-stage-stale-sigkill",
        startedAt: Date.now() - 60_000,
      }),
    );

    let stagesDuringImport: string[] = [];
    const imported = await importWave(manifest, {
      destDataDir,
      wrapKey,
      wave: "all",
      onEndpointKeys: () => {
        stagesDuringImport = fs.readdirSync(destDataDir).filter((name) => name.startsWith(".migration-stage-"));
      },
    });
    expect(imported.ok).toBe(true);
    expect(stagesDuringImport).toHaveLength(1);
    expect(stagesDuringImport).not.toContain(".migration-stage-stale-sigkill");
    expect(fs.existsSync(staleStage)).toBe(false);
    expect(fs.readdirSync(destDataDir).filter((name) => name.startsWith(".migration-stage-"))).toEqual([]);
    expect(fs.existsSync(path.join(destDataDir, ".migration.lock"))).toBe(false);

    const verified = await verifyMigration(manifest, { destDataDir, wrapKey, wave: "all" });
    expect(verified.ok).toBe(true);

    // An active lock owned by a live PID must prevent a second invocation from reclaiming its stage.
    const activeDest = temp("dest-active-lock");
    const activeStage = path.join(activeDest, ".migration-stage-active-run");
    const activeSentinel = path.join(activeStage, "in-flight.bin");
    const activeLock = path.join(activeDest, ".migration.lock");
    fs.mkdirSync(activeStage, { recursive: true });
    fs.writeFileSync(activeSentinel, "active staged payload");
    fs.writeFileSync(
      activeLock,
      JSON.stringify({
        version: 1,
        pid: process.pid,
        token: "active-live-token",
        stageName: ".migration-stage-active-run",
        startedAt: Date.now(),
      }),
    );

    await expect(importWave(manifest, { destDataDir: activeDest, wrapKey, wave: "owner" })).rejects.toThrow(
      /already running/i,
    );
    expect(fs.existsSync(activeSentinel)).toBe(true);
    expect(fs.readFileSync(activeSentinel, "utf8")).toBe("active staged payload");
    expect(JSON.parse(fs.readFileSync(activeLock, "utf8"))).toMatchObject({ token: "active-live-token" });
  });
});
