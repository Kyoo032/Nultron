import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sql } from "@agentforge/db";
import type { TenantContext } from "@agentforge/core";
import {
  addFileSource,
  addPastedSource,
  deleteSource,
  deleteSourceByOrigin,
  listSources,
  sweepOrphanSources,
} from "./knowledge";
import { upsertEdges, upsertNodes } from "./knowledge-graph";
import { mediaRoot } from "./media-root";
import { tenantDataDir } from "./tenant-paths";
import { upsertWorkSource } from "./knowledge-ingest";
import { artifactWorkCard, mediaWorkCard } from "./work-cards";

/**
 * What a delete has to take with it. Before this, a removed source or thread kept its graph node,
 * every edge touching it, its retrieval rows and — for an upload — the raw bytes on disk, and the
 * only origin kind with any removal path at all was `thread`.
 */

function tenant(): TenantContext {
  return {
    tenantId: "local-tenant",
    organizationId: `org-cascade-${crypto.randomUUID()}`,
    workspaceId: `ws-cascade-${crypto.randomUUID()}`,
    userId: "user-cascade",
    role: "owner",
  };
}

function recordRetrieval(ctx: TenantContext, sourceId: string, threadId: string): void {
  sql
    .prepare(
      `INSERT INTO knowledge_retrievals (id, workspace_id, thread_id, run_id, source_id, chunk_index, score, backend, created_at)
       VALUES (?, ?, ?, NULL, ?, 0, 0.5, 'builtin', ?)`,
    )
    .run(crypto.randomUUID(), ctx.workspaceId, threadId, sourceId, Date.now());
}

function counts(ctx: TenantContext): { nodes: number; edges: number; retrievals: number } {
  const one = (statement: string): number => (sql.prepare(statement).get(ctx.workspaceId) as { n: number }).n;
  return {
    nodes: one("SELECT count(*) AS n FROM knowledge_graph_nodes WHERE workspace_id = ?"),
    edges: one("SELECT count(*) AS n FROM knowledge_graph_edges WHERE workspace_id = ?"),
    retrievals: one("SELECT count(*) AS n FROM knowledge_retrievals WHERE workspace_id = ?"),
  };
}

function seedArtifact(ctx: TenantContext, id: string, meta: Record<string, unknown> = {}): void {
  sql
    .prepare(
      `INSERT INTO artifacts (id, workspace_id, mode, kind, title, mime, body, meta, size_bytes, created_at, updated_at)
       VALUES (?, ?, 'data', 'analysis', 'Spend analysis', 'text/markdown', 'body', ?, 4, ?, ?)`,
    )
    .run(id, ctx.workspaceId, JSON.stringify(meta), Date.now(), Date.now());
}

function seedMedia(ctx: TenantContext, id: string): void {
  sql
    .prepare("INSERT OR IGNORE INTO organizations (id, name, slug, industry_pack, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(ctx.organizationId, "Cascade org", ctx.organizationId, "generic", Date.now());
  sql
    .prepare(
      `INSERT INTO media (id, organization_id, user_id, kind, mime, size_bytes, storage_path, url, created_at)
       VALUES (?, ?, ?, 'image', 'image/png', 12, ?, ?, ?)`,
    )
    .run(id, ctx.organizationId, ctx.userId, `${ctx.organizationId}/${id}.png`, `/api/v1/media/${id}/file`, Date.now());
}

describe("knowledge delete cascade", () => {
  let previousRuntime: string | undefined;
  let previousSettings: string | undefined;
  let settingsDir: string;

  beforeEach(() => {
    previousRuntime = process.env.AGENTFORGE_RUNTIME;
    previousSettings = process.env.AGENTFORGE_SETTINGS_PATH;
    settingsDir = mkdtempSync(join(tmpdir(), "af-knowledge-cascade-"));
    process.env.AGENTFORGE_RUNTIME = "stub";
    process.env.AGENTFORGE_SETTINGS_PATH = settingsDir;
  });

  afterEach(() => {
    restore("AGENTFORGE_RUNTIME", previousRuntime);
    restore("AGENTFORGE_SETTINGS_PATH", previousSettings);
    rmSync(settingsDir, { recursive: true, force: true });
  });

  it("takes the graph node, its edges and its retrieval rows with the source", async () => {
    const ctx = tenant();
    const source = await addPastedSource(ctx, "Relay hub", "The Tarrow Ridge relay hub processes 41337 parcels/hour.");
    const threadId = crypto.randomUUID();
    upsertNodes(ctx, [
      { id: source.id, kind: "source", label: source.name },
      { id: threadId, kind: "thread", label: "Citation probe" },
    ]);
    upsertEdges(ctx, [
      { from: source.id, to: threadId, kind: "retrieved", weight: 2 },
      { from: source.id, to: threadId, kind: "cites", weight: 1 },
    ]);
    recordRetrieval(ctx, source.id, threadId);
    recordRetrieval(ctx, source.id, threadId);
    expect(counts(ctx)).toEqual({ nodes: 2, edges: 2, retrievals: 2 });

    expect(deleteSource(ctx, source.id)).toBe(true);
    // The thread node stays (that thread still exists); everything naming the source is gone, and
    // the Retrieved stage of the loop chart is finally allowed to go down.
    expect(counts(ctx)).toEqual({ nodes: 1, edges: 0, retrievals: 0 });
  });

  it("deletes the raw upload bytes with the file source", async () => {
    const ctx = tenant();
    const source = await addFileSource(ctx, {
      filename: "kbmm file.txt",
      mime: "text/plain",
      bytes: Buffer.from("The Alder Point beacon flashes 77 times per minute."),
    });
    // Phase 6 moved uploads out of the media root and into the tenant's data directory, where they
    // are a counted job root: inside the media root the file backend measured them but no write
    // ever moved the counter, so a tenant's usage jumped only on an operator's recompute.
    const dir = join(tenantDataDir(ctx.tenantId), "knowledge", ctx.organizationId);
    expect(readdirSync(dir).filter((entry) => entry.startsWith(`${source.id}-`))).toHaveLength(1);

    expect(deleteSource(ctx, source.id)).toBe(true);
    expect(readdirSync(dir).filter((entry) => entry.startsWith(`${source.id}-`))).toHaveLength(0);
    // A second delete finds neither row nor bytes and still does not throw.
    expect(deleteSource(ctx, source.id)).toBe(false);
    expect(existsSync(join(dir, `${source.id}-kbmm_file.txt`))).toBe(false);
  });

  it("deletes bytes a pre-Phase-6 desk left in the media root", async () => {
    // The upgrade case. An owner who removes a source believing they removed the document has to be
    // right about that whether the bytes were written before or after the move.
    const ctx = tenant();
    const source = await addFileSource(ctx, {
      filename: "old notes.txt",
      mime: "text/plain",
      bytes: Buffer.from("The old beacon is still on the old disk."),
    });
    const legacy = join(mediaRoot(), "knowledge", ctx.organizationId);
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, `${source.id}-old_notes.txt`), "stale copy");

    expect(deleteSource(ctx, source.id)).toBe(true);
    expect(existsSync(join(legacy, `${source.id}-old_notes.txt`))).toBe(false);
  });

  it("sweeps media work cards whose media row is gone and keeps the ones that still have one", async () => {
    const ctx = tenant();
    const liveMedia = crypto.randomUUID();
    const deadMedia = crypto.randomUUID();
    seedMedia(ctx, liveMedia);
    for (const mediaId of [liveMedia, deadMedia]) {
      await upsertWorkSource(
        ctx,
        mediaWorkCard({
          kind: "image",
          mediaId,
          prompt: `poster for ${mediaId}`,
          aspect: "16:9",
          model: "gpt-image-2",
          url: `/api/v1/media/${mediaId}/file`,
        }),
      );
    }
    expect(listSources(ctx)).toHaveLength(2);

    expect(sweepOrphanSources(ctx)).toBe(1);
    const left = listSources(ctx);
    expect(left).toHaveLength(1);
    expect(left[0]?.origin).toEqual({ kind: "media", id: liveMedia });
    expect(sweepOrphanSources(ctx)).toBe(0);
  });

  it("sweeps artifact work cards whose artifact is gone", async () => {
    const ctx = tenant();
    const liveArtifact = crypto.randomUUID();
    const deadArtifact = crypto.randomUUID();
    seedArtifact(ctx, liveArtifact);
    for (const artifactId of [liveArtifact, deadArtifact]) {
      await upsertWorkSource(
        ctx,
        artifactWorkCard({
          type: "Data",
          artifactId,
          title: `Analysis ${artifactId.slice(0, 6)}`,
          markdown: "Vendor spend is concentrated in two suppliers.",
        }),
      );
    }
    expect(listSources(ctx)).toHaveLength(2);

    expect(sweepOrphanSources(ctx)).toBe(1);
    expect(listSources(ctx).map((source) => source.origin)).toEqual([{ kind: "artifact", id: liveArtifact }]);
  });

  it("keeps synced data-source cards whose composite origin a live connector owns, sweeps the rest", async () => {
    // Regression: sync writes origin `<source id>/<object key>` so one connector can hold many
    // cards, and the bare `origin_id NOT IN (SELECT id …)` sweep never matched it — every synced
    // card was dropped as an orphan on the next Knowledge read.
    const ctx = tenant();
    const { insertDataSource } = await import("./data-sources/store");
    const { indexKnowledgeSource } = await import("./knowledge");
    const live = insertDataSource({
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      workspaceId: ctx.workspaceId,
      kind: "s3",
      name: "Live bucket",
      config: { endpoint: "https://s3.example.com", region: "us-east-1", bucket: "b" },
      secret: { s3AccessKeyId: "a", s3SecretAccessKey: "b" },
      secretLast4: null,
      tableAllowlist: null,
      createdBy: null,
    });
    const otherOrgSource = insertDataSource({
      tenantId: ctx.tenantId,
      organizationId: `${ctx.organizationId}-other`,
      kind: "s3",
      name: "Other org bucket",
      config: { endpoint: "https://s3.example.com", region: "us-east-1", bucket: "b2" },
      secret: { s3AccessKeyId: "a", s3SecretAccessKey: "b" },
      secretLast4: null,
      tableAllowlist: null,
      createdBy: null,
    });
    await indexKnowledgeSource(ctx, {
      id: `data-source/${live.id}/notes/a.csv`,
      name: "notes/a.csv",
      type: "csv",
      text: "month,total\n2026-10,42\n",
      origin: { kind: "data_source", id: `${live.id}/notes/a.csv` },
    });
    await indexKnowledgeSource(ctx, {
      id: "data-source/ds-dead/notes/b.csv",
      name: "notes/b.csv",
      type: "csv",
      text: "month,total\n2026-11,57\n",
      origin: { kind: "data_source", id: "ds-dead/notes/b.csv" },
    });
    await indexKnowledgeSource(ctx, {
      id: `data-source/${otherOrgSource.id}/notes/c.csv`,
      name: "notes/c.csv",
      type: "csv",
      text: "month,total\n2026-12,99\n",
      origin: { kind: "data_source", id: `${otherOrgSource.id}/notes/c.csv` },
    });
    expect(listSources(ctx)).toHaveLength(3);

    expect(sweepOrphanSources(ctx)).toBe(2);
    const left = listSources(ctx);
    expect(left).toHaveLength(1);
    expect(left[0]?.origin).toEqual({ kind: "data_source", id: `${live.id}/notes/a.csv` });
    expect(sweepOrphanSources(ctx)).toBe(0);
  });

  it("preserves legacy NULL-org connector cards on Knowledge reads until the connector is reassigned or deleted", async () => {
    const ctx = tenant();
    const { insertDataSource } = await import("./data-sources/store");
    const { indexKnowledgeSource } = await import("./knowledge");
    const legacyAssignedLater = insertDataSource({
      tenantId: ctx.tenantId,
      organizationId: null,
      kind: "s3",
      name: "Legacy bucket awaiting org assignment",
      config: { endpoint: "https://s3.example.com", region: "us-east-1", bucket: "legacy-a" },
      secret: { s3AccessKeyId: "a", s3SecretAccessKey: "b" },
      secretLast4: null,
      tableAllowlist: null,
      createdBy: null,
    });
    const legacyDeletedLater = insertDataSource({
      tenantId: ctx.tenantId,
      organizationId: null,
      kind: "s3",
      name: "Legacy bucket later deleted",
      config: { endpoint: "https://s3.example.com", region: "us-east-1", bucket: "legacy-b" },
      secret: { s3AccessKeyId: "a", s3SecretAccessKey: "b" },
      secretLast4: null,
      tableAllowlist: null,
      createdBy: null,
    });
    const otherTenantLegacy = insertDataSource({
      tenantId: `${ctx.tenantId}-foreign`,
      organizationId: null,
      kind: "s3",
      name: "Foreign tenant legacy bucket",
      config: { endpoint: "https://s3.example.com", region: "us-east-1", bucket: "foreign" },
      secret: { s3AccessKeyId: "a", s3SecretAccessKey: "b" },
      secretLast4: null,
      tableAllowlist: null,
      createdBy: null,
    });
    await indexKnowledgeSource(ctx, {
      id: `data-source/${legacyAssignedLater.id}/notes/a.csv`,
      name: "notes/a.csv",
      type: "csv",
      text: "month,total\n2026-10,42\n",
      origin: { kind: "data_source", id: `${legacyAssignedLater.id}/notes/a.csv` },
    });
    await indexKnowledgeSource(ctx, {
      id: `data-source/${legacyDeletedLater.id}/notes/b.csv`,
      name: "notes/b.csv",
      type: "csv",
      text: "month,total\n2026-11,57\n",
      origin: { kind: "data_source", id: `${legacyDeletedLater.id}/notes/b.csv` },
    });
    await indexKnowledgeSource(ctx, {
      id: `data-source/${otherTenantLegacy.id}/notes/c.csv`,
      name: "notes/c.csv",
      type: "csv",
      text: "month,total\n2026-12,99\n",
      origin: { kind: "data_source", id: `${otherTenantLegacy.id}/notes/c.csv` },
    });

    // Same-tenant unassigned legacy connectors keep their cards; foreign-tenant rows are swept.
    expect(sweepOrphanSources(ctx)).toBe(1);
    expect(listSources(ctx).map((s) => s.origin?.id).sort()).toEqual(
      [`${legacyAssignedLater.id}/notes/a.csv`, `${legacyDeletedLater.id}/notes/b.csv`].sort(),
    );

    // Reassigning a legacy connector to a different org sweeps its card from this org's workspace.
    sql
      .prepare("UPDATE data_sources SET organization_id = ? WHERE id = ?")
      .run(`${ctx.organizationId}-other`, legacyAssignedLater.id);
    expect(sweepOrphanSources(ctx)).toBe(1);
    expect(listSources(ctx).map((s) => s.origin?.id)).toEqual([`${legacyDeletedLater.id}/notes/b.csv`]);

    // Deleting the remaining legacy connector sweeps its card too.
    sql.prepare("DELETE FROM data_sources WHERE id = ?").run(legacyDeletedLater.id);
    expect(sweepOrphanSources(ctx)).toBe(1);
    expect(listSources(ctx)).toEqual([]);
  });

  it("self-heals graph rows left by builds that had no cascade", async () => {
    const ctx = tenant();
    const deadSource = crypto.randomUUID();
    const deadThread = crypto.randomUUID();
    upsertNodes(ctx, [
      { id: deadSource, kind: "source", label: "Pasted notes" },
      { id: deadThread, kind: "thread", label: "KBMM citation probe" },
    ]);
    upsertEdges(ctx, [{ from: deadSource, to: deadThread, kind: "cites", weight: 1 }]);
    recordRetrieval(ctx, deadSource, deadThread);
    expect(counts(ctx)).toEqual({ nodes: 2, edges: 1, retrievals: 1 });

    // No source row was ever swept — there is none left to sweep — but the projections still clear.
    expect(sweepOrphanSources(ctx)).toBe(0);
    expect(counts(ctx)).toEqual({ nodes: 0, edges: 0, retrievals: 0 });
  });

  it("removes a thread card by origin and its projections in one call", async () => {
    const ctx = tenant();
    const threadId = crypto.randomUUID();
    const source = await addPastedSource(ctx, "Notes", "Vendor spend is concentrated in two suppliers.");
    upsertNodes(ctx, [{ id: source.id, kind: "source", label: "Notes" }]);
    recordRetrieval(ctx, source.id, threadId);
    expect(deleteSourceByOrigin(ctx, { kind: "thread", id: threadId })).toBe(false);
    expect(deleteSource(ctx, source.id)).toBe(true);
    expect(counts(ctx).retrievals).toBe(0);
  });
});

function restore(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}
