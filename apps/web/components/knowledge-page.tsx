"use client";

import { useEffect, useRef, useState } from "react";
import { messageUnlessBlocked } from "@/lib/gateway-blocked";
import { FormattedText } from "@/components/formatted-text";
import { KnowledgeGraphPanel } from "@/components/knowledge-graph-panel";
import { DeskFiles } from "@/components/files/desk-files";
import { KnowledgeLoop } from "@/components/knowledge-loop";
import { ModelSelect } from "@/components/model-select";
import { isGatewayBlockedText } from "@/lib/gateway-blocked";
import { NeedsKeyNote } from "@/components/needs-key-note";
import { modelsForMode, type ModelCatalogWire } from "@agentforge/core/mode-catalog";
import { t } from "@/lib/i18n";
import { labeled } from "@/lib/ui-copy";
import { apiFetch } from "@/lib/api-client";
import { KNOWLEDGE_UPLOAD_ACCEPT, KNOWLEDGE_UPLOAD_FORMATS } from "@/lib/knowledge-upload";
import { useProductBrand } from "@/lib/product-brand";
import { useHostedNeedsKey } from "@/lib/use-desk-needs-key";
import { useWorkspaceScope } from "@/lib/workspace-scope";
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardFoot,
  CardHead,
  Field,
  IconTile,
  Input,
  List,
  ListRow,
  PageHeader,
  Tab,
  TabList,
  Tabs,
  Textarea,
} from "@/components/ui";
import type { BadgeTone } from "@/components/ui";
import { ModeIcon } from "@/components/mode-icons";

type KnowledgeTab = "sources" | "soul" | "memory" | "map";

type SourceRow = {
  id: string;
  name: string;
  type: string;
  chunks: number;
  status: "Indexed" | "Indexing" | "Failed";
  error?: string | null;
  origin?: { kind: string; id: string } | null;
};

type Memory = { id: string; text: string; pinned: boolean };

type GraphCounts = { nodes: number; edges: number };

type VerifiedCheck = { ok: boolean; at: number; detail: string };

type PickerModel = {
  id: string;
  label: string;
  provider?: string;
  inputModalities: string[];
  contextLength?: number;
  friendlyLabel?: string;
  bestFor?: string;
  tier?: "everyday" | "advanced";
};

type KnowledgeModels = {
  embeddingModel: string;
  brainModel: string;
  verifierModel: string;
};

type KnowledgeMapTopic = {
  title: string;
  summary: string;
  sourceIds: string[];
  verdict: "supported" | "weak" | "unsupported" | "stub";
  note: string;
};

type KnowledgeMap = {
  overview: string;
  topics: KnowledgeMapTopic[];
  gaps: string[];
  ready: boolean;
  source: "stub" | "live";
  embeddingModel: string;
  brainModel: string;
  verifierModel: string;
  createdAt: number;
};

function asModels(value: unknown): PickerModel[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is PickerModel => {
    return Boolean(item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string");
  });
}

function asString(value: unknown): string {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

function asCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

/** `graph` is absent on hosts older than this build; the loop chart then reads 0. */
function asGraphCounts(value: unknown): GraphCounts | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const row = value as { nodes?: unknown; edges?: unknown };
  return { nodes: asCount(row.nodes), edges: asCount(row.edges) };
}

/** `verified` is absent (or null) until a self-check has run; the loop chart then reads "never". */
function asVerified(value: unknown): VerifiedCheck | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const row = value as { ok?: unknown; at?: unknown; detail?: unknown };
  if (typeof row.ok !== "boolean") {
    return null;
  }
  return { ok: row.ok, at: asCount(row.at), detail: asString(row.detail) };
}

function seedModel(models: PickerModel[], preferred: string, fallback: string): string {
  const ids = new Set(models.map((model) => model.id));
  if (preferred && ids.has(preferred)) {
    return preferred;
  }
  if (fallback && ids.has(fallback)) {
    return fallback;
  }
  return models[0]?.id ?? "";
}

/** The slice of `apiFetch` the page's writes use, so a test can hand it a stub. */
export type KnowledgeFetch = (input: string, init?: RequestInit) => Promise<Response>;

export type KnowledgeOutcome =
  | { readonly ok: true; readonly data: unknown }
  | { readonly ok: false; readonly message: string };

/**
 * One Knowledge write, in the order SR-45 set for the recording upload: `res.ok` before the body,
 * an error body read with a catch, and a dead network reported rather than thrown. Pin memory used
 * to clear its draft without looking at the answer at all, so a refused pin read as a saved one;
 * the callers now keep the draft unless this says `ok`.
 */
export async function sendKnowledge(
  path: string,
  init: RequestInit,
  fallback: string,
  fetcher: KnowledgeFetch = apiFetch,
): Promise<KnowledgeOutcome> {
  let res: Response;
  try {
    res = await fetcher(path, init);
  } catch (error) {
    return { ok: false, message: error instanceof Error && error.message ? error.message : fallback };
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const message = (data as { error?: { message?: unknown } } | null)?.error?.message;
    // Hosted only: a 403 gateway_blocked is "no usable key", said as the catalog sentence.
    return {
      ok: false,
      message: messageUnlessBlocked(data, () => (typeof message === "string" && message.trim() ? message : fallback)),
    };
  }
  return { ok: true, data };
}

export type SubmitGuard<K extends string> = {
  /** Run `task` unless `key` is already in flight. Resolves true when it ran, false when dropped. */
  readonly run: (key: K, task: () => Promise<void>) => Promise<boolean>;
  readonly isBusy: (key: K) => boolean;
};

/**
 * At most one of each action in flight. A second press while the first is still out is dropped:
 * Add URL and Index paste could be pressed twice and indexed the same source twice. The set is
 * checked synchronously, so a double click cannot slip in before React re-renders the button as
 * disabled; `onChange` hears every change so the buttons can show it.
 */
export function createSubmitGuard<K extends string>(onChange: (busy: ReadonlySet<K>) => void): SubmitGuard<K> {
  let busy: ReadonlySet<K> = new Set();
  const update = (next: ReadonlySet<K>) => {
    busy = next;
    onChange(next);
  };
  return {
    isBusy: (key) => busy.has(key),
    run: async (key, task) => {
      if (busy.has(key)) {
        return false;
      }
      update(new Set([...busy, key]));
      try {
        await task();
        return true;
      } finally {
        update(new Set([...busy].filter((item) => item !== key)));
      }
    },
  };
}

type KnowledgeAction = "url" | "paste" | "file" | "memory";

function jsonPost(body: unknown): RequestInit {
  return { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

const TH =
  "sticky top-0 z-[1] border-b border-[var(--line)] bg-[var(--surface)] px-4 py-2.5 text-left text-label font-bold whitespace-nowrap text-[var(--ink-3)]";
const TH_NUM = `${TH} text-right tabular-nums`;
const TD = "border-b border-[var(--line)] px-4 py-3 align-middle text-control text-[var(--ink-2)] group-last:border-b-0";
const TD_NUM = `${TD} text-right font-mono tabular-nums`;

function verdictTone(verdict: KnowledgeMapTopic["verdict"]): BadgeTone {
  if (verdict === "supported") {
    return "ok";
  }
  if (verdict === "weak") {
    return "warn";
  }
  if (verdict === "unsupported") {
    return "danger";
  }
  return "neutral";
}

function sourceStatusTone(status: SourceRow["status"]): BadgeTone {
  if (status === "Indexed") {
    return "ok";
  }
  if (status === "Indexing") {
    return "warn";
  }
  return "danger";
}

export function KnowledgePage() {
  const { id: workspaceId, name: workspaceName } = useWorkspaceScope();
  const { productName } = useProductBrand();
  // Nultron Enterprise: a signed-in tenant may open the desk before adding a key. Hosted only; false elsewhere.
  // Reading, embedding and mapping sources all go through the gateway, so with no key the page says so
  // once, calmly, in place of the generic failure each of them would otherwise print.
  const needsKey = useHostedNeedsKey();
  const [tab, setTab] = useState<KnowledgeTab>("sources");
  const [sources, setSources] = useState<SourceRow[]>([]);
  // Placeholder only, until GET /api/v1/knowledge lands the desk's real Soul. It follows the brand
  // (Nultron, or the flavor name the packaged shell preloaded) — never a persona the host has no
  // row for.
  const [soul, setSoul] = useState({ name: productName, role: "", voice: "", rules: [] as string[] });
  const [memories, setMemories] = useState<Memory[]>([]);
  const [urlDraft, setUrlDraft] = useState("");
  const [pasteDraft, setPasteDraft] = useState("");
  const [ruleDraft, setRuleDraft] = useState("");
  const [memoryDraft, setMemoryDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [embeddingPickerModels, setEmbeddingPickerModels] = useState<PickerModel[]>([]);
  const [brainPickerModels, setBrainPickerModels] = useState<PickerModel[]>([]);
  const [verifierPickerModels, setVerifierPickerModels] = useState<PickerModel[]>([]);
  const [embeddingModel, setEmbeddingModel] = useState("");
  const [brainModel, setBrainModel] = useState("");
  const [verifierModel, setVerifierModel] = useState("");
  const [knowledgeMap, setKnowledgeMap] = useState<KnowledgeMap | null>(null);
  const [mapping, setMapping] = useState(false);
  const [retrievals, setRetrievals] = useState(0);
  const [graphCounts, setGraphCounts] = useState<GraphCounts | null>(null);
  const [verified, setVerified] = useState<VerifiedCheck | null>(null);
  const [inFlight, setInFlight] = useState<ReadonlySet<KnowledgeAction>>(() => new Set());
  const guardRef = useRef<SubmitGuard<KnowledgeAction> | null>(null);
  if (!guardRef.current) {
    guardRef.current = createSubmitGuard<KnowledgeAction>(setInFlight);
  }
  const guard = guardRef.current;

  async function reload() {
    const [knowledgeRes, modelsRes] = await Promise.all([apiFetch("/api/v1/knowledge"), apiFetch("/api/v1/models")]);
    const payload = await knowledgeRes.json().catch(() => ({}));
    const catalog = await modelsRes.json().catch(() => ({}));

    if (payload.soul) {
      setSoul(payload.soul);
    }
    setMemories(payload.memories ?? []);
    setSources(payload.sources ?? []);
    setRetrievals(asCount(payload.retrievals));
    setGraphCounts(asGraphCounts(payload.graph));
    setVerified(asVerified(payload.verified));
    if (payload.map) {
      setKnowledgeMap(payload.map as KnowledgeMap);
    }

    const wire = catalog && typeof catalog === "object" ? (catalog as ModelCatalogWire<unknown>) : null;
    const defaults =
      catalog && typeof catalog === "object" ? (catalog as { defaults?: Record<string, unknown> }).defaults : undefined;
    // The host sends the chat catalogue once, as `models`; only embeddings (and the media kinds) have
    // a list of their own. `modelsForMode` is the one place that knows which is which.
    const chatList = asModels(modelsForMode(wire, "chat"));
    const embeddingList = asModels(modelsForMode(wire, "embedding"));

    const saved =
      payload.models && typeof payload.models === "object" ? (payload.models as Partial<KnowledgeModels>) : {};
    // A tenant model allowlist can hide a saved model from its list. Instead of substituting
    // silently (which a later unrelated save would then persist), each picker gets its own list
    // with the hidden saved id appended, so the stored value stays visible and selectable.
    const withSaved = (list: PickerModel[], savedId: string): PickerModel[] =>
      savedId && !list.some((model) => model.id === savedId)
        ? [...list, { id: savedId, label: savedId, inputModalities: [] }]
        : list;
    const embeddingPicker = withSaved(embeddingList, asString(saved.embeddingModel));
    const brainPicker = withSaved(chatList, asString(saved.brainModel));
    const verifierPicker = withSaved(chatList, asString(saved.verifierModel));
    setEmbeddingPickerModels(embeddingPicker);
    setBrainPickerModels(brainPicker);
    setVerifierPickerModels(verifierPicker);
    setEmbeddingModel(seedModel(embeddingPicker, asString(saved.embeddingModel), asString(defaults?.embedding)));
    setBrainModel(seedModel(brainPicker, asString(saved.brainModel), asString(defaults?.knowledgeBrain)));
    setVerifierModel(seedModel(verifierPicker, asString(saved.verifierModel), asString(defaults?.knowledgeVerifier)));
  }

  useEffect(() => {
    void reload().catch((err: unknown) => {
      setError(err instanceof Error ? err.message : t("knowledge.errors.load"));
    });
  }, [workspaceId]);

  async function persistModels(next: KnowledgeModels) {
    setEmbeddingModel(next.embeddingModel);
    setBrainModel(next.brainModel);
    setVerifierModel(next.verifierModel);
    setError(null);
    const res = await apiFetch("/api/v1/knowledge/models", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(next),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      setError(data?.error?.message ?? t("knowledge.errors.saveModels"));
    }
  }

  async function runMap() {
    if (mapping) {
      return;
    }
    setMapping(true);
    setError(null);
    try {
      const res = await apiFetch("/api/v1/knowledge/map", { method: "POST" });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setError(messageUnlessBlocked(data, () => data?.error?.message ?? t("knowledge.errors.map")));
        return;
      }
      setKnowledgeMap(data as KnowledgeMap);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("knowledge.errors.map"));
    } finally {
      setMapping(false);
    }
  }

  /** After a write landed: show it, or say the list could not be read back. */
  async function reloadAfterWrite() {
    try {
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("knowledge.errors.load"));
    }
  }

  // Each write below keeps its draft unless the host said yes, and runs at most once at a time.
  // A draft edited while its write was out is the owner's new text, so only an unchanged one clears.

  async function addUrl() {
    const url = urlDraft.trim();
    if (!url) {
      return;
    }
    await guard.run("url", async () => {
      setError(null);
      const outcome = await sendKnowledge(
        "/api/v1/knowledge/sources/url",
        jsonPost({ url }),
        t("knowledge.errors.addUrl"),
      );
      if (!outcome.ok) {
        setError(outcome.message);
        return;
      }
      setUrlDraft((current) => (current.trim() === url ? "" : current));
      await reloadAfterWrite();
    });
  }

  async function addPaste() {
    const text = pasteDraft.trim();
    if (!text) {
      return;
    }
    await guard.run("paste", async () => {
      setError(null);
      const outcome = await sendKnowledge(
        "/api/v1/knowledge/sources",
        jsonPost({ name: t("knowledge.sources.pastedName"), text }),
        t("knowledge.errors.addNotes"),
      );
      if (!outcome.ok) {
        setError(outcome.message);
        return;
      }
      setPasteDraft((current) => (current.trim() === text ? "" : current));
      await reloadAfterWrite();
    });
  }

  async function addFile(file: File) {
    await guard.run("file", async () => {
      setError(null);
      const form = new FormData();
      form.set("file", file);
      const outcome = await sendKnowledge(
        "/api/v1/knowledge/sources",
        { method: "POST", body: form },
        t("knowledge.errors.indexFile"),
      );
      if (!outcome.ok) {
        setError(outcome.message);
        return;
      }
      await reloadAfterWrite();
    });
  }

  async function saveSoul() {
    setError(null);
    const res = await apiFetch("/api/v1/knowledge/soul", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(soul),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => null);
      setError(data?.error?.message ?? t("knowledge.errors.saveSoul"));
      return;
    }
    await reload();
  }

  async function addMemory() {
    const text = memoryDraft.trim();
    if (!text) {
      return;
    }
    await guard.run("memory", async () => {
      setError(null);
      const outcome = await sendKnowledge(
        "/api/v1/knowledge/memories",
        jsonPost({ text, pinned: true }),
        t("knowledge.errors.addMemory"),
      );
      if (!outcome.ok) {
        // The draft stays: a refused pin used to vanish as if it had been saved.
        setError(outcome.message);
        return;
      }
      setMemoryDraft((current) => (current.trim() === text ? "" : current));
      await reloadAfterWrite();
    });
  }

  return (
    <main
      data-mode="knowledge"
      className="mx-auto w-full max-w-page px-6 py-8 text-[var(--ink)]"
      data-testid="knowledge-page"
    >
      <PageHeader
        title={t("knowledge.title")}
        description={t("knowledge.intro", { name: workspaceName })}
      />

      <Tabs value={tab} onValueChange={(next) => setTab(next as KnowledgeTab)}>
        <TabList aria-label={t("knowledge.title")} data-testid="knowledge-tabs" className="mb-5">
          {(["sources", "soul", "memory", "map"] as const).map((id) => (
            <Tab
              key={id}
              value={id}
              count={id === "sources" ? sources.length : id === "memory" ? memories.length : undefined}
              data-on={tab === id ? "true" : "false"}
              data-testid={`knowledge-tab-${id}`}
            >
              {t(`knowledge.tabs.${id}`)}
            </Tab>
          ))}
        </TabList>
      </Tabs>

      {needsKey ? <NeedsKeyNote testId="knowledge-needs-key" className="mb-4 text-control text-[var(--ink-2)]" /> : null}
      {error && !isGatewayBlockedText(error) ? (
        <div
          role="alert"
          className="mb-4 rounded-card border border-[var(--danger)]/30 bg-[var(--danger-soft)] px-4 py-3 text-control text-[var(--danger)]"
        >
          {error}
        </div>
      ) : null}

      <Card as="section" padded className="mb-5" data-testid="knowledge-models">
        <p className="text-label font-bold uppercase tracking-[0.06em] text-[var(--ink-3)]">
          {t("knowledge.models.label")}
        </p>
        <div className="mt-3 flex flex-wrap gap-3">
          <label className="flex min-w-[min(100%,18rem)] flex-1 flex-col gap-1.5">
            <span className="text-label font-semibold text-[var(--ink-2)]">{t("knowledge.models.embedding")}</span>
            <ModelSelect
              models={embeddingPickerModels}
              value={embeddingModel}
              onChange={(id) => void persistModels({ embeddingModel: id, brainModel, verifierModel })}
              disabled={mapping || embeddingPickerModels.length === 0}
              testId="knowledge-model-embedding"
              variant="field"
              flat
            />
          </label>
          <label className="flex min-w-[min(100%,18rem)] flex-1 flex-col gap-1.5">
            <span className="text-label font-semibold text-[var(--ink-2)]">{t("knowledge.models.brain")}</span>
            <ModelSelect
              models={brainPickerModels}
              value={brainModel}
              onChange={(id) => void persistModels({ embeddingModel, brainModel: id, verifierModel })}
              disabled={mapping || brainPickerModels.length === 0}
              testId="knowledge-model-brain"
              variant="field"
            />
          </label>
          <label className="flex min-w-[min(100%,18rem)] flex-1 flex-col gap-1.5">
            <span className="text-label font-semibold text-[var(--ink-2)]">{t("knowledge.models.verifier")}</span>
            <ModelSelect
              models={verifierPickerModels}
              value={verifierModel}
              onChange={(id) => void persistModels({ embeddingModel, brainModel, verifierModel: id })}
              disabled={mapping || verifierPickerModels.length === 0}
              testId="knowledge-model-verifier"
              variant="field"
            />
          </label>
        </div>
      </Card>

      {tab === "sources" ? (
        <div className="flex flex-col gap-5" data-testid="knowledge-sources">
          <KnowledgeLoop
            sources={sources}
            retrievals={retrievals}
            graph={graphCounts}
            verified={verified}
            onRefresh={() =>
              reload().catch((err: unknown) => {
                setError(err instanceof Error ? err.message : t("knowledge.errors.load"));
              })
            }
          />
          <KnowledgeGraphPanel
            key={`${workspaceId}:${graphCounts?.nodes ?? 0}:${graphCounts?.edges ?? 0}`}
            counts={graphCounts}
          />
          {sources.some((row) => row.origin?.kind === "data_source") ? (
            <Card as="section" data-testid="knowledge-synced-sources">
              <CardHead level={2} title={t("knowledge.sources.syncedTitle")} />
              <List className="mt-2">
                {sources
                  .filter((row) => row.origin?.kind === "data_source")
                  .map((row) => (
                    <ListRow
                      key={row.id}
                      lead={
                        <IconTile size="sm">
                          <ModeIcon name="data" size={14} />
                        </IconTile>
                      }
                      title={row.name}
                      meta={
                        <>
                          <span className="font-mono tabular-nums">
                            {row.chunks} {t("knowledge.sources.chunks")}
                          </span>
                          <Badge tone={sourceStatusTone(row.status)} size="sm">
                            {labeled(`knowledge.status.${row.status}`, row.status)}
                          </Badge>
                        </>
                      }
                    />
                  ))}
              </List>
            </Card>
          ) : null}

          <Card as="section">
            <CardHead level={2} title={t("knowledge.sources.add")} />
            <CardBody className="space-y-3">
              <div className="flex flex-wrap gap-2">
                <Input
                  className="min-w-[240px] flex-1"
                  placeholder={t("knowledge.sources.urlPlaceholder")}
                  aria-label={t("knowledge.sources.addUrl")}
                  value={urlDraft}
                  onChange={(event) => setUrlDraft(event.target.value)}
                  data-testid="knowledge-url"
                />
                <Button
                  type="button"
                  variant="primary"
                  busy={inFlight.has("url")}
                  disabled={inFlight.has("url")}
                  onClick={() => void addUrl()}
                  data-testid="knowledge-add-url"
                >
                  {t("knowledge.sources.addUrl")}
                </Button>
              </div>
              <Textarea
                rows={4}
                placeholder={t("knowledge.sources.pastePlaceholder")}
                aria-label={t("knowledge.sources.indexPaste")}
                value={pasteDraft}
                onChange={(event) => setPasteDraft(event.target.value)}
                data-testid="knowledge-paste"
              />
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="secondary"
                  busy={inFlight.has("paste")}
                  disabled={inFlight.has("paste")}
                  onClick={() => void addPaste()}
                  data-testid="knowledge-add-paste"
                >
                  {t("knowledge.sources.indexPaste")}
                </Button>
                <label
                  data-ui="button"
                  data-variant="secondary"
                  aria-disabled={inFlight.has("file") ? "true" : undefined}
                >
                  {t("knowledge.sources.uploadFile")}
                  <input
                    className="sr-only"
                    type="file"
                    accept={KNOWLEDGE_UPLOAD_ACCEPT}
                    disabled={inFlight.has("file")}
                    data-testid="knowledge-file"
                    onChange={(event) => {
                      const file = event.target.files?.[0];
                      event.target.value = "";
                      if (file) {
                        void addFile(file);
                      }
                    }}
                  />
                </label>
              </div>
              <p className="text-label text-[var(--ink-3)]" data-testid="knowledge-file-formats">
                {t("knowledge.sources.uploadHint", { formats: KNOWLEDGE_UPLOAD_FORMATS })}
              </p>
            </CardBody>
          </Card>

          {sources.length > 0 ? (
            <Card as="section" className="overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full border-separate border-spacing-0 text-control">
                  <thead>
                    <tr>
                      <th className={TH}>{t("knowledge.sources.columns.source")}</th>
                      <th className={TH}>{t("knowledge.sources.columns.type")}</th>
                      <th className={TH_NUM}>{t("knowledge.sources.columns.chunks")}</th>
                      <th className={TH}>{t("knowledge.sources.columns.status")}</th>
                      <th className={TH} />
                    </tr>
                  </thead>
                  <tbody>
                    {sources.map((row) => (
                      <tr
                        key={row.id}
                        className="group transition-colors hover:bg-[color-mix(in_srgb,var(--wash)_60%,transparent)]"
                        data-testid="knowledge-source-row"
                      >
                        <td className={`${TD} text-[var(--ink)]`}>
                          <div className="flex items-center gap-3">
                            <IconTile size="sm">
                              <ModeIcon name="documents" size={14} />
                            </IconTile>
                            <div className="min-w-0">
                              <span className="block truncate font-semibold text-[var(--ink)]">{row.name}</span>
                              {row.status === "Indexed" && row.error === "embed_local" ? (
                                <span
                                  className="block text-label text-[var(--ink-3)]"
                                  data-testid="knowledge-embed-local"
                                >
                                  {t("knowledge.sources.embedLocal")}
                                </span>
                              ) : null}
                            </div>
                          </div>
                        </td>
                        <td className={TD}>
                          <Badge size="sm" data-testid="knowledge-source-type">
                            {labeled(`knowledge.sourceType.${row.type}`, row.type)}
                          </Badge>
                        </td>
                        <td className={TD_NUM}>
                          {t(row.chunks === 1 ? "knowledge.sources.chunksOne" : "knowledge.sources.chunks", {
                            count: row.chunks,
                          })}
                        </td>
                        <td className={TD}>
                          <Badge
                            tone={sourceStatusTone(row.status)}
                            size="sm"
                            dot={row.status === "Indexing"}
                            title={row.status === "Failed" && row.error ? row.error : undefined}
                          >
                            {labeled(`knowledge.status.${row.status}`, row.status)}
                          </Badge>
                        </td>
                        <td className={`${TD} text-right`}>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            tone="danger"
                            onClick={() =>
                              void apiFetch(`/api/v1/knowledge/sources/${row.id}`, { method: "DELETE" }).then(() =>
                                reload(),
                              )
                            }
                          >
                            {t("knowledge.sources.remove")}
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          ) : null}

          <DeskFiles />
        </div>
      ) : null}

      {tab === "soul" ? (
        <Card as="section" data-testid="knowledge-soul">
          <CardHead level={2} title={t("knowledge.tabs.soul")} />
          <CardBody className="space-y-4">
            <Field label={t("knowledge.soul.name")}>
              <Input
                value={soul.name}
                onChange={(event) => setSoul({ ...soul, name: event.target.value })}
                data-testid="knowledge-soul-name"
              />
            </Field>
            <Field label={t("knowledge.soul.role")}>
              {/* A role is a sentence or three, so the field grows with it where the browser can
                  (`field-sizing`) and keeps three lines where it cannot. */}
              <Textarea
                className="min-h-[4.5rem] [field-sizing:content]"
                rows={3}
                value={soul.role}
                onChange={(event) => setSoul({ ...soul, role: event.target.value })}
                data-testid="knowledge-soul-role"
              />
            </Field>
            <Field label={t("knowledge.soul.voice")}>
              <Textarea
                rows={3}
                value={soul.voice}
                onChange={(event) => setSoul({ ...soul, voice: event.target.value })}
                data-testid="knowledge-soul-voice"
              />
            </Field>
            {soul.rules.length > 0 ? (
              <List className="rounded-control border border-[var(--line)] bg-[var(--surface)] p-1">
                {soul.rules.map((rule, index) => (
                  <ListRow
                    key={`${rule}-${index}`}
                    title={rule}
                    actions={
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        tone="danger"
                        onClick={() => setSoul({ ...soul, rules: soul.rules.filter((_, i) => i !== index) })}
                      >
                        {t("knowledge.sources.remove")}
                      </Button>
                    }
                  />
                ))}
              </List>
            ) : null}
            <div className="flex gap-2">
              <Input
                className="min-w-0 flex-1"
                value={ruleDraft}
                onChange={(event) => setRuleDraft(event.target.value)}
                placeholder={t("knowledge.soul.rulePlaceholder")}
                aria-label={t("knowledge.soul.rulePlaceholder")}
              />
              <Button
                type="button"
                variant="secondary"
                onClick={() => {
                  if (ruleDraft.trim()) {
                    setSoul({ ...soul, rules: [...soul.rules, ruleDraft.trim()] });
                    setRuleDraft("");
                  }
                }}
              >
                {t("knowledge.soul.addRule")}
              </Button>
            </div>
          </CardBody>
          <CardFoot>
            <Button
              type="button"
              variant="primary"
              onClick={() => void saveSoul()}
              data-testid="knowledge-soul-save"
            >
              {t("knowledge.soul.save")}
            </Button>
          </CardFoot>
        </Card>
      ) : null}

      {tab === "memory" ? (
        <Card as="section" data-testid="knowledge-memory">
          <CardHead level={2} title={t("knowledge.tabs.memory")} />
          <CardBody className="pb-3">
            <div className="flex gap-2">
              <Input
                className="min-w-0 flex-1"
                value={memoryDraft}
                onChange={(event) => setMemoryDraft(event.target.value)}
                data-testid="knowledge-memory-input"
                placeholder={t("knowledge.memory.placeholder")}
                aria-label={t("knowledge.memory.placeholder")}
              />
              <Button
                type="button"
                variant="primary"
                busy={inFlight.has("memory")}
                disabled={inFlight.has("memory")}
                onClick={() => void addMemory()}
                data-testid="knowledge-memory-add"
              >
                {t("knowledge.memory.pin")}
              </Button>
            </div>
          </CardBody>
          <List>
            {memories.map((item) => (
              <ListRow
                key={item.id}
                title={item.text}
                data-testid="knowledge-memory-row"
                meta={
                  item.pinned ? (
                    <Badge tone="accent" size="sm">
                      {t("knowledge.memory.pinned")}
                    </Badge>
                  ) : null
                }
                actions={
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    tone="danger"
                    onClick={() =>
                      void apiFetch(`/api/v1/knowledge/memories/${item.id}`, { method: "DELETE" }).then(() => reload())
                    }
                  >
                    {t("knowledge.memory.forget")}
                  </Button>
                }
              />
            ))}
          </List>
        </Card>
      ) : null}

      {tab === "map" ? (
        <div className="flex flex-col gap-5" data-testid="knowledge-map-panel">
          <Card as="section">
            <CardHead level={2} title={t("knowledge.map.label")} sub={t("knowledge.map.intro")} />
            <CardBody className="space-y-3">
              {/* The model walkthrough is method, not outcome; it sits one click away. */}
              <details className="rounded-control border border-[var(--line)] bg-[var(--surface)] px-3.5 py-2.5">
                <summary className="cursor-pointer select-none text-label font-semibold text-[var(--ink-2)]">
                  {t("knowledge.map.howItWorks")}
                </summary>
                <p className="mt-2 max-w-read text-label text-[var(--ink-3)]">
                  {t("knowledge.map.howItWorksBody")}
                </p>
              </details>
            </CardBody>
            <CardFoot>
              <Button
                type="button"
                variant="primary"
                busy={mapping}
                disabled={mapping}
                onClick={() => void runMap()}
                data-testid="knowledge-map-run"
              >
                {mapping ? t("knowledge.map.running") : t("knowledge.map.run")}
              </Button>
            </CardFoot>
          </Card>

          {knowledgeMap ? (
            <Card as="section" padded className="space-y-4" data-testid="knowledge-map">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={knowledgeMap.ready ? "ok" : "warn"} dot>
                  {knowledgeMap.ready ? t("knowledge.map.ready") : t("knowledge.map.notReady")}
                </Badge>
                <Badge tone="neutral">
                  {knowledgeMap.source === "live" ? t("knowledge.map.sourceLive") : t("knowledge.map.sourceStub")}
                </Badge>
              </div>
              <FormattedText text={knowledgeMap.overview} className="text-body text-[var(--ink)]" />
              <ul className="flex flex-col gap-3">
                {knowledgeMap.topics.map((topic) => (
                  <li
                    key={`${topic.title}-${topic.verdict}`}
                    className="rounded-control border border-[var(--line)] bg-[var(--surface)] px-4 py-3"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-control font-semibold text-[var(--ink)]">{topic.title}</span>
                      <Badge tone={verdictTone(topic.verdict)} size="sm">
                        {labeled(`knowledge.verdict.${topic.verdict}`, topic.verdict)}
                      </Badge>
                    </div>
                    <FormattedText text={topic.summary} className="mt-1.5 text-control text-[var(--ink-2)]" />
                    {topic.note ? (
                      <FormattedText text={topic.note} className="mt-1 text-label text-[var(--ink-3)]" />
                    ) : null}
                  </li>
                ))}
              </ul>
              {knowledgeMap.gaps.length > 0 ? (
                <div>
                  <p className="text-label font-bold uppercase tracking-[0.06em] text-[var(--ink-3)]">
                    {t("knowledge.map.gaps")}
                  </p>
                  <ul className="mt-2 list-disc space-y-1 pl-5 text-control text-[var(--ink-2)]">
                    {knowledgeMap.gaps.map((gap) => (
                      <li key={gap}>{gap}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </Card>
          ) : null}
        </div>
      ) : null}
    </main>
  );
}
