import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "@agentforge/db";
import { cosineSimilarity, type TenantContext } from "@agentforge/core";
import { addPastedSource, retrieveChunks } from "../../knowledge";
import { STUB_EMBED_MODEL } from "../../knowledge-embed";
import { openVectorBody, sealVectorBody } from "../../knowledge-vector-seal";
import {
  CHUNK_INDEX_QUERIES,
  SqliteBuiltinBackend,
  VECTOR_QUERIES,
  cosineWithNormPrefix,
  decodeEmbedding,
  queryNormPrefix,
} from "./builtin";

/** Counts every body decrypt the backend performs; delegates to the real implementation. */
vi.mock("../../knowledge-vector-seal", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../knowledge-vector-seal")>();
  return { ...actual, openVectorBody: vi.fn(actual.openVectorBody) };
});

/**
 * A fixed query vector and model for the lazy-decrypt tests. `null` leaves the real embedder in
 * charge, which is what every other test in this file uses.
 */
const embedOverride: { vector: number[] | null; model: string | null } = { vector: null, model: null };

vi.mock("../../knowledge-embed", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../knowledge-embed")>();
  return {
    ...actual,
    resolveVectorModel: vi.fn((tenant: TenantContext, model: string) =>
      embedOverride.model ?? actual.resolveVectorModel(tenant, model),
    ),
    embedQuery: vi.fn((query: string, model: string, scope?: unknown) =>
      embedOverride.vector && embedOverride.model
        ? Promise.resolve({ vector: embedOverride.vector, model: embedOverride.model })
        : actual.embedQuery(query, model, scope as never),
    ),
  };
});

/**
 * The FTS fallback used to resolve a hit's chunk index by reading every row of `knowledge_chunks`
 * for the hit sources — an unqualified read of an FTS5 table, which SQLite can only answer with a
 * full scan. These tests pin both the plan and the answers it produces.
 */

function tenant(): TenantContext {
  return {
    tenantId: "local-tenant",
    organizationId: "org-builtin-plan",
    workspaceId: `ws-builtin-${crypto.randomUUID()}`,
    userId: "user-builtin-plan",
    role: "owner",
  };
}

function plantedToken(): string {
  return `zorblatt${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
}

function plan(query: string, params: unknown[]): string {
  const rows = sql.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...(params as never[])) as Array<{ detail: string }>;
  return rows.map((row) => row.detail).join(" | ");
}

describe("builtin backend chunk-index lookups", () => {
  let previousRuntime: string | undefined;
  let previousSettings: string | undefined;
  let settingsDir: string;

  beforeEach(() => {
    previousRuntime = process.env.AGENTFORGE_RUNTIME;
    previousSettings = process.env.AGENTFORGE_SETTINGS_PATH;
    settingsDir = mkdtempSync(join(tmpdir(), "af-builtin-plan-"));
    process.env.AGENTFORGE_RUNTIME = "stub";
    process.env.AGENTFORGE_SETTINGS_PATH = settingsDir;
  });

  afterEach(() => {
    restore("AGENTFORGE_RUNTIME", previousRuntime);
    restore("AGENTFORGE_SETTINGS_PATH", previousSettings);
    rmSync(settingsDir, { recursive: true, force: true });
  });

  it("resolves chunk indexes from knowledge_vectors with an indexed lookup", () => {
    const detail = plan(CHUNK_INDEX_QUERIES.vectors(2), ["ws", "s1", "s2"]);
    expect(detail).toMatch(/knowledge_vectors_ws_source_idx/);
    expect(detail).not.toMatch(/SCAN knowledge_vectors\b(?! USING)/);
  });

  it("never reads knowledge_chunks without a MATCH", () => {
    const detail = plan(CHUNK_INDEX_QUERIES.ftsBySource, ['source_id:"s1"', "ws"]);
    // FTS5 reports its MATCH-driven plan as a "VIRTUAL TABLE INDEX" with a non-zero index number;
    // "INDEX 0:" is the full-table scan the old query produced.
    expect(detail).toMatch(/knowledge_chunks VIRTUAL TABLE INDEX/);
    expect(detail).not.toMatch(/knowledge_chunks VIRTUAL TABLE INDEX 0:/);
  });

  it("still reports the right chunk index on the FTS path when vectors exist", async () => {
    const ctx = tenant();
    const token = plantedToken();
    const filler = "q".repeat(900);
    await addPastedSource(ctx, "Two chunk notes", `${filler}\n\nThe code name is ${token}.`);

    const result = await retrieveChunks(ctx, token, 4);
    const hit = result.chunks.find((chunk) => chunk.body.includes(token));
    expect(hit?.chunkIndex).toBe(1);
  });

  it("falls back to rank-among-rowids when a source has no vectors", async () => {
    const ctx = tenant();
    const token = plantedToken();
    const filler = "q".repeat(900);
    await addPastedSource(ctx, "Vectorless notes", `${filler}\n\nThe code name is ${token}.`);
    sql.prepare("DELETE FROM knowledge_vectors WHERE workspace_id = ?").run(ctx.workspaceId);

    const result = await retrieveChunks(ctx, token, 4);
    expect(result.mode).toBe("fts");
    const hit = result.chunks.find((chunk) => chunk.body.includes(token));
    expect(hit?.chunkIndex).toBe(1);
  });
});

describe("builtin backend lazy vector decrypt", () => {
  let previousRuntime: string | undefined;
  let previousSettings: string | undefined;
  let settingsDir: string;

  beforeEach(() => {
    previousRuntime = process.env.AGENTFORGE_RUNTIME;
    previousSettings = process.env.AGENTFORGE_SETTINGS_PATH;
    settingsDir = mkdtempSync(join(tmpdir(), "af-builtin-lazy-"));
    process.env.AGENTFORGE_RUNTIME = "stub";
    process.env.AGENTFORGE_SETTINGS_PATH = settingsDir;
  });

  afterEach(() => {
    embedOverride.vector = null;
    embedOverride.model = null;
    vi.mocked(openVectorBody).mockClear();
    restore("AGENTFORGE_RUNTIME", previousRuntime);
    restore("AGENTFORGE_SETTINGS_PATH", previousSettings);
    rmSync(settingsDir, { recursive: true, force: true });
  });

  /** Deterministic pseudo-random numbers, so a failure reproduces. */
  function rng(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 2 ** 32;
    };
  }

  type Planted = { id: string; body: string; embedding: unknown[] | Buffer; chunkIndex: number };

  /**
   * One visible source holding `count` sealed vectors under `model`, a few with legacy oddities: a
   * non-number entry (the old `.filter` shifted later entries down), a Float32 BLOB, and score ties.
   */
  async function plant(model: string, count: number, bodyFor: (i: number) => string) {
    const ctx = tenant();
    await addPastedSource(ctx, "Lazy decrypt notes", "seed text for a source row");
    const source = sql
      .prepare("SELECT id FROM knowledge_sources WHERE workspace_id = ? LIMIT 1")
      .get(ctx.workspaceId) as { id: string };
    sql.prepare("DELETE FROM knowledge_vectors WHERE workspace_id = ?").run(ctx.workspaceId);
    const random = rng(42);
    const insert = sql.prepare(
      `INSERT INTO knowledge_vectors (id, workspace_id, source_id, chunk_index, body, embedding, model, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const planted: Planted[] = [];
    const tie = Array.from({ length: 32 }, () => random() - 0.2);
    for (let i = 0; i < count; i += 1) {
      let embedding: unknown[] | Buffer = i % 50 === 7 ? [...tie] : Array.from({ length: 32 }, () => random() - 0.2);
      if (i % 37 === 3) {
        (embedding as unknown[]).splice(5, 0, null, "x");
      }
      if (i % 41 === 9) {
        embedding = Buffer.from(new Float32Array((embedding as number[]).map(Number)).buffer);
      }
      const body = bodyFor(i);
      const id = `vec-${String(i).padStart(4, "0")}-${crypto.randomUUID()}`;
      insert.run(
        id,
        ctx.workspaceId,
        source.id,
        i,
        sealVectorBody(body),
        Buffer.isBuffer(embedding) ? embedding : JSON.stringify(embedding),
        model,
        Date.now(),
      );
      planted.push({ id, body, embedding, chunkIndex: i });
    }
    return { ctx, sourceId: source.id, planted };
  }

  /** The pre-lazy algorithm: decrypt every row, filter, stable-sort, slice. */
  function reference(planted: Planted[], query: number[], limit: number, accept: (body: string) => boolean) {
    return planted
      .map((row) => {
        const values = Buffer.isBuffer(row.embedding)
          ? Array.from(new Float32Array(row.embedding.buffer, row.embedding.byteOffset, row.embedding.byteLength / 4))
          : row.embedding;
        const finite = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
        return { body: row.body, chunkIndex: row.chunkIndex, score: cosineSimilarity(query, finite) };
      })
      .filter((row) => row.score >= 0.12 && accept(row.body))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(({ body, chunkIndex, score }) => ({ body, chunkIndex, score }));
  }

  it("decrypts only the top-k bodies for a real embedding model and returns the same top-k", async () => {
    const model = "test-embed-lazy";
    const { ctx, planted } = await plant(model, 300, (i) => `Lazy chunk number ${i} about ledgers.`);
    const query = Array.from({ length: 32 }, (_, i) => Math.sin(i + 1));
    embedOverride.vector = query;
    embedOverride.model = model;
    vi.mocked(openVectorBody).mockClear();

    const limit = 5;
    // `qqzzxv` matches no FTS chunk, so every decrypt counted below is the vector path's.
    const result = await new SqliteBuiltinBackend().retrieve(ctx, "qqzzxv", { limit });
    const vectorChunks = result.chunks.map(({ body, chunkIndex }) => ({ body, chunkIndex }));
    const expected = reference(planted, query, limit, () => true);

    expect(expected).toHaveLength(limit);
    expect(result.vectorModel).toBe(model);
    expect(vectorChunks).toEqual(expected.map(({ body, chunkIndex }) => ({ body, chunkIndex })));
    expect(vi.mocked(openVectorBody).mock.calls.length).toBe(limit);
    expect(vi.mocked(openVectorBody).mock.calls.length).toBeLessThan(planted.length);
  });

  it("stops decrypting once k stub hits share a query term", async () => {
    // Every 10th body shares the query term; the rest score but fail the stub term filter.
    const { ctx, planted } = await plant(STUB_EMBED_MODEL, 300, (i) =>
      i % 10 === 0 ? `quarterly ledger ${i}` : `unrelated filler ${i}`,
    );
    const query = Array.from({ length: 32 }, (_, i) => Math.cos(i + 2));
    embedOverride.vector = query;
    embedOverride.model = STUB_EMBED_MODEL;
    vi.mocked(openVectorBody).mockClear();

    const limit = 4;
    const result = await new SqliteBuiltinBackend().retrieve(ctx, "ledger qqzzxv", { limit });
    const expected = reference(planted, query, limit, (body) => /\bledger\b/.test(body));
    const vectorHits = result.chunks.filter((chunk) => chunk.body.includes("ledger"));
    expect(expected).toHaveLength(limit);

    expect(vectorHits.map(({ body, chunkIndex }) => ({ body, chunkIndex }))).toEqual(
      expected.map(({ body, chunkIndex }) => ({ body, chunkIndex })),
    );
    const decrypts = vi.mocked(openVectorBody).mock.calls.filter(([stored]) => stored.startsWith("{")).length;
    expect(decrypts).toBeLessThan(planted.length);
  });

  it("never selects body in the scoring query and fetches bodies by primary key", () => {
    expect(VECTOR_QUERIES.score(0, "")).not.toMatch(/\bbody\b/);
    const detail = (
      sql.prepare(`EXPLAIN QUERY PLAN ${VECTOR_QUERIES.bodies(3)}`).all("ws", "a", "b", "c") as Array<{
        detail: string;
      }>
    )
      .map((row) => row.detail)
      .join(" | ");
    expect(detail).toMatch(/USING INDEX sqlite_autoindex_knowledge_vectors_1|USING PRIMARY KEY/);
  });

  it("scores bit-identically to cosineSimilarity over the filtered embedding", () => {
    const random = rng(7);
    for (let trial = 0; trial < 200; trial += 1) {
      const query = Array.from({ length: 16 + (trial % 5) }, () => random() - 0.5);
      const raw: unknown[] = Array.from({ length: 12 + (trial % 9) }, () => random() - 0.5);
      if (trial % 3 === 0) raw.splice(trial % raw.length, 0, null, Number.NaN, "7");
      const finite = raw.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
      expect(cosineWithNormPrefix(query, queryNormPrefix(query), raw)).toBe(cosineSimilarity(query, finite));
    }
    expect(cosineWithNormPrefix([1, 2], queryNormPrefix([1, 2]), decodeEmbedding("not json"))).toBe(0);
    expect(cosineWithNormPrefix([1, 2], queryNormPrefix([1, 2]), decodeEmbedding('{"a":1}'))).toBe(0);
    const blob = Buffer.from(new Float32Array([0.5, 0.25]).buffer);
    expect(Array.from(decodeEmbedding(blob) as Float32Array)).toEqual([0.5, 0.25]);

    // Unaligned subarray inside a larger pooled Buffer slab must decode ONLY its own slice bytes.
    const slab = Buffer.alloc(64, 0x3f);
    const unaligned = slab.subarray(3, 3 + 16);
    const dv = new DataView(unaligned.buffer, unaligned.byteOffset, unaligned.byteLength);
    dv.setFloat32(0, 1.5, true);
    dv.setFloat32(4, -0.75, true);
    dv.setFloat32(8, 0.125, true);
    dv.setFloat32(12, 4.0, true);
    expect(Array.from(decodeEmbedding(unaligned) as Float32Array)).toEqual([1.5, -0.75, 0.125, 4.0]);
  });
});

function restore(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}
