import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_EMBEDDING_MODEL, stubEmbed, type TenantContext } from "@agentforge/core";
import { sql } from "@agentforge/db";
import {
  embedQuery,
  embedTexts,
  embedTextsWithModel,
  indexSourceVectors,
  reembedWorkspaceChunks,
  resetEmbedCircuit,
  retrieveVectorChunks,
  STUB_EMBED_MODEL,
} from "./knowledge-embed";
import { getKnowledgeModels, indexKnowledgeSource, putKnowledgeModels } from "./knowledge";
import { isSealedVectorBody, openVectorBody } from "./knowledge-vector-seal";
import { saveSettings } from "./settings-store";
import { withAssignedGatewayEndpoint } from "./gateway-endpoint-scope";

function tenant(): TenantContext {
  return {
    tenantId: "local-tenant",
    organizationId: "org-rag-test",
    workspaceId: `ws-rag-${crypto.randomUUID()}`,
    userId: "user-rag-test",
    role: "owner",
  };
}

describe("knowledge-embed", () => {
  let previousRuntime: string | undefined;
  let previousSettings: string | undefined;
  let settingsDir: string;

  beforeEach(() => {
    previousRuntime = process.env.AGENTFORGE_RUNTIME;
    previousSettings = process.env.AGENTFORGE_SETTINGS_PATH;
    settingsDir = mkdtempSync(join(tmpdir(), "af-knowledge-embed-"));
    process.env.AGENTFORGE_RUNTIME = "stub";
    process.env.AGENTFORGE_SETTINGS_PATH = settingsDir;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (previousRuntime === undefined) {
      delete process.env.AGENTFORGE_RUNTIME;
    } else {
      process.env.AGENTFORGE_RUNTIME = previousRuntime;
    }
    if (previousSettings === undefined) {
      delete process.env.AGENTFORGE_SETTINGS_PATH;
    } else {
      process.env.AGENTFORGE_SETTINGS_PATH = previousSettings;
    }
    rmSync(settingsDir, { recursive: true, force: true });
  });

  it("stub-embeds texts and ranks matching vectors first", async () => {
    const ctx = tenant();
    const model = DEFAULT_EMBEDDING_MODEL;
    const hit = "vendor concentration risk in the spend table";
    const miss = "a recipe for tomato soup with basil";
    // Retrieval only serves vectors whose source row exists, so seed the two rows.
    const insertSource = sql.prepare(
      `INSERT INTO knowledge_sources (id, workspace_id, name, type, status, chunks, error, created_at)
       VALUES (?, ?, ?, 'Paste', 'Indexed', 1, NULL, ?)`,
    );
    insertSource.run("src-hit", ctx.workspaceId, "hit", Date.now());
    insertSource.run("src-miss", ctx.workspaceId, "miss", Date.now());
    await indexSourceVectors(ctx, "src-hit", [hit], model);
    await indexSourceVectors(ctx, "src-miss", [miss], model);

    const ranked = await retrieveVectorChunks(
      ctx,
      "vendor concentration",
      {
        embeddingModel: model,
        brainModel: "gpt-5.6-luna",
        verifierModel: "deepseek-v4-flash",
      },
      4,
    );

    expect(ranked.length).toBeGreaterThan(0);
    expect(ranked[0]?.body).toContain("vendor");
    expect(ranked[0]?.source).toBe("rag");
    expect(ranked[0]?.score ?? 0).toBeGreaterThan(ranked.find((row) => row.body.includes("tomato"))?.score ?? 0);

    sql.prepare("DELETE FROM knowledge_vectors WHERE workspace_id = ?").run(ctx.workspaceId);
    sql.prepare("DELETE FROM knowledge_sources WHERE workspace_id = ?").run(ctx.workspaceId);
  });

  it("returns empty retrieve for blank query", async () => {
    const ctx = tenant();
    expect(
      await retrieveVectorChunks(ctx, "   ", {
        embeddingModel: DEFAULT_EMBEDDING_MODEL,
        brainModel: "gpt-5.6-luna",
        verifierModel: "deepseek-v4-flash",
      }),
    ).toEqual([]);
  });

  it("stubEmbed batch matches cosine helper dims", async () => {
    const [a, b] = await embedTexts(["alpha", "beta"], DEFAULT_EMBEDDING_MODEL);
    expect(a).toEqual(stubEmbed("alpha"));
    expect(b).toEqual(stubEmbed("beta"));
  });

  it("retries one live timeout, then marks the source embed_local without a second flight", async () => {
    const previous = process.env.AGENTFORGE_RUNTIME;
    process.env.AGENTFORGE_RUNTIME = "ai";
    saveSettings({ openaiApiKey: "sk-test-embed-key-0001" });
    resetEmbedCircuit();
    const original = globalThis.fetch;
    let fetches = 0;
    globalThis.fetch = (async () => {
      fetches += 1;
      const error = new Error("The operation was aborted due to timeout");
      error.name = "TimeoutError";
      throw error;
    }) as typeof fetch;
    try {
      const ctx = tenant();
      const [first, second] = await Promise.all([
        embedTextsWithModel(["vendor concentration"], DEFAULT_EMBEDDING_MODEL),
        embedTextsWithModel(["another note"], DEFAULT_EMBEDDING_MODEL),
      ]);
      expect(fetches).toBe(2);
      expect(first.model).toBe(STUB_EMBED_MODEL);
      expect(first.degraded).toBe(true);
      expect(second.degraded).toBe(true);
      expect(second.vectors[0]).toEqual(stubEmbed("another note"));

      const saved = await indexKnowledgeSource(ctx, {
        id: "src-timeout",
        name: "Timed out",
        type: "Paste",
        text: "Vendor concentration stayed on a local index.",
      });
      expect(saved.status).toBe("Indexed");
      expect(saved.error).toBe("embed_local");
      const row = sql
        .prepare("SELECT status, error FROM knowledge_sources WHERE workspace_id = ? AND id = ?")
        .get(ctx.workspaceId, "src-timeout") as { status: string; error: string };
      expect(row.status).toBe("Indexed");
      expect(row.error).toBe("embed_local");
      expect(fetches).toBe(2);
    } finally {
      globalThis.fetch = original;
      resetEmbedCircuit();
      if (previous === undefined) {
        delete process.env.AGENTFORGE_RUNTIME;
      } else {
        process.env.AGENTFORGE_RUNTIME = previous;
      }
    }
  });

  it("does not retry a 400 from the embeddings endpoint", async () => {
    process.env.AGENTFORGE_RUNTIME = "ai";
    saveSettings({ openaiApiKey: "sk-test-embed-key-0001" });
    resetEmbedCircuit();
    const original = globalThis.fetch;
    let fetches = 0;
    globalThis.fetch = (async () => {
      fetches += 1;
      return new Response("no", { status: 400 });
    }) as typeof fetch;
    try {
      const result = await embedTextsWithModel(["alpha"], DEFAULT_EMBEDDING_MODEL);
      expect(fetches).toBe(1);
      expect(result.degraded).toBe(true);
      expect(result.model).toBe(STUB_EMBED_MODEL);
    } finally {
      globalThis.fetch = original;
      resetEmbedCircuit();
      process.env.AGENTFORGE_RUNTIME = "stub";
    }
  });

  it("keeps stub runtime off the degraded path", async () => {
    resetEmbedCircuit();
    const original = globalThis.fetch;
    let fetches = 0;
    globalThis.fetch = (async () => {
      fetches += 1;
      throw new Error("should not fetch");
    }) as typeof fetch;
    try {
      const result = await embedTextsWithModel(["alpha"], DEFAULT_EMBEDDING_MODEL);
      expect(fetches).toBe(0);
      expect(result.degraded).toBe(false);
      expect(result.model).toBe(STUB_EMBED_MODEL);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("seeds knowledge models from catalog defaults then persists overrides", () => {
    const ctx = tenant();
    const seeded = getKnowledgeModels(ctx);
    expect(seeded.embeddingModel.length).toBeGreaterThan(0);
    expect(seeded.brainModel.length).toBeGreaterThan(0);
    expect(seeded.verifierModel.length).toBeGreaterThan(0);

    const saved = putKnowledgeModels(ctx, {
      embeddingModel: "text-embedding-3-large",
      brainModel: "gpt-5.6-sol",
      verifierModel: "minimax-m3",
    });
    expect(saved).toEqual({
      embeddingModel: "text-embedding-3-large",
      brainModel: "gpt-5.6-sol",
      verifierModel: "minimax-m3",
    });
    expect(getKnowledgeModels(ctx)).toEqual(saved);
    sql.prepare("DELETE FROM knowledge_settings WHERE workspace_id = ?").run(ctx.workspaceId);
  });

  it("masks PII in outbound /embeddings payloads for chunks and queries while keeping raw text locally", async () => {
    const previous = process.env.AGENTFORGE_RUNTIME;
    process.env.AGENTFORGE_RUNTIME = "ai";
    const ctx = tenant();
    saveSettings({ openaiApiKey: "sk-test-embed-key-0001" }, ctx);
    resetEmbedCircuit();
    const sentInputs: string[][] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { input: string[] };
      sentInputs.push(parsed.input);
      return new Response(
        JSON.stringify({
          data: parsed.input.map((_item, index) => ({ embedding: [0.1 * (index + 1), 0.2, 0.3] })),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    try {
      const insertSource = sql.prepare(
        `INSERT INTO knowledge_sources (id, workspace_id, name, type, status, chunks, error, created_at)
         VALUES (?, ?, ?, 'Paste', 'Indexed', 1, NULL, ?)`,
      );
      insertSource.run("src-pii", ctx.workspaceId, "pii", Date.now());

      const rawChunk = "Kirim ringkasan ke Rina Wijaya di alex.rivera@example.com, NIK 3273010101900001";
      await indexSourceVectors(ctx, "src-pii", [rawChunk], DEFAULT_EMBEDDING_MODEL);
      await embedQuery("Contact alex.rivera@example.com or 081234567890", DEFAULT_EMBEDDING_MODEL, ctx);

      expect(sentInputs[0]).toEqual(["Kirim ringkasan ke [name] di [email], NIK [nik]"]);
      expect(sentInputs[1]).toEqual(["Contact [email] or [phone]"]);

      const stored = sql
        .prepare("SELECT body FROM knowledge_vectors WHERE workspace_id = ? AND source_id = ?")
        .get(ctx.workspaceId, "src-pii") as { body: string } | undefined;
      expect(stored?.body).toBeDefined();
      expect(isSealedVectorBody(stored?.body ?? "")).toBe(true);
      expect(openVectorBody(stored?.body ?? "")).toBe(rawChunk);
    } finally {
      globalThis.fetch = original;
      resetEmbedCircuit();
      sql.prepare("DELETE FROM knowledge_vectors WHERE workspace_id = ?").run(ctx.workspaceId);
      sql.prepare("DELETE FROM knowledge_sources WHERE workspace_id = ?").run(ctx.workspaceId);
      if (previous === undefined) {
        delete process.env.AGENTFORGE_RUNTIME;
      } else {
        process.env.AGENTFORGE_RUNTIME = previous;
      }
    }
  });


  it("sends only the portal-issued key to an assigned embedding endpoint, never the company key in settings", async () => {
    process.env.AGENTFORGE_RUNTIME = "ai";
    const ctx = tenant();
    saveSettings({ openaiApiKey: "sk-company-key-must-never-cross" }, ctx);
    resetEmbedCircuit();
    const calls: Array<{ url: string; authorization: string | null }> = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url: String(input), authorization: headers.Authorization ?? null });
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
      const inputs = Array.isArray(parsed.input) ? parsed.input : [];
      return new Response(
        JSON.stringify({ data: inputs.map((_, index) => ({ index, embedding: [0.1, 0.2, 0.3] })) }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    try {
      const endpoint = "https://assigned-gateway.example/v1";
      const result = await withAssignedGatewayEndpoint(
        endpoint,
        () => embedTextsWithModel(["vendor concentration"], DEFAULT_EMBEDDING_MODEL, ctx),
        "sk-issued-for-assigned-endpoint",
      );
      expect(result.model).toBe(DEFAULT_EMBEDDING_MODEL);
      expect(result.degraded).toBe(false);
      expect(calls).toEqual([
        {
          url: "https://assigned-gateway.example/v1/embeddings",
          authorization: "Bearer sk-issued-for-assigned-endpoint",
        },
      ]);
      expect(JSON.stringify(calls)).not.toContain("sk-company-key-must-never-cross");
    } finally {
      globalThis.fetch = original;
      resetEmbedCircuit();
      process.env.AGENTFORGE_RUNTIME = "stub";
    }
  });

  it("uses the portal-issued embedding key even when settings has no OpenAI key", async () => {
    process.env.AGENTFORGE_RUNTIME = "ai";
    const ctx = tenant();
    resetEmbedCircuit();
    const authorizations: Array<string | null> = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (_input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      authorizations.push(headers.Authorization ?? null);
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
      const inputs = Array.isArray(parsed.input) ? parsed.input : [];
      return new Response(
        JSON.stringify({ data: inputs.map((_, index) => ({ index, embedding: [0.1, 0.2, 0.3] })) }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    try {
      const result = await withAssignedGatewayEndpoint(
        "https://assigned-gateway.example/v1",
        () => embedTextsWithModel(["vendor concentration"], DEFAULT_EMBEDDING_MODEL, ctx),
        "sk-issued-without-settings-key",
      );
      expect(result.model).toBe(DEFAULT_EMBEDDING_MODEL);
      expect(result.degraded).toBe(false);
      expect(authorizations).toEqual(["Bearer sk-issued-without-settings-key"]);
    } finally {
      globalThis.fetch = original;
      resetEmbedCircuit();
      process.env.AGENTFORGE_RUNTIME = "stub";
    }
  });

  it("re-embeds only visible sources and never wipes a colleague's private Chat vectors", async () => {
    const dbm = await import("@agentforge/db");
    await import("./tenant-state-db");
    const { agentService } = await import("./tenant");
    const label = crypto.randomUUID().slice(0, 8);
    const alice = await dbm.ensurePortalOwner(dbm.db, {
      tenantId: `tenant-reembed-${label}`,
      orgId: `org-reembed-${label}`,
      userId: `usr-reembed-${label}-alice`,
      role: "member",
    });
    const bob = await dbm.ensurePortalOwner(dbm.db, {
      tenantId: `tenant-reembed-${label}`,
      orgId: `org-reembed-${label}`,
      userId: `usr-reembed-${label}-bob`,
      role: "member",
    });
    const chat = await agentService.ensureDefaultChat(alice);
    const bobThreadId = `thread-reembed-${label}`;
    sql
      .prepare(
        `INSERT INTO threads (id, organization_id, workspace_id, agent_id, user_id, title, created_at)
         VALUES (?, ?, ?, ?, ?, 'Bob private thread', ?)`,
      )
      .run(bobThreadId, bob.organizationId, bob.workspaceId, chat.agent.id, bob.userId, Date.now());

    const sharedId = `src-reembed-shared-${label}`;
    const bobCardId = `src-reembed-bob-${label}`;
    const createdAt = Date.now();
    const insertSource = sql.prepare(
      `INSERT INTO knowledge_sources (id, workspace_id, name, type, status, chunks, error, created_at, origin_kind, origin_id)
       VALUES (?, ?, ?, 'Paste', 'Indexed', 1, NULL, ?, ?, ?)`,
    );
    insertSource.run(sharedId, alice.workspaceId, "Shared source", createdAt, null, null);
    insertSource.run(bobCardId, alice.workspaceId, "Bob private card", createdAt, "thread", bobThreadId);
    const insertChunk = sql.prepare("INSERT INTO knowledge_chunks (source_id, workspace_id, body) VALUES (?, ?, ?)");
    insertChunk.run(sharedId, alice.workspaceId, "shared reembedded beacon");
    insertChunk.run(bobCardId, alice.workspaceId, "bob private replacement must never happen");
    const insertVector = sql.prepare(
      `INSERT INTO knowledge_vectors (id, workspace_id, source_id, chunk_index, body, embedding, model, created_at)
       VALUES (?, ?, ?, 0, ?, '[0.1,0.2,0.3]', 'stub-fnv-32', ?)`,
    );
    insertVector.run(`vec-shared-${label}`, alice.workspaceId, sharedId, "old shared vector", createdAt);
    insertVector.run(`vec-bob-${label}`, alice.workspaceId, bobCardId, "bob private vector", createdAt);

    vi.stubEnv("AGENTFORGE_SERVER", "1");
    vi.stubEnv("AGENTFORGE_SECRETS_KEY", "3f8a1c05d97e26b4084fa3c1e5d7290b6c48af13e02d95b7ca6318fd4e7092a5");
    await reembedWorkspaceChunks(alice, STUB_EMBED_MODEL);

    const sharedRows = sql
      .prepare("SELECT body FROM knowledge_vectors WHERE workspace_id = ? AND source_id = ?")
      .all(alice.workspaceId, sharedId) as Array<{ body: string }>;
    expect(sharedRows).toHaveLength(1);
    expect(openVectorBody(sharedRows[0]?.body ?? "")).toBe("shared reembedded beacon");

    const bobRows = sql
      .prepare("SELECT body FROM knowledge_vectors WHERE workspace_id = ? AND source_id = ?")
      .all(alice.workspaceId, bobCardId) as Array<{ body: string }>;
    expect(bobRows).toHaveLength(1);
    expect(openVectorBody(bobRows[0]?.body ?? "")).toBe("bob private vector");
  });

  it("does not resurrect vectors when a source disappears while re-embedding", async () => {
    process.env.AGENTFORGE_RUNTIME = "ai";
    const ctx = tenant();
    saveSettings({ openaiApiKey: "sk-test-embed-key-0001" }, ctx);
    resetEmbedCircuit();
    const sourceId = `src-deleted-mid-reembed-${crypto.randomUUID()}`;
    const createdAt = Date.now();
    sql
      .prepare(
        `INSERT INTO knowledge_sources (id, workspace_id, name, type, status, chunks, error, created_at)
         VALUES (?, ?, 'deleted mid-reembed', 'Paste', 'Indexed', 1, NULL, ?)`,
      )
      .run(sourceId, ctx.workspaceId, createdAt);
    sql
      .prepare("INSERT INTO knowledge_chunks (source_id, workspace_id, body) VALUES (?, ?, ?)")
      .run(sourceId, ctx.workspaceId, "deleted source beacon");

    const original = globalThis.fetch;
    globalThis.fetch = (async (_input, init) => {
      sql.prepare("DELETE FROM knowledge_sources WHERE workspace_id = ? AND id = ?").run(ctx.workspaceId, sourceId);
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
      const inputs = Array.isArray(parsed.input) ? parsed.input : [];
      return new Response(
        JSON.stringify({ data: inputs.map((_, index) => ({ index, embedding: [0.1, 0.2, 0.3] })) }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    try {
      await reembedWorkspaceChunks(ctx, DEFAULT_EMBEDDING_MODEL);
      const count = sql
        .prepare("SELECT count(*) AS n FROM knowledge_vectors WHERE workspace_id = ? AND source_id = ?")
        .get(ctx.workspaceId, sourceId) as { n: number };
      expect(count.n).toBe(0);
    } finally {
      globalThis.fetch = original;
      resetEmbedCircuit();
      sql.prepare("DELETE FROM knowledge_vectors WHERE workspace_id = ? AND source_id = ?").run(ctx.workspaceId, sourceId);
      sql.prepare("DELETE FROM knowledge_chunks WHERE workspace_id = ? AND source_id = ?").run(ctx.workspaceId, sourceId);
      process.env.AGENTFORGE_RUNTIME = "stub";
    }
  });

  it("lazily migrates an owner's stale private Chat vectors after a colleague switches the workspace embedding model without breaking privacy", async () => {
    const dbm = await import("@agentforge/db");
    await import("./entitlement-db");
    await import("./tenant-state-db");
    const { runGatewayCheck } = await import("./gateway-gate");
    const { resetSpendGuardState } = await import("./spend-guard");
    const { agentService } = await import("./tenant");
    const { SqliteBuiltinBackend } = await import("./knowledge/backends/builtin");
    const builtinBackend = new SqliteBuiltinBackend();
    const label = crypto.randomUUID().slice(0, 8);
    const alice = await dbm.ensurePortalOwner(dbm.db, {
      tenantId: `tenant-lazy-${label}`,
      orgId: `org-lazy-${label}`,
      userId: `usr-lazy-${label}-alice`,
      role: "member",
    });
    const bob = await dbm.ensurePortalOwner(dbm.db, {
      tenantId: `tenant-lazy-${label}`,
      orgId: `org-lazy-${label}`,
      userId: `usr-lazy-${label}-bob`,
      role: "member",
    });
    const chat = await agentService.ensureDefaultChat(alice);
    const bobThreadId = `thread-lazy-${label}`;
    sql
      .prepare(
        `INSERT INTO threads (id, organization_id, workspace_id, agent_id, user_id, title, created_at)
         VALUES (?, ?, ?, ?, ?, 'Bob private chat', ?)`,
      )
      .run(bobThreadId, bob.organizationId, bob.workspaceId, chat.agent.id, bob.userId, Date.now());

    vi.stubEnv("AGENTFORGE_SERVER", "1");
    vi.stubEnv("AGENTFORGE_RUNTIME", "ai");
    vi.stubEnv("AGENTFORGE_SECRETS_KEY", "3f8a1c05d97e26b4084fa3c1e5d7290b6c48af13e02d95b7ca6318fd4e7092a5");
    saveSettings({ openaiApiKey: "sk-test-lazy-reembed-0001" }, alice);
    resetEmbedCircuit();
    resetSpendGuardState();

    const MODEL_A = "text-embedding-3-small";
    const MODEL_B = "text-embedding-3-large";
    putKnowledgeModels(alice, {
      embeddingModel: MODEL_A,
      brainModel: "gpt-5.6-luna",
      verifierModel: "deepseek-v4-flash",
    });

    let embeddingFetches = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input, init) => {
      if (String(input).endsWith("/models")) {
        return new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      embeddingFetches += 1;
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { model?: string; input?: string[] };
      const inputs = Array.isArray(parsed.input) ? parsed.input : [];
      // Distinct geometries per model; semantic hit for Bob's card uses a vector orthogonal to shared text.
      const data = inputs.map((text, index) => {
        const isBobSemantic = text.includes("emerald nebula") || text.includes("green starcloud");
        const vec =
          parsed.model === MODEL_B
            ? isBobSemantic
              ? [0, 1, 0]
              : [1, 0, 0]
            : isBobSemantic
              ? [0, 0, 1]
              : [1, 0, 0];
        return { index, embedding: vec };
      });
      return new Response(JSON.stringify({ data }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const sharedId = `src-lazy-shared-${label}`;
    const bobCardId = `src-lazy-bob-${label}`;
    try {
      const createdAt = Date.now();
      const insertSource = sql.prepare(
        `INSERT INTO knowledge_sources (id, workspace_id, name, type, status, chunks, error, created_at, origin_kind, origin_id)
         VALUES (?, ?, ?, 'Paste', 'Indexed', 1, NULL, ?, ?, ?)`,
      );
      insertSource.run(sharedId, alice.workspaceId, "Shared handbook", createdAt, null, null);
      insertSource.run(bobCardId, alice.workspaceId, "Bob private note", createdAt, "thread", bobThreadId);
      const insertChunk = sql.prepare("INSERT INTO knowledge_chunks (source_id, workspace_id, body) VALUES (?, ?, ?)");
      insertChunk.run(sharedId, alice.workspaceId, "quarterly budget guidance");
      insertChunk.run(bobCardId, alice.workspaceId, "secret emerald nebula dossier");

      await indexSourceVectors(alice, sharedId, ["quarterly budget guidance"], MODEL_A);
      await indexSourceVectors(bob, bobCardId, ["secret emerald nebula dossier"], MODEL_A);

      // Alice switches workspace model A -> B and re-embeds. Shared moves to B; Bob's private card stays on A.
      putKnowledgeModels(alice, {
        embeddingModel: MODEL_B,
        brainModel: "gpt-5.6-luna",
        verifierModel: "deepseek-v4-flash",
      });
      await reembedWorkspaceChunks(alice, MODEL_B);

      const bobModelBefore = sql
        .prepare("SELECT model FROM knowledge_vectors WHERE workspace_id = ? AND source_id = ?")
        .get(alice.workspaceId, bobCardId) as { model: string } | undefined;
      expect(bobModelBefore?.model).toBe(MODEL_A);

      // Before the hosted gateway key is verified, lazy migration must fail closed (0 paid embed calls).
      const fetchesBeforeGate = embeddingFetches;
      await builtinBackend.retrieve(bob, "green starcloud", { limit: 4 });
      const bobModelWhileGateClosed = sql
        .prepare("SELECT model FROM knowledge_vectors WHERE workspace_id = ? AND source_id = ?")
        .get(alice.workspaceId, bobCardId) as { model: string } | undefined;
      expect(bobModelWhileGateClosed?.model).toBe(MODEL_A);
      // Only the query embedding ran; lazy re-embedding did NOT run while the gateway gate was closed.
      expect(embeddingFetches - fetchesBeforeGate).toBe(1);

      // Verify the hosted gateway key so paid lazy migration is admitted.
      const gate = await runGatewayCheck({ openaiApiKey: "sk-test-lazy-reembed-0001" }, { tenant: alice });
      expect(gate.allowed).toBe(true);

      // When the desk spend cap is exhausted, lazy migration must also fail closed without migrating.
      vi.stubEnv("AGENTFORGE_DAILY_SPEND_CAP_USD", "0.01");
      resetSpendGuardState();
      const fetchesBeforeCap = embeddingFetches;
      await builtinBackend.retrieve(bob, "green starcloud", { limit: 4 });
      const bobModelUnderCap = sql
        .prepare("SELECT model FROM knowledge_vectors WHERE workspace_id = ? AND source_id = ?")
        .get(alice.workspaceId, bobCardId) as { model: string } | undefined;
      expect(bobModelUnderCap?.model).toBe(MODEL_A);
      expect(embeddingFetches - fetchesBeforeCap).toBe(1);
      delete process.env.AGENTFORGE_DAILY_SPEND_CAP_USD;
      resetSpendGuardState();

      // Alice searching under B must neither see nor migrate Bob's private card.
      const aliceHit = await builtinBackend.retrieve(alice, "green starcloud", { limit: 4 });
      expect(aliceHit.chunks.some((chunk) => chunk.sourceId === bobCardId)).toBe(false);
      const bobModelAfterAlice = sql
        .prepare("SELECT model FROM knowledge_vectors WHERE workspace_id = ? AND source_id = ?")
        .get(alice.workspaceId, bobCardId) as { model: string } | undefined;
      expect(bobModelAfterAlice?.model).toBe(MODEL_A);

      // Bob's semantic query (no lexical overlap with "emerald nebula") lazily migrates Bob's card to B and recalls it.
      const bobHit = await builtinBackend.retrieve(bob, "green starcloud", { limit: 4 });
      expect(bobHit.vectorModel).toBe(MODEL_B);
      expect(bobHit.chunks.some((chunk) => chunk.sourceId === bobCardId)).toBe(true);
      const bobModelAfterBob = sql
        .prepare("SELECT model FROM knowledge_vectors WHERE workspace_id = ? AND source_id = ?")
        .get(alice.workspaceId, bobCardId) as { model: string } | undefined;
      expect(bobModelAfterBob?.model).toBe(MODEL_B);

      // Even if NO shared source vectors exist under B (only Bob's private card under A), Bob's query still recovers it.
      sql.prepare("DELETE FROM knowledge_vectors WHERE workspace_id = ? AND source_id = ?").run(alice.workspaceId, sharedId);
      sql
        .prepare("UPDATE knowledge_vectors SET model = ?, embedding = '[0,0,1]' WHERE workspace_id = ? AND source_id = ?")
        .run(MODEL_A, alice.workspaceId, bobCardId);
      const bobSoloHit = await builtinBackend.retrieve(bob, "green starcloud", { limit: 4 });
      expect(bobSoloHit.vectorModel).toBe(MODEL_B);
      expect(bobSoloHit.chunks.some((chunk) => chunk.sourceId === bobCardId)).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
      resetEmbedCircuit();
      delete process.env.AGENTFORGE_DAILY_SPEND_CAP_USD;
      resetSpendGuardState();
      sql.prepare("DELETE FROM knowledge_vectors WHERE workspace_id = ?").run(alice.workspaceId);
      sql.prepare("DELETE FROM knowledge_chunks WHERE workspace_id = ?").run(alice.workspaceId);
      sql.prepare("DELETE FROM knowledge_sources WHERE workspace_id = ?").run(alice.workspaceId);
      sql.prepare("DELETE FROM knowledge_settings WHERE workspace_id = ?").run(alice.workspaceId);
      sql.prepare("DELETE FROM threads WHERE id = ?").run(bobThreadId);
    }
  });

});
