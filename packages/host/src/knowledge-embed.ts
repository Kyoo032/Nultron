import {
  DEFAULT_OPENAI_BASE_URL,
  cosineSimilarity,
  explainRunUsd,
  hasLiveProvider,
  maskPii,
  parseEmbeddingResponse,
  resolveProviderKeys,
  resolveRuntimeMode,
  stubEmbed,
  type KnowledgeModels,
  type TenantContext,
  type UnpricedReason,
} from "@agentforge/core";
import { sql } from "@agentforge/db";
import { loadSettings, type SettingsScope } from "./settings-store";
import { loadPricingCatalog } from "./account-usage";
import { requireGatewayAllowedFor } from "./gateway-gate";
import { ftsSourceFilter } from "./knowledge-text";
import { andVisibleSource, andVisibleSourceId } from "./knowledge-visibility";
import { isSealedVectorBody, openVectorBody, sealVectorBody } from "./knowledge-vector-seal";
import {
  SpendGuardError,
  admitGenerativeSpendOnly,
  admitInternalGenerativeCall,
  checkSpendSpike,
  withInternalGenerativeRateScope,
} from "./spend-guard";
import { recordUsage } from "./tenant-usage";
import { log } from "./log";

const EMBED_BATCH = 16;

/**
 * Model id every locally-computed fallback vector is stored under. `stubEmbed` is a 32-dim FNV-1a
 * word hash — a different geometry from any real embedding model — so filing it under the configured
 * model id would make a workspace look embedded when it is not, and would mix two incompatible
 * spaces under one id the day the real endpoint comes back. It gets its own id instead.
 */
export const STUB_EMBED_MODEL = "stub-fnv-32";

/** Vectors plus the model id they must be stored (and later queried) under. */
export type EmbeddedTexts = { vectors: number[][]; model: string; degraded?: boolean };

/** Stable source-row code when a live embed fell back to local vectors. The row stays Indexed. */
export const EMBED_LOCAL_ERROR = "embed_local";
/**
 * Embeddings sit on the hot path of every chat message and every KB write. Offline, a black-holed
 * endpoint must cost one short wait, not one per call: after a failure the endpoint is treated as
 * down for EMBED_DOWN_MS and every batch goes straight to local stub vectors.
 */
const EMBED_TIMEOUT_MS = 4_000;
const EMBED_DOWN_MS = 5 * 60 * 1000;
let embedDownUntil = 0;
/** One live attempt at a time. A second caller waits, then stubs if the first opened the circuit. */
let liveTail: Promise<void> = Promise.resolve();

/** Test hook. */
export function resetEmbedCircuit(): void {
  embedDownUntil = 0;
  liveTail = Promise.resolve();
}

function enqueueLive<T>(run: () => Promise<T>): Promise<T> {
  const turn = liveTail.then(run, run);
  liveTail = turn.then(
    () => undefined,
    () => undefined,
  );
  return turn;
}

function isRetryableEmbedError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  if (error.name === "TimeoutError" || error.name === "AbortError") {
    return true;
  }
  if (/embeddings 4\d\d/.test(error.message) || /length mismatch/.test(error.message)) {
    return false;
  }
  if (/embeddings \d{3}/.test(error.message) || error.name === "TypeError") {
    return true;
  }
  return /aborted due to timeout|network|fetch failed/i.test(error.message);
}

function workspaceId(tenant: TenantContext): string {
  return tenant.workspaceId;
}

function isStubEmbedding(scope?: SettingsScope): boolean {
  const settings = loadSettings(scope);
  return (
    resolveRuntimeMode({
      settingsHasKey: hasLiveProvider(settings),
      envRuntime: process.env.AGENTFORGE_RUNTIME,
    }) === "stub"
  );
}

function isTenantContext(scope: SettingsScope | undefined): scope is TenantContext {
  return (
    typeof scope === "object" &&
    scope !== null &&
    typeof (scope as Partial<TenantContext>).tenantId === "string" &&
    typeof (scope as Partial<TenantContext>).organizationId === "string" &&
    typeof (scope as Partial<TenantContext>).workspaceId === "string"
  );
}

/**
 * Record one completed live `/embeddings` batch in the tenant usage ledger so cumulative daily /
 * monthly spend caps and plan allowances account for knowledge indexing and retrieval calls.
 *
 * When the gateway reports token counts, refreshes the pricing catalog on a cold/expired cache via
 * `loadPricingCatalog(baseUrl)` (keyed per gateway) so cheap embeddings are priced accurately
 * instead of falling back to the $0.05 unpriced reserve. Strictly positive sub-microdollar
 * estimates apply a conservative 1-microdollar floor so short embeddings still accumulate toward
 * cumulative caps, while genuine zero-cost models remain 0 and catalog outages/omitted token
 * counts land as unpriced.
 */
async function recordEmbeddingBatchUsage(
  scope: SettingsScope | undefined,
  model: string,
  baseUrl: string,
  body: unknown,
): Promise<void> {
  if (!isTenantContext(scope)) {
    return;
  }
  const rawUsage =
    body && typeof body === "object" && "usage" in body && body.usage && typeof body.usage === "object"
      ? (body.usage as { prompt_tokens?: unknown; total_tokens?: unknown })
      : null;
  const rawTokens =
    typeof rawUsage?.prompt_tokens === "number" && Number.isFinite(rawUsage.prompt_tokens) && rawUsage.prompt_tokens > 0
      ? Math.floor(rawUsage.prompt_tokens)
      : typeof rawUsage?.total_tokens === "number" && Number.isFinite(rawUsage.total_tokens) && rawUsage.total_tokens > 0
        ? Math.floor(rawUsage.total_tokens)
        : null;
  const responseModel =
    body && typeof body === "object" && "model" in body && typeof (body as { model?: unknown }).model === "string"
      ? (body as { model: string }).model.trim() || model
      : model;
  try {
    let costUsdMicros: number | null = null;
    let unpricedReason: UnpricedReason | undefined;
    if (rawTokens === null) {
      unpricedReason = "usage_unknown";
    } else {
      const catalog = await loadPricingCatalog(baseUrl);
      if (!catalog) {
        unpricedReason = "catalog_unavailable";
      } else {
        const estimate = explainRunUsd({ model: responseModel, inputTokens: rawTokens, outputTokens: 0 }, catalog);
        if (estimate.usd === null) {
          unpricedReason = estimate.reason;
        } else if (estimate.usd > 0) {
          // Conservative 1-microdollar floor so positive sub-microdollar embedding batches still
          // accumulate toward cumulative caps instead of rounding down to zero.
          costUsdMicros = Math.max(1, Math.round(estimate.usd * 1_000_000));
        } else {
          costUsdMicros = 0;
        }
      }
    }
    const row = recordUsage(scope, {
      mode: "knowledge",
      model: responseModel,
      unit: "tokens",
      quantity: rawTokens ?? 0,
      inputTokens: rawTokens ?? 0,
      outputTokens: 0,
      costUsdMicros,
      ...(unpricedReason ? { unpricedReason } : {}),
    });
    if (row) {
      void checkSpendSpike(scope).catch(() => undefined);
    }
  } catch {
    // Ledger failures must never break a completed embedding batch.
  }
}

async function liveEmbedBatch(texts: string[], model: string, scope?: SettingsScope): Promise<number[][]> {
  const settings = loadSettings(scope);
  const key = resolveProviderKeys(settings).openai;
  if (!key) {
    return texts.map((text) => stubEmbed(text));
  }
  // Pinned endpoint only: the gateway key rides this request, so a stored `openaiBaseUrl` must
  // never decide where it goes. `resolveProviderKeys` is the single source of that URL.
  const base = (resolveProviderKeys(settings).openaiBaseUrl || DEFAULT_OPENAI_BASE_URL).replace(/\/+$/, "");
  const maskedTexts = texts.map((text) => maskPii(text));
  const res = await fetch(`${base}/embeddings`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ model, input: maskedTexts }),
    // Same rule as every other key-bearing call: never follow a redirect with the bearer token
    // attached (docs/internal/security-owasp-2026-09.md, A10-4). A 3xx is not ok, so it throws.
    redirect: "manual",
    signal: AbortSignal.timeout(EMBED_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`embeddings ${res.status}`);
  }
  const body = (await res.json()) as unknown;
  const parsed = parseEmbeddingResponse(body);
  if (parsed.length !== maskedTexts.length) {
    throw new Error("embeddings response length mismatch");
  }
  await recordEmbeddingBatchUsage(scope, model, base, body);
  return parsed;
}

function allStubbed(texts: string[], degraded: boolean): EmbeddedTexts {
  return { vectors: texts.map((text) => stubEmbed(text)), model: STUB_EMBED_MODEL, degraded };
}

async function embedLive(
  texts: string[],
  model: string,
  scope?: SettingsScope,
  beforeLiveBatch?: () => () => void,
): Promise<EmbeddedTexts> {
  if (Date.now() < embedDownUntil) {
    return allStubbed(texts, true);
  }
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += EMBED_BATCH) {
    const batch = texts.slice(i, i + EMBED_BATCH);
    const releaseBatch = beforeLiveBatch?.();
    try {
      try {
        out.push(...(await liveEmbedBatch(batch, model, scope)));
      } catch (error) {
        let failure: unknown = error;
        if (isRetryableEmbedError(error)) {
          try {
            out.push(...(await liveEmbedBatch(batch, model, scope)));
            continue;
          } catch (retryError) {
            failure = retryError;
          }
        }
        embedDownUntil = Date.now() + EMBED_DOWN_MS;
        log.warn("knowledge_embed_unavailable", {
          localVectorMinutes: EMBED_DOWN_MS / 60_000,
          detail: failure instanceof Error ? failure.message.slice(0, 80) : "error",
        });
        return allStubbed(texts, true);
      }
    } finally {
      releaseBatch?.();
    }
  }
  return { vectors: out, model, degraded: false };
}

async function embedTextsWithBatchGate(
  texts: string[],
  model: string,
  scope?: SettingsScope,
  beforeLiveBatch?: () => () => void,
): Promise<EmbeddedTexts> {
  if (texts.length === 0) {
    return { vectors: [], model, degraded: false };
  }
  if (isStubEmbedding(scope)) {
    return allStubbed(texts, false);
  }
  if (Date.now() < embedDownUntil) {
    return allStubbed(texts, true);
  }
  return enqueueLive(() => embedLive(texts, model, scope, beforeLiveBatch));
}

/**
 * Embed a batch and say which model id the result belongs to. A run that falls back part-way is
 * re-stubbed whole: one source's vectors must share one geometry, or cosine across them is noise.
 *
 * `scope` is the tenant and desk whose gateway key pays for the call; without it the read falls back to
 * the machine-wide selection, which is the wrong desk's key (or none at all).
 */
export async function embedTextsWithModel(
  texts: string[],
  model: string,
  scope?: SettingsScope,
): Promise<EmbeddedTexts> {
  return embedTextsWithBatchGate(texts, model, scope);
}

export async function embedTexts(texts: string[], model: string, scope?: SettingsScope): Promise<number[][]> {
  return (await embedTextsWithModel(texts, model, scope)).vectors;
}

/** A query vector plus the model id it was actually produced by. */
export type EmbeddedQuery = { vector: number[]; model: string };

/**
 * Embed one query and say which model produced the vector.
 *
 * The model id is the whole point: offline (no key, or the circuit open) the answer is a 32-dim
 * `stub-fnv-32` vector, and `cosineSimilarity` truncates to the shorter side — so comparing it
 * against 1536-dim rows would score 32 of 1536 dimensions and call the noise a match. Callers use
 * the returned id to pick the rows this vector may legally be compared against.
 */
export async function embedQuery(query: string, model: string, scope?: SettingsScope): Promise<EmbeddedQuery> {
  if (model === STUB_EMBED_MODEL) {
    return { vector: stubEmbed(query), model: STUB_EMBED_MODEL };
  }
  try {
    const { vectors, model: used } = await embedTextsWithBatchGate(
      [query],
      model,
      scope,
      isTenantContext(scope) ? () => admitGenerativeSpendOnly(scope) : undefined,
    );
    const vec = vectors[0];
    return vec ? { vector: vec, model: used } : { vector: stubEmbed(query), model: STUB_EMBED_MODEL };
  } catch (error) {
    if (error instanceof SpendGuardError) {
      return { vector: stubEmbed(query), model: STUB_EMBED_MODEL };
    }
    throw error;
  }
}

export function deleteVectorsForSource(tenant: TenantContext, sourceId: string): void {
  sql
    .prepare("DELETE FROM knowledge_vectors WHERE workspace_id = ? AND source_id = ?")
    .run(workspaceId(tenant), sourceId);
}

/**
 * Per-workspace monotonic re-embed generation. Bumped whenever `reembedWorkspaceChunks` starts so
 * an older in-flight re-embed job for a superseded model cannot overwrite shared-source vectors
 * written by a newer re-embed job.
 */
const workspaceReembedGeneration = new Map<string, number>();

export async function indexSourceVectors(
  tenant: TenantContext,
  sourceId: string,
  chunks: string[],
  model: string,
  /** When given, vectors are written only if the source row still exists with this created_at. */
  expectSourceCreatedAt?: number,
  /** When given, vectors are written only if no newer workspace re-embed has started. */
  expectReembedGeneration?: number,
): Promise<{ degraded: boolean }> {
  if (chunks.length === 0) {
    return { degraded: false };
  }
  let degraded = false;
  try {
    // The id the vectors are *stored* under is the one the embedder actually used, which is
    // `stub-fnv-32` whenever the live endpoint was unavailable — never the configured model.
    const embedded = await embedTextsWithModel(chunks, model, tenant);
    degraded = embedded.degraded === true;
    const { vectors: embeddings, model: storedModel } = embedded;
    const insert = sql.prepare(
      `INSERT INTO knowledge_vectors (id, workspace_id, source_id, chunk_index, body, embedding, model, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const createdAt = Date.now();
    const ws = workspaceId(tenant);
    const tx = sql.transaction(() => {
      if (
        expectReembedGeneration !== undefined &&
        workspaceReembedGeneration.get(ws) !== expectReembedGeneration
      ) {
        // A newer workspace re-embed superseded this run; do not overwrite newer model vectors.
        return;
      }
      if (expectSourceCreatedAt !== undefined) {
        const row = sql
          .prepare("SELECT created_at FROM knowledge_sources WHERE workspace_id = ? AND id = ?")
          .get(ws, sourceId) as { created_at: number } | undefined;
        if (!row || row.created_at !== expectSourceCreatedAt) {
          // Deleted or re-indexed while we were embedding: the newer version owns the vectors.
          return;
        }
      }
      sql.prepare("DELETE FROM knowledge_vectors WHERE workspace_id = ? AND source_id = ?").run(ws, sourceId);
      for (let i = 0; i < chunks.length; i += 1) {
        const embedding = embeddings[i];
        const chunk = chunks[i];
        if (!embedding || chunk === undefined) {
          continue;
        }
        insert.run(
          crypto.randomUUID(),
          ws,
          sourceId,
          i,
          sealVectorBody(chunk),
          JSON.stringify(embedding),
          storedModel,
          createdAt,
        );
      }
    });
    // BEGIN IMMEDIATE: this transaction reads then writes. A deferred transaction would take the
    // write lock only at the first write, and that read-to-write upgrade fails instantly with
    // SQLITE_BUSY under a second writer. IMMEDIATE takes the write lock up front, so a busy
    // database makes it wait on the busy handler instead of failing.
    tx.immediate();
  } catch (error) {
    // Embed / write failure must not fail the source — FTS already indexed it — but it is never silent.
    log.warn("knowledge_embed_vectors_not_written", {
      sourceId,
      detail: error instanceof Error ? error.message.slice(0, 120) : "error",
    });
  }
  return { degraded };
}

/**
 * True when `sourceId` already has a complete, sealed vector set matching `chunks` and `model` —
 * so rebuilding a Knowledge Map never wastes gateway embedding calls or spend budget on
 * already-current sources.
 */
function sourceVectorsUpToDate(
  workspace: string,
  sourceId: string,
  chunks: readonly string[],
  model: string,
): boolean {
  const existing = sql
    .prepare(
      `SELECT model, chunk_index, body
       FROM knowledge_vectors
       WHERE workspace_id = ? AND source_id = ?
       ORDER BY chunk_index`,
    )
    .all(workspace, sourceId) as Array<{
    model: string;
    chunk_index: number;
    body: string;
  }>;
  if (existing.length !== chunks.length) {
    return false;
  }
  for (let i = 0; i < chunks.length; i += 1) {
    const row = existing[i];
    if (
      !row ||
      row.model !== model ||
      row.chunk_index !== i ||
      !isSealedVectorBody(row.body) ||
      openVectorBody(row.body) !== chunks[i]
    ) {
      return false;
    }
  }
  return true;
}

export async function reembedWorkspaceChunks(tenant: TenantContext, model: string): Promise<void> {
  const ws = workspaceId(tenant);
  const generation = (workspaceReembedGeneration.get(ws) ?? 0) + 1;
  workspaceReembedGeneration.set(ws, generation);
  const visible = andVisibleSourceId(tenant, "knowledge_chunks.source_id");
  const rows = sql
    .prepare(
      `SELECT knowledge_chunks.source_id AS source_id, knowledge_chunks.body AS body,
              knowledge_sources.created_at AS source_created_at
       FROM knowledge_chunks
       JOIN knowledge_sources
         ON knowledge_sources.id = knowledge_chunks.source_id
        AND knowledge_sources.workspace_id = knowledge_chunks.workspace_id
       WHERE knowledge_chunks.workspace_id = ?${visible.sql}
       ORDER BY knowledge_chunks.source_id, knowledge_chunks.rowid`,
    )
    .all(ws, ...visible.params) as Array<{ source_id: string; body: string; source_created_at: number }>;
  const bySource = new Map<string, { chunks: string[]; sourceCreatedAt: number }>();
  for (const row of rows) {
    const entry = bySource.get(row.source_id) ?? { chunks: [], sourceCreatedAt: row.source_created_at };
    entry.chunks.push(row.body);
    bySource.set(row.source_id, entry);
  }
  // There is deliberately no workspace-wide vector wipe here. `indexSourceVectors` replaces exactly
  // one visible source's rows inside its created_at-checked transaction; on a hosted desk a colleague's
  // private Chat vectors are outside that set and stay untouched. Sources that already hold a
  // complete, sealed vector set for `model` and this source revision are skipped to avoid redundant
  // gateway embedding calls.
  for (const [sourceId, entry] of bySource) {
    if (workspaceReembedGeneration.get(ws) !== generation) {
      break;
    }
    if (sourceVectorsUpToDate(ws, sourceId, entry.chunks, model)) {
      continue;
    }
    await indexSourceVectors(tenant, sourceId, entry.chunks, model, entry.sourceCreatedAt, generation);
  }
}

const MAX_LAZY_REEMBED_SOURCES = 32;
export const STAGING_MODEL_PREFIX = "__staging__:";

function stagingModelFor(sourceCreatedAt: number, targetModel: string): string {
  return `${STAGING_MODEL_PREFIX}${sourceCreatedAt}:${targetModel}`;
}

/**
 * Lazily migrate visible sources whose vectors are still stored under an older embedding model to
 * `targetModel`.
 *
 * When colleague A changes the workspace embedding model on a hosted desk, `reembedWorkspaceChunks`
 * intentionally leaves colleague B's private Chat cards untouched so A never reads or wipes B's
 * vectors. On B's next retrieval, this migrates only B's visible stale sources to `targetModel`
 * (preserving existing vectors on failure or degraded fallback) so private Chat cards are never
 * stranded on the old model.
 *
 * For multi-batch sources (`> EMBED_BATCH` chunks), completed batches are durably staged in
 * `knowledge_vectors` under `stagingModelFor(sourceCreatedAt, targetModel)` (invisible to retrieval
 * queries) and swapped atomically once the full chunk set finishes, so a mid-source spend-cap stop
 * resumes at the first unfinished chunk on a later search without double-charging completed batches.
 */
export async function reembedStaleVisibleSources(tenant: TenantContext, targetModel: string): Promise<number> {
  // Never downgrade existing vectors to the local fallback stub geometry, and skip work when no
  // live embedder is available or the endpoint circuit is open.
  if (targetModel === STUB_EMBED_MODEL || isStubEmbedding(tenant) || Date.now() < embedDownUntil) {
    return 0;
  }
  const ws = workspaceId(tenant);
  const generation = workspaceReembedGeneration.get(ws);
  const visible = andVisibleSource(tenant);
  const stale = sql
    .prepare(
      `SELECT DISTINCT knowledge_sources.id AS source_id, knowledge_sources.created_at AS source_created_at
       FROM knowledge_sources
       JOIN knowledge_vectors
         ON knowledge_vectors.source_id = knowledge_sources.id
        AND knowledge_vectors.workspace_id = knowledge_sources.workspace_id
       WHERE knowledge_sources.workspace_id = ?
         AND knowledge_vectors.model != ?
         AND knowledge_vectors.model NOT LIKE ?${visible.sql}
         AND NOT EXISTS (
           SELECT 1 FROM knowledge_vectors existing
           WHERE existing.workspace_id = knowledge_sources.workspace_id
             AND existing.source_id = knowledge_sources.id
             AND existing.model = ?
         )
       LIMIT ${MAX_LAZY_REEMBED_SOURCES}`,
    )
    .all(ws, targetModel, `${STAGING_MODEL_PREFIX}%`, ...visible.params, targetModel) as Array<{
    source_id: string;
    source_created_at: number;
  }>;
  if (stale.length === 0) {
    return 0;
  }
  try {
    // Paid lazy migration must honor gateway gate, entitlement, generative RPM, and desk spend
    // cap regardless of which route entered retrieval (fail-closed: skip migration, keep search).
    requireGatewayAllowedFor(tenant);
  } catch {
    return 0;
  }
  const chunkQuery = sql.prepare(
    `SELECT body FROM knowledge_chunks
     WHERE knowledge_chunks MATCH ? AND workspace_id = ? AND source_id = ?
     ORDER BY rowid`,
  );
  const stagedQuery = sql.prepare(
    `SELECT chunk_index, body, embedding FROM knowledge_vectors
     WHERE workspace_id = ? AND source_id = ? AND model = ?
     ORDER BY chunk_index`,
  );
  const insert = sql.prepare(
    `INSERT INTO knowledge_vectors (id, workspace_id, source_id, chunk_index, body, embedding, model, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const deleteStagedChunk = sql.prepare(
    `DELETE FROM knowledge_vectors
     WHERE workspace_id = ? AND source_id = ? AND model = ? AND chunk_index = ?`,
  );
  let migrated = 0;
  const runRebuild = async (): Promise<number> => {
    for (const row of stale) {
      if (workspaceReembedGeneration.get(ws) !== generation) {
        break;
      }
      const chunks = (
        chunkQuery.all(ftsSourceFilter(row.source_id), ws, row.source_id) as Array<{ body: string }>
      ).map((chunk) => chunk.body);
      if (chunks.length === 0) {
        continue;
      }
      const stagingModel = stagingModelFor(row.source_created_at, targetModel);
      const stagedVectors = new Map<number, number[]>();
      const stagedRows = stagedQuery.all(ws, row.source_id, stagingModel) as Array<{
        chunk_index: number;
        body: string;
        embedding: string;
      }>;
      for (const staged of stagedRows) {
        if (
          staged.chunk_index < 0 ||
          staged.chunk_index >= chunks.length ||
          !isSealedVectorBody(staged.body) ||
          openVectorBody(staged.body) !== chunks[staged.chunk_index]
        ) {
          continue;
        }
        try {
          const parsed = JSON.parse(staged.embedding) as unknown;
          if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((n) => typeof n === "number" && Number.isFinite(n))) {
            stagedVectors.set(staged.chunk_index, parsed);
          }
        } catch {
          // Corrupt staged vector is ignored and re-embedded cleanly.
        }
      }
      const pendingIndices: number[] = [];
      for (let i = 0; i < chunks.length; i += 1) {
        if (!stagedVectors.has(i)) {
          pendingIndices.push(i);
        }
      }
      let completedSource = true;
      let abortedRebuild = false;
      try {
        for (let offset = 0; offset < pendingIndices.length; offset += EMBED_BATCH) {
          if (workspaceReembedGeneration.get(ws) !== generation) {
            completedSource = false;
            abortedRebuild = true;
            break;
          }
          const batchIndices = pendingIndices.slice(offset, offset + EMBED_BATCH);
          const batchTexts = batchIndices.map((idx) => chunks[idx] ?? "");
          // Admit each live `/embeddings` batch against the current ledger and release its
          // reservation after metering so multi-source / multi-batch rebuilds never exceed caps.
          const embedded = await embedTextsWithBatchGate(batchTexts, targetModel, tenant, () =>
            admitInternalGenerativeCall(tenant, { bucket: "text" }),
          );
          // Preserve existing vectors (and any already-staged batches) when live embedding degrades.
          if (embedded.degraded || embedded.model !== targetModel || embedded.vectors.length !== batchIndices.length) {
            completedSource = false;
            abortedRebuild = true;
            break;
          }
          for (let j = 0; j < batchIndices.length; j += 1) {
            const idx = batchIndices[j];
            const vec = embedded.vectors[j];
            if (idx !== undefined && vec) {
              stagedVectors.set(idx, vec);
            }
          }
          // When more batches remain for this source, durably stage this completed batch so a
          // later spend-cap refusal resumes at the next unfinished chunk instead of re-charging.
          if (offset + EMBED_BATCH < pendingIndices.length) {
            const stagedAt = Date.now();
            const stageTx = sql.transaction(() => {
              if (workspaceReembedGeneration.get(ws) !== generation) {
                return;
              }
              const current = sql
                .prepare("SELECT created_at FROM knowledge_sources WHERE workspace_id = ? AND id = ?")
                .get(ws, row.source_id) as { created_at: number } | undefined;
              if (!current || current.created_at !== row.source_created_at) {
                return;
              }
              for (let j = 0; j < batchIndices.length; j += 1) {
                const idx = batchIndices[j];
                const vec = embedded.vectors[j];
                const chunk = idx !== undefined ? chunks[idx] : undefined;
                if (idx === undefined || !vec || chunk === undefined) {
                  continue;
                }
                deleteStagedChunk.run(ws, row.source_id, stagingModel, idx);
                insert.run(
                  crypto.randomUUID(),
                  ws,
                  row.source_id,
                  idx,
                  sealVectorBody(chunk),
                  JSON.stringify(vec),
                  stagingModel,
                  stagedAt,
                );
              }
            });
            stageTx.immediate();
          }
        }
        if (!completedSource || stagedVectors.size !== chunks.length) {
          if (abortedRebuild) {
            break;
          }
          continue;
        }
        const createdAt = Date.now();
        let wrote = false;
        const tx = sql.transaction(() => {
          if (workspaceReembedGeneration.get(ws) !== generation) {
            return;
          }
          const current = sql
            .prepare("SELECT created_at FROM knowledge_sources WHERE workspace_id = ? AND id = ?")
            .get(ws, row.source_id) as { created_at: number } | undefined;
          if (!current || current.created_at !== row.source_created_at) {
            return;
          }
          sql
            .prepare("DELETE FROM knowledge_vectors WHERE workspace_id = ? AND source_id = ?")
            .run(ws, row.source_id);
          for (let i = 0; i < chunks.length; i += 1) {
            const embedding = stagedVectors.get(i);
            const chunk = chunks[i];
            if (!embedding || chunk === undefined) {
              continue;
            }
            insert.run(
              crypto.randomUUID(),
              ws,
              row.source_id,
              i,
              sealVectorBody(chunk),
              JSON.stringify(embedding),
              targetModel,
              createdAt,
            );
          }
          wrote = true;
        });
        tx.immediate();
        if (wrote) {
          migrated += 1;
        }
      } catch (error) {
        if (error instanceof SpendGuardError) {
          break;
        }
        log.warn("knowledge_lazy_reembed_failed", {
          sourceId: row.source_id,
          detail: error instanceof Error ? error.message.slice(0, 120) : "error",
        });
        break;
      }
    }
    return migrated;
  };
  try {
    return await withInternalGenerativeRateScope(tenant, "text", runRebuild);
  } catch {
    return migrated;
  }
}

export function countVectorsForModel(tenant: TenantContext, model: string): number {
  const row = sql
    .prepare("SELECT count(*) AS n FROM knowledge_vectors WHERE workspace_id = ? AND model = ?")
    .get(workspaceId(tenant), model) as { n: number };
  return row.n;
}

/**
 * Which set of vectors answers a query for `model`: its own rows when it has any, otherwise the
 * local `stub-fnv-32` rows so an offline workspace still retrieves, and null when there are neither.
 */
export function resolveVectorModel(tenant: TenantContext, model: string): string | null {
  if (countVectorsForModel(tenant, model) > 0) {
    return model;
  }
  if (model !== STUB_EMBED_MODEL && countVectorsForModel(tenant, STUB_EMBED_MODEL) > 0) {
    return STUB_EMBED_MODEL;
  }
  return null;
}

/** A cosine hit from `knowledge_vectors`. The backend adds the source name before serving it. */
export type VectorHit = {
  body: string;
  sourceId: string;
  chunkIndex: number;
  score: number;
  source: "rag" | "fts";
};

const MIN_COSINE = 0.12;

/**
 * Shortest token that counts as a shared word for a stub hit. Three is the same bar an FTS
 * phrase uses (`FTS_MIN_WORD` in `knowledge-text.ts`): one- and two-letter tokens are noise.
 */
const STUB_TERM_MIN = 3;

/** Words `stubEmbed` actually buckets, minus the short tokens FTS would also ignore. */
function stubTerms(text: string): Set<string> {
  const terms = new Set<string>();
  for (const word of text.toLowerCase().split(/\W+/)) {
    if (word.length >= STUB_TERM_MIN) {
      terms.add(word);
    }
  }
  return terms;
}

function bodySharesStubTerm(body: string, wanted: Set<string>): boolean {
  if (wanted.size === 0) {
    return false;
  }
  for (const word of body.toLowerCase().split(/\W+/)) {
    if (wanted.has(word)) {
      return true;
    }
  }
  return false;
}

/** Vector hits plus the model id whose rows were searched (null when none were). */
export type VectorSearch = { hits: VectorHit[]; model: string | null };

/**
 * Cosine search over `knowledge_vectors`, answered from one geometry only.
 *
 * The model the query *asked* for and the model it was *embedded* with are two different things
 * offline. Rows are chosen by the latter: a stub query searches stub rows or nothing at all, and a
 * real-model query searches that model's rows or nothing at all. Mixing them compares a truncated
 * prefix of two unrelated spaces, which reliably clears the cosine floor with pure noise.
 *
 * `preferredModel` lets a caller that already paid for `resolveVectorModel` skip the second lookup.
 *
 * A `stub-fnv-32` row is not a semantic embedding. Each word lands in one of 32 buckets, so a
 * one-word query that shares a bucket with any word in a short passage scores about 0.30 and
 * clears `MIN_COSINE`. A word that really is in the passage scores the same, so a higher floor
 * cannot tell them apart. Stub hits stay only when the query and the passage also share a word.
 * A live model's rows are unchanged: cosine alone, floor 0.12.
 */
function hasStaleVisibleSources(tenant: TenantContext, targetModel: string): boolean {
  const ws = workspaceId(tenant);
  const visible = andVisibleSource(tenant);
  const row = sql
    .prepare(
      `SELECT 1
       FROM knowledge_sources
       JOIN knowledge_vectors
         ON knowledge_vectors.source_id = knowledge_sources.id
        AND knowledge_vectors.workspace_id = knowledge_sources.workspace_id
       WHERE knowledge_sources.workspace_id = ?
         AND knowledge_vectors.model != ?
         AND knowledge_vectors.model NOT LIKE ?${visible.sql}
         AND NOT EXISTS (
           SELECT 1 FROM knowledge_vectors existing
           WHERE existing.workspace_id = knowledge_sources.workspace_id
             AND existing.source_id = knowledge_sources.id
             AND existing.model = ?
         )
       LIMIT 1`,
    )
    .get(ws, targetModel, `${STAGING_MODEL_PREFIX}%`, ...visible.params, targetModel);
  return row !== undefined;
}

/**
 * Resolves the query embedding and searchable vector model for a workspace. When the workspace
 * currently relies on stub or older-model vectors, admits and embeds the question FIRST before
 * attempting live migration so a tight one-batch spend cap never deletes searchable stub vectors
 * before the query itself can be embedded.
 */
export async function prepareVectorQuery(
  tenant: TenantContext,
  trimmed: string,
  models: KnowledgeModels,
  preferredModel?: string | null,
  deps: {
    readonly embedQuery?: typeof embedQuery;
    readonly resolveVectorModel?: typeof resolveVectorModel;
  } = {},
): Promise<{ queryVec: number[]; model: string } | null> {
  const runEmbedQuery = deps.embedQuery ?? embedQuery;
  const runResolveVectorModel = deps.resolveVectorModel ?? resolveVectorModel;
  let preferred = preferredModel === undefined ? runResolveVectorModel(tenant, models.embeddingModel) : preferredModel;
  if (preferred === STUB_EMBED_MODEL && models.embeddingModel !== STUB_EMBED_MODEL) {
    // When searchable local stub vectors exist and a live model is configured, admit and embed
    // the question BEFORE attempting live migration so a tight one-batch spend cap never deletes
    // searchable stub vectors before the query itself can be embedded.
    let gatewayAllowed = true;
    try {
      requireGatewayAllowedFor(tenant);
    } catch {
      gatewayAllowed = false;
    }
    if (!gatewayAllowed || !hasStaleVisibleSources(tenant, models.embeddingModel)) {
      const stubQuery = await runEmbedQuery(trimmed, STUB_EMBED_MODEL, tenant);
      return countVectorsForModel(tenant, stubQuery.model) > 0
        ? { queryVec: stubQuery.vector, model: stubQuery.model }
        : null;
    }
    const liveQuery = await runEmbedQuery(trimmed, models.embeddingModel, tenant);
    if (liveQuery.model === models.embeddingModel) {
      await reembedStaleVisibleSources(tenant, models.embeddingModel);
      if (countVectorsForModel(tenant, models.embeddingModel) > 0) {
        return { queryVec: liveQuery.vector, model: liveQuery.model };
      }
      if (countVectorsForModel(tenant, STUB_EMBED_MODEL) > 0) {
        const stubFallback = await runEmbedQuery(trimmed, STUB_EMBED_MODEL, tenant);
        return { queryVec: stubFallback.vector, model: stubFallback.model };
      }
      return null;
    }
    if (countVectorsForModel(tenant, liveQuery.model) > 0) {
      return { queryVec: liveQuery.vector, model: liveQuery.model };
    }
    return null;
  }
  let checkedStale = false;
  if (!preferred) {
    checkedStale = true;
    const migrated = await reembedStaleVisibleSources(tenant, models.embeddingModel);
    if (migrated > 0) {
      preferred = runResolveVectorModel(tenant, models.embeddingModel);
    }
  }
  if (!preferred) {
    return null;
  }
  const { vector: queryVec, model } = await runEmbedQuery(trimmed, preferred, tenant);
  if (!checkedStale && model === preferred && model === models.embeddingModel) {
    await reembedStaleVisibleSources(tenant, model);
  }
  if (model !== preferred && countVectorsForModel(tenant, model) === 0) {
    return null;
  }
  return { queryVec, model };
}

export async function searchVectors(
  tenant: TenantContext,
  query: string,
  models: KnowledgeModels,
  limit = 4,
  excludeSourceIds: string[] = [],
  preferredModel?: string | null,
): Promise<VectorSearch> {
  const trimmed = query.trim();
  if (!trimmed) {
    return { hits: [], model: null };
  }
  const prepared = await prepareVectorQuery(tenant, trimmed, models, preferredModel);
  if (!prepared) {
    return { hits: [], model: null };
  }
  const { queryVec, model } = prepared;
  // Built once. Null means this query was embedded by a live model, so cosine is the only gate.
  const stubQuery = model === STUB_EMBED_MODEL ? stubTerms(trimmed) : null;
  const skip =
    excludeSourceIds.length > 0 ? ` AND source_id NOT IN (${excludeSourceIds.map(() => "?").join(", ")})` : "";
  const ws = workspaceId(tenant);
  // Hosted: the same subselect also leaves out a colleague's Chat card, so its vectors are never read.
  const visible = andVisibleSource(tenant);
  // Only vectors whose source row still exists: a vector orphaned by a mid-embed delete is never served.
  const rows = sql
    .prepare(
      `SELECT body, embedding, source_id, chunk_index FROM knowledge_vectors
       WHERE workspace_id = ? AND model = ?
         AND source_id IN (SELECT id FROM knowledge_sources WHERE workspace_id = ?${visible.sql})${skip}`,
    )
    .all(ws, model, ws, ...visible.params, ...excludeSourceIds) as Array<{
    body: string;
    embedding: string;
    source_id: string;
    chunk_index: number;
  }>;

  const ranked = rows
    .map((row) => {
      let embedding: number[] = [];
      try {
        const parsed = JSON.parse(row.embedding) as unknown;
        embedding = Array.isArray(parsed)
          ? parsed.filter((value): value is number => typeof value === "number" && Number.isFinite(value))
          : [];
      } catch {
        embedding = [];
      }
      return {
        body: openVectorBody(row.body),
        sourceId: row.source_id,
        chunkIndex: row.chunk_index,
        score: cosineSimilarity(queryVec, embedding),
      };
    })
    .filter((item) => item.score >= MIN_COSINE && (stubQuery === null || bodySharesStubTerm(item.body, stubQuery)))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
  return { hits: ranked.map((item) => ({ ...item, source: "rag" as const })), model };
}

/** `searchVectors` for callers that only want the hits. */
export async function retrieveVectorChunks(
  tenant: TenantContext,
  query: string,
  models: KnowledgeModels,
  limit = 4,
  excludeSourceIds: string[] = [],
): Promise<VectorHit[]> {
  return (await searchVectors(tenant, query, models, limit, excludeSourceIds)).hits;
}
