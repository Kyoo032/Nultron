# Map — Knowledge ingest loop

Product: both · Instance: main :3000

Last verified: 2026-12-09 on `devin/1796787648-html-redos-linear-scan` (SR-296), for the `htmlToText` extraction step only: HTML parsing is now linear on unterminated openings and remains covered by the legacy-oracle property test plus the 1.5 MB hostile-page regression. Also 2026-12-09 on `devin/1796787656-docx-inflation-cap` (SR-301) for the DOCX zip-bomb rows: `readDocx` measures actual inflated bytes as it streams each needed XML part and aborts at the same cap the declared-size pre-scan uses. Before that: 2026-11-06 at 39cd5f0c plus `fix/sec-005-guard-bypass-not-persisted` (SR-202), for the one sentence on how the bypass is held ("The bypass" paragraph of the injection scan); nothing else on the page was re-read. Before that: 2026-10-22 on `fix/sh-014` from `7c44963`, for the stub word gate on vector hits (SH-014). `MIN_COSINE` stays 0.12 (`knowledge-embed.ts:311`). A `stub-fnv-32` hit also needs a shared word (`STUB_TERM_MIN`, `:317`; filter `:422`). Live-model rows do not. Not driven on `:3000`. Before that: 2026-09-28 for the retrieve miss and the map-id check. A non-empty question with no chunk still writes `## Retrieved sources` (the miss line). A live map that is not JSON is asked once more, then grounded to indexed ids (`takeKnowledgeMapText`, `groundKnowledgeMap`). Earlier: 2026-09-20 at 6984d84; citations re-anchored at e37b3a1.

> **`knowledge.ts` and `knowledge-extract.ts` move often.** Every line number below was re-read at `b482611`, but these two files are rewritten frequently; if a number looks wrong, grep the function name rather than trusting it.

## Overview

A file, a URL, a pasted block or a finished piece of work goes in; a tenant-scoped, retrievable chunk comes out, and a later Chat turn gets it back as a numbered source in its system prompt. Everything is local: SQLite for both the FTS index and the vectors, the pinned gateway for embeddings only.

Two things surprise people. **Only Chat retrieves** — job modes write cards but never read them. And **the injection guard refuses rather than sanitizes**: a source that trips it is stored as a `Failed` row and never becomes retrievable.

## How it works

### Routes

All in `packages/host/src/handlers/knowledge.ts`, registered at `packages/host/src/router.ts:344-359`.

| Method | Path | Handler | Gate |
|---|---|---|---|
| GET | `/api/v1/knowledge` | `handleGetKnowledge` `:125` | open |
| GET | `/api/v1/knowledge/context` | `handleGetKnowledgeContext` `:306` | gated `:311`; retrieves (and embeds) only when given a `query`, 2026-10-02 |
| GET | `/api/v1/knowledge/graph` | `handleGetKnowledgeGraph` `:218` | open |
| POST | `/api/v1/knowledge/sources` | `handlePostKnowledgeSource` `:372` | gated `:376` |
| POST | `/api/v1/knowledge/sources/url` | `handlePostKnowledgeSourceUrl` `:405` | gated `:409` |
| DELETE | `/api/v1/knowledge/sources/:sourceId` | `handleDeleteKnowledgeSource` `:420` | open |
| POST | `/api/v1/knowledge/sources/:sourceId/reindex` | `handlePostKnowledgeSourceReindex` `:190` | gated |
| POST | `/api/v1/knowledge/reindex` | `handlePostKnowledgeReindex` `:206` | gated |
| POST | `/api/v1/knowledge/verify` | `handlePostKnowledgeVerify` `:255` | gated `:259`, throttled 10 s `:234` |
| POST | `/api/v1/knowledge/map` | `handlePostKnowledgeMap` `:290` | gated `:294` |
| PUT | `/api/v1/knowledge/models` | `handlePutKnowledgeModels` `:270` | open |
| PUT | `/api/v1/knowledge/backend` | `handlePutKnowledgeBackend` `:159` | open |
| POST | `/api/v1/knowledge/backend/reindex` | `handlePostKnowledgeBackendReindex` `:173` | gated `:177` |
| PUT/POST/DELETE | `/api/v1/knowledge/soul`, `/memories`, `/memories/:id` | `:329`, `:349`, `:362` | open |

There is no separate list route; listing rides on `GET /api/v1/knowledge`. `POST /sources` dispatches on payload shape: a multipart `file` → `addFileSource` (201); JSON `artifactId` → `sendArtifactToKnowledge` (idempotent); JSON `text` → `addPastedSource` (201); anything else → 400.

### Ingest

**Manual.** `addFileSource` (`packages/host/src/knowledge.ts:499`) mints a `crypto.randomUUID()` and calls `extractText(filename, mime, bytes)` (`packages/host/src/knowledge-extract.ts:243`). **Changed on 2026-09-17:** every extraction failure is now a structured 4xx with no row at all — `pdf_*`, `docx_*`, `document_*` and `unsupported_content_type` alike — where a `pdf_*` / `docx_*` failure used to be recorded as a `Failed` row answered `201`. The injection scan also runs *before* the write now, so a tripped upload is `400 injection_blocked` with no row and no stored bytes. It also writes the raw bytes to `tenantMediaRoot(tenant.tenantId)/knowledge/${organizationId}/${id}-${filename}` — the tenant prefix is empty for `local-tenant`, so a desktop install keeps `mediaRoot()/knowledge/<organizationId>/…` (`uploadDir`, `packages/host/src/knowledge.ts:450-452`; see [`tenant-storage.md`](tenant-storage.md)). `addUrlSource` (`:523-540`) forces HTTPS via `assertAllowedEndpointUrl`, fetches through `fetchPublicHttps` (SSRF guards, per-hop revalidation, byte and time caps), then routes the body through `htmlToText` or `plainToText`. `addPastedSource` caps at 2,000,000 chars with a 413 (`:564`, `:583-584`).

DOCX size enforcement is two layers because both are needed: `declaredInflatedBytes` reads only the zip directory and rejects archives whose *declared* uncompressed total is over the cap before inflation, then `readDocx` streams the XML parts it needs and counts the bytes actually inflated. A lying directory therefore cannot make the host materialize an unbounded string; measured overflow is the same `docx_too_large` refusal (SR-301).

**Automatic — the loop.** Every finished Chat turn and every job mode (Research, Data, Finance, Documents, Presentation, Images, Videos, Edit) becomes one "work card" through `upsertWorkSource` (`packages/host/src/knowledge-ingest.ts:25-85`), fired and forgotten from `packages/host/src/runs.ts:400`. It is **idempotent per `(workspace, origin.kind, origin.id)`** via `findSourceByOrigin` (`packages/host/src/knowledge.ts:211-218`), so re-running a thread rewrites one row instead of piling up duplicates.

### The injection guard

`indexSource` (`packages/host/src/knowledge.ts:433-445`) runs `scanInjection` over name **and** text, unless bypassed. The scan (`packages/core/src/security/injection-guard.ts:77-88`) applies a fixed HIGH/CRITICAL rule set — `ignore-previous`, `dan`, `system-delimiter`, `prompt-leak`, `id-override` and its Indonesian variant — over text first NFKC-normalized, zero-width-stripped and homoglyph-folded (`:64-69`).

On a hit it **does not strip or sanitize**. It refuses to index and writes a `Failed` source row whose `error` is `injection_blocked (rule: <rule>)` (`packages/host/src/knowledge.ts:440-443`, `packages/host/src/knowledge-ingest.ts:63-70`).

**The bypass** is the `injectionGuardBypass` boolean on `StoredSecrets` (`packages/core/src/secrets.ts:34`, `:80`), set through `POST /api/v1/settings` (`requestsOperatorOnlySettings`, `packages/host/src/handlers/settings.ts:176-184`), never persisted (SR-202: a per-desk switch in host memory off server mode, see [`settings-and-gateway-gate.md`](settings-and-gateway-gate.md)), read through `loadSettings` at `packages/host/src/knowledge.ts:456-462` and `knowledge-ingest.ts:89-95`. When true the scan is skipped outright — `bypass ? null : scanInjection(...)`.

Source **names** get the same treatment, deliberately: an upload filename or a remote `<title>` is attacker-controlled the same way body text is, so `sanitizeSourceName` runs at index time and again at render time (`packages/host/src/knowledge.ts:367`, `:860`).

### Chunk, store, embed

`indexKnowledgeSource` (`packages/host/src/knowledge.ts:368-384`) sanitizes the name, then `chunkKnowledgeText` (`packages/host/src/knowledge-text.ts:197-219`) splits heading-aware with overlap — `CHUNK_TARGET = 800` chars, `CHUNK_OVERLAP = 120` (`:109`, `:112`), boundary search in the last fifth of the window, 48-char page-marker lookback.

`replaceSourceRows` (`packages/host/src/knowledge.ts:271-334`) commits the source row and one `knowledge_chunks` FTS5 row per chunk in **one immediate transaction, before embedding**. That ordering is the reason keyword search always works even when the embedding call fails.

Then `indexThroughBackend` → `indexSourceVectors` (`packages/host/src/knowledge-embed.ts:149`) → `embedTextsWithModel` (`:95`), which POSTs to `${pinnedBase}/embeddings` in batches of 16 (`EMBED_BATCH`, `:16`). The endpoint is pinned the same way chat is: `resolveProviderKeys(settings).openaiBaseUrl` always returns `resolvedGatewayBaseUrl()`, so an owner-edited endpoint is silently ignored for embeddings (`packages/host/src/knowledge-embed.ts:62-64`, `packages/core/src/secrets.ts:335-336`).

Vectors go to `knowledge_vectors` with the embedding stored as a **JSON-stringified `number[]`** (`packages/host/src/knowledge-embed.ts:192`, `:319`) — no vector column type, no ANN index.

### Retrieve and inject

`retrieveChunks` (`packages/host/src/knowledge.ts:865-879`) → `SqliteBuiltinBackend.retrieve` (`packages/host/src/knowledge/backends/builtin.ts:250-273`) runs FTS5 bm25 and a cosine scan in parallel and fuses them with Reciprocal Rank Fusion (`fuseRrf`, `:155-176`, `RRF_K = 60`). Default `limit` is 4 (`packages/host/src/knowledge.ts:894`). The vector floor is `MIN_COSINE = 0.12` (`packages/host/src/knowledge-embed.ts:311`). Rows stored as `stub-fnv-32` also have to share a word of at least `STUB_TERM_MIN` (3) characters with the query (`:317`, filter `:422`): the 32-bucket hash gives an unrelated one-word query a cosine near 0.30, the same score a real shared word gets, so the floor alone cannot separate them. A live model's rows are cosine only.

`knowledgeInjection` (`packages/host/src/knowledge.ts:940`) renders the hits (`renderRetrievedBlock`, `:923`) as `[n] <name>\n<body>` inside a `## Retrieved sources` block. When the question is non-empty and no chunk comes back, that block is the desk-language miss line (`knowledgeMissBlock`, `packages/core/src/knowledge/harness.ts`) instead of being omitted, and the Sources tokens count it. It is called from exactly one product path: `startModalityRun` (`packages/host/src/runs.ts:155`), appended to the agent's system prompt at `:158`. The Knowledge context popover route is the only other caller. The on-demand `knowledge_search` tool (`packages/host/src/knowledge-search-tool.ts`) calls `retrieveChunks` itself and says its own miss in its result note, so the miss line above is injection-only. `mapKnowledge` asks once more when the model text is not a map (`takeKnowledgeMapText`) and drops source ids that are not indexed (`groundKnowledgeMap`) before it saves.

Afterwards, on a *completed* run only: `recordRetrievals` (`packages/host/src/knowledge-retrievals.ts:39-72`) writes one row per served chunk and projects a `retrieved` graph edge, and `recordCites` parses `[n]` markers out of the reply (`packages/host/src/knowledge-cites.ts`, fenced code excluded) and bumps `cites` edge weights.

### Reindex, re-embed, verify

Two different things share the word "reindex":

- **`reindexSource` / `reindexWorkspace`** (`packages/host/src/knowledge-reindex.ts:270-308`, `:313`) — explicit, re-reads the source body, **re-chunks** (so it picks up chunker changes), rewrites FTS and vectors. Routes `POST /knowledge/sources/:id/reindex` and `POST /knowledge/reindex`.
- **`reembedWorkspaceChunks`** (`packages/host/src/knowledge-embed.ts:212`) — implicit, runs at the start of **every** "Map knowledge" click (`packages/host/src/knowledge-map.ts:118`). Re-embeds the existing chunk rows under the current embedding model and deliberately does **not** re-chunk (`packages/host/src/knowledge-reindex.ts:16-18`).

`runKnowledgeSelfCheck` (`packages/host/src/knowledge-verify.ts:129`) plants a token source, retrieves it, deletes it, and records one row per workspace. Throttled to once per 10 s.

### Tenant scoping

Every read and write is parameterized by `workspace_id` in application code. There is **no schema-level enforcement**: `knowledge_chunks` is a bare FTS5 virtual table with `workspace_id` as a plain column (`packages/db/src/ensure-schema.ts:785-789`), no foreign key, no row-level security. The actual guarantee is the tests: `packages/host/src/knowledge-reindex.test.ts:314-322` (reindexing another workspace's source id resolves `{status:"missing"}` and leaves its chunks untouched), `:369-394` (a workspace sweep never touches another), `packages/host/src/knowledge-retrievals.test.ts:61-64` ("Another workspace never shows up in this one's count").

### Storage

| Table | Migration | Notes |
|---|---|---|
| `knowledge_sources` | `0003`, columns in `0008` | `origin_kind` / `origin_id` drive work-card idempotence |
| `knowledge_chunks` | `0003` | **FTS5 virtual table** — the system of record for chunk text |
| `knowledge_vectors` | `0004`, index in `0012` | `embedding` is JSON text; indexed on `(workspace_id, model)` |
| `knowledge_settings` | `0004` | per-workspace embedding / brain / verifier model |
| `knowledge_maps` | `0004` | one `KnowledgeMap` payload per workspace |
| `knowledge_retrievals` | `0010` | one row per chunk injected into a completed run |
| `knowledge_graph_nodes` / `_edges` | `0011` | kinds `topic|source|thread`; edges `covers|retrieved|cites`, aggregated weight |
| `knowledge_verify` | `0011` | last self-check per workspace |
| `knowledge_workspace_backend`, `knowledge_backend_outbox` | `0013` | **dead** — WeKnora sidecar was stripped |
| `knowledge_memories`, `knowledge_soul` | `0003` | |

### Constants

`KNOWLEDGE_FILE_MAX_BYTES = PDF_MAX_BYTES = 25 MB` (`packages/host/src/knowledge-extract.ts:32`), `DOCX_TIMEOUT_MS = 20_000` (`:34`), `DOCX_MAX_INFLATED_BYTES = 100 MB` (`packages/core/src/docx/zip-limits.ts:17`), `PDF_MAX_PAGES = 500` / `PDF_MIN_TEXT_CHARS = 20` (`packages/core/src/pdf/index.ts:32`, `:34`), `KNOWLEDGE_TEXT_MAX_CHARS = 2_000_000` (`packages/host/src/knowledge-text.ts:2`), `SOURCE_NAME_MAX = 120` (`:8`), `MAX_BODY_BYTES = 26 MB` (`packages/host/src/http-adapter.ts:39`), safe-fetch `5` hops / `1_500_000` bytes / `15_000` ms (`packages/core/src/security/safe-fetch.ts:4-6`), `EMBED_BATCH = 16` / `EMBED_TIMEOUT_MS = 4_000` / `EMBED_DOWN_MS = 5 min` (`packages/host/src/knowledge-embed.ts:16`, `:33-34`), `STUB_EMBED_MODEL = "stub-fnv-32"` (`:25`), `MIN_COSINE = 0.12` (`:311`), `STUB_TERM_MIN = 3` (`:317`), `RRF_K = 60` (`packages/host/src/knowledge/backends/builtin.ts:134`), `SELF_CHECK_MIN_INTERVAL_MS = 10_000` (`packages/host/src/handlers/knowledge.ts:236`).

### Failure modes

| Case | Behaviour |
|---|---|
| Unsupported type (arbitrary binary) | 400 `unsupported_content_type` (`packages/host/src/knowledge-extract.ts:266-271`). **`.xlsx` is no longer an example of this** — it and nine other document formats are read by the converter as of 2026-09-17 |
| PDF/DOCX parse failure, timeout, zip bomb, too large | a structured 4xx (`pdf_*` / `docx_*`), **no row**. Changed 2026-09-17; this used to be a `Failed` row answered `201` |
| Converter refuses a `document` upload | `document_<code>` for the ten codes at `packages/host/src/file-extract/errors.ts:12-32` — `413` for `too_large`, `400` for the rest (`packages/host/src/knowledge-extract.ts:137-141`) |
| Scanned PDF on the converter path | 400 `document_needs_ocr`. **No OCR runs and nothing is uploaded** — anydoc's `ocr: 'hosted'` option is unreachable because `file-extract/anydoc.ts:150-164` never builds an options object |
| No extractable text | `Failed` / `NO_TEXT` — same row shape as an injection block (`packages/host/src/knowledge.ts:257`, `:374-377`) |
| Injection hit | `Failed`, `error = injection_blocked (rule: …)`, never retrievable |
| Embedding call fails mid-batch | **the whole batch** falls back to `stub-fnv-32` vectors and a 5-minute circuit breaker opens workspace-wide (`packages/host/src/knowledge-embed.ts:89-90`, `:95-117`). The FTS row is already committed, so the source still reads `Indexed` and is findable by keyword |
| Duplicate manual ingest | not deduped — a second upload of the same file is a second source row |
| Duplicate work-card ingest | deduped by origin |
| Embedding model changed | `resolveVectorModel` (`:241-249`) only checks the configured model and the stub, so rows under a *previously* configured real model become unreachable until an explicit reindex. No sweep exists |

## Where things live

| File | Role |
|---|---|
| `packages/host/src/handlers/knowledge.ts` | Routes |
| `packages/host/src/knowledge.ts` | Sources, chunk+index pipeline, `knowledgeInjection` |
| `packages/host/src/knowledge-ingest.ts` | Work-card auto-ingest, idempotent by origin |
| `packages/host/src/knowledge-extract.ts` | pdf / docx / text dispatch and caps |
| `packages/host/src/knowledge-text.ts` | Chunker, FTS query builder, name sanitizer |
| `packages/host/src/knowledge-embed.ts` | Embedding calls, vector storage, cosine scan, circuit breaker |
| `packages/host/src/knowledge/backends/builtin.ts` | Hybrid FTS + vector retrieval, RRF fusion |
| `packages/host/src/knowledge-reindex.ts` | Explicit re-chunk + re-index |
| `packages/host/src/knowledge-verify.ts` | Plant / retrieve / delete self-check |
| `packages/host/src/knowledge-graph.ts`, `-retrievals.ts`, `-cites.ts` | Graph projection, retrieval log, `[n]` parsing |
| `packages/core/src/security/injection-guard.ts` | `scanInjection` and its rule set |
| `packages/core/src/security/safe-fetch.ts` | SSRF-guarded URL fetch |
| `packages/db/drizzle/0003,0004,0008,0010-0013*.sql` | Schema |

## Gotchas

- **The guard refuses; it does not clean.** There is no sanitized-and-indexed outcome. A tripped source is `Failed` and invisible to retrieval.
- **A bypass leaves no audit line.** When `injectionGuardBypass` is true the scan is skipped with no log — only actual blocks get a `console.warn`. There is no record that a given source was ingested unscanned, and no test exercises the bypass on the knowledge path. **Finding.**
- **An uploaded `.html` file used to keep its markup. Fixed 2026-09-17.** `sourceKind()` (`packages/host/src/knowledge-extract.ts:87-112`) now tests `text/html` / `application/xhtml+xml` and the `.html` / `.htm` extensions **ahead of** the `text/*` branch (`:98`) and routes them to the same `htmlToText` the URL path uses (`:263`). The comment at `:95-97` records why: HTML *is* text, and reading it as text is what put `<script>` bodies inside the trusted `## Retrieved sources` block.
- **Ten document formats now go through one local converter, and it has no network path.** `.pptx .ppt .xlsx .xls .ods .odt .odp .doc .rtf .epub` (`KNOWLEDGE_DOCUMENT_EXTENSIONS`, `packages/host/src/knowledge-extract.ts:57-68`) reach `extractFile` (`packages/host/src/file-extract/index.ts:59`). anydoc is required through `createRequire` so a platform with no native binding degrades to the old pdf / docx / workbook extractors instead of failing the upload (`file-extract/anydoc.ts:53-67`, `file-extract/fallback.ts:70-81`) — and on that path `.pptx` / `.odt` / `.rtf` / `.epub` are `unsupported` again. `format_mismatch` is thrown when the extension and the magic bytes disagree (`file-extract/detect.ts:67-85`), which is how a renamed workbook is kept away from the CSV parser.
- **The `.pdf` and `.docx` readers did not move.** Two readers now sit behind one upload dialog, with two failure vocabularies (`pdf_*` / `docx_*` versus `document_*`). The reason is recorded in the file header (`packages/host/src/knowledge-extract.ts:9-13`): the index, its page markers and its failure codes are built on the existing parsers.
- **The converter's tables are parsed and then thrown away here.** `extractFile` returns `tables`, `meta.sheets` and `meta.truncated`; `documentText` keeps `extracted.text` only (`packages/host/src/knowledge-extract.ts:143-155`). A document truncated at `KNOWLEDGE_TEXT_MAX_CHARS` inside the converter is indexed with no marker on the knowledge side.
- **Uploads leave a raw copy scoped to the organization, not the desk** (`packages/host/src/knowledge.ts:448-450`). Everything else on this path is workspace-scoped.
- **Only Chat retrieves.** Job modes write cards and never call `knowledgeInjection`. A knowledge answer inside Finance does not exist.
- **A thread cannot retrieve its own card.** `excludeThreadId` (`packages/host/src/knowledge.ts:837-840`) breaks the loop, which is why proving retrieval of a Chat-authored card needs a *fresh* thread.
- **Embedding degradation is whole-source, on purpose.** "One source's vectors must share one geometry, or cosine across them is noise" (`packages/host/src/knowledge-embed.ts:89-90`). A stub-vector source still reads `Indexed`, so "indexed" does not mean "semantically searchable".
- **32-dim stub vectors and 1536-dim real ones would silently "match" on noise** if compared, because `cosineSimilarity` truncates to the shorter vector — which is why stub rows are always stored under `stub-fnv-32` and never mixed (`:128-131`).
- **There is no ANN index.** `packages/host/src/knowledge/ann.ts` is unused scaffolding pending a `sqlite-vec` spike; every vector search is a full linear scan.
- **WeKnora is dead code, not a disabled option.** `registry.ts` hardcodes `builtin`; the `0013` tables remain, and `PUT /knowledge/backend {id:"weknora"}` answers 400 "WeKnora sidecar is not part of this product" (pinned by `packages/host/src/knowledge-backend-routes.test.ts`).
- **Graph expansion is built, tested and off.** `RetrieveOptions.expand` exists and `packages/host/src/knowledge-expand.ts` is unit-tested, but there is no Settings key and Chat never passes `expand: true`.
- **`[n]` citations are positional, not name-matched.** A marker past the injected count is silently dropped (`packages/host/src/knowledge-cites.ts:64-76`).

## Verify

`.cursor/skills/verify-agentforge/features/knowledge-ingest.md` and `features/knowledge.md`; `features/knowledge-graph.md` and `features/knowledge-phases.md` for the graph and the phase state.

Testids: `knowledge-page`, `knowledge-sources`, `knowledge-url` / `knowledge-add-url`, `knowledge-paste` / `knowledge-add-paste`, `knowledge-file`, `knowledge-source-row` / `knowledge-source-type` (`apps/web/components/knowledge-page.tsx:303-457`); `knowledge-loop`, `knowledge-loop-verify`, `knowledge-loop-verified`, `knowledge-loop-stage-*` (`apps/web/components/knowledge-loop.tsx:127-247`); `knowledge-graph-*` (`apps/web/components/knowledge-graph-panel.tsx:100-226`).

Tests: `knowledge-reindex.test.ts` (cross-tenant isolation, body reconstruction, corrupt-embedding guard), `knowledge-ingest.test.ts` (one source per origin, guard-blocked bodies and titles, PII masking, delete/re-embed race), `knowledge-extract.test.ts` and `knowledge-file-source.test.ts` (the whole extraction failure matrix), `knowledge-chunk.test.ts` (boundaries, exact overlap, page markers, determinism), `knowledge-source-name.test.ts` (name as injection surface), `knowledge-cites.test.ts` (`[n]` parsing incl. unterminated fences), `knowledge-verify.test.ts`, `knowledge-stub-vectors.test.ts` and `knowledge-query-model.test.ts` (stub vs real model geometry), `knowledge-graph.test.ts`, `knowledge-expand.test.ts`, `knowledge/backend.contract.test.ts`.
