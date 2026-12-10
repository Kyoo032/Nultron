"use client";

import { useEffect, useRef, useState, type ChangeEvent, type CSSProperties, type FormEvent } from "react";
import { ArtifactActions } from "@/components/artifact-actions";
import { Confetti } from "@/components/confetti";
import { DataAnalysisView } from "@/components/data-analysis-view";
import { DataGrid } from "@/components/data-grid";
import { DatasetProfile } from "@/components/dataset-profile";
import { EnhancePromptButton } from "@/components/enhance-prompt-button";
import { JobProgressList } from "@/components/job-progress";
import { ModelSelect } from "@/components/model-select";
import { isGatewayBlockedText } from "@/lib/gateway-blocked";
import { NeedsKeyNote } from "@/components/needs-key-note";
import { StudioEmptyDesk } from "@/components/studio-empty-desk";
import { StudioAlert, StudioDisclosure, StudioFrame } from "@/components/studio-frame";
import { Button } from "@/components/ui";
import { WorkingStatus } from "@/components/working-status";
import {
  DATASET_ACCEPT,
  createPastedDataset,
  formatBytes,
  getDataset,
  listDatasets,
  uploadDatasetFile,
  type DataAnalysisResult,
  type DatasetPayload,
  type DatasetSummary,
} from "@/lib/data-client";
import { useHostedNeedsKey } from "@/lib/use-desk-needs-key";
import { useJobModel } from "@/lib/use-job-model";
import { modelPickBody, studioModelPick } from "@/lib/model-choice";
import { useJobStream } from "@/lib/use-job-stream";
import { useProductBrand } from "@/lib/product-brand";
import { t } from "@/lib/i18n";
import { PROMPT_ACTIONS, PROMPT_ROW } from "@/lib/prompt-row";
import { labeled } from "@/lib/ui-copy";
import { SettingsLinkHint } from "@/components/settings-link-hint";

const DATA_STARTERS = [
  {
    id: "vendor-concentration",
    label: "Vendor concentration",
    prompt:
      "Analyze this table for concentration: top rows by share of the total, whether any single one exceeds 30%, and where switching leverage exists.",
  },
  {
    id: "anomaly-scan",
    label: "Anomaly scan",
    prompt:
      "Scan this dataset for anomalies: duplicate key rows, values far outside the column distribution, negatives where impossible, and missing cells.",
  },
  {
    id: "trend",
    label: "Trend over time",
    prompt: "If there is a date column, show how the main numeric column moves over time and name the biggest change.",
  },
] as const;

const HISTORY_MAX = 5;

type Shown = { result: DataAnalysisResult };
type HistoryItem = { question: string; summary: string };

function needsSettingsHint(message: string): boolean {
  return /gateway|api key|settings|runtime_stub|live gateway/i.test(message);
}

export function DataStudio() {
  const { productName } = useProductBrand();
  // Nultron Enterprise: a signed-in tenant may open the desk before adding a key. Hosted only; false elsewhere.
  const needsKey = useHostedNeedsKey();
  const { models, model, pinned: modelPinned, setModel } = useJobModel("data");
  const job = useJobStream<DataAnalysisResult>();
  const fileInput = useRef<HTMLInputElement | null>(null);
  const [prompt, setPrompt] = useState("");
  const [pasted, setPasted] = useState("");
  const [dataset, setDataset] = useState<DatasetPayload | null>(null);
  const [saved, setSaved] = useState<DatasetSummary[]>([]);
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [shown, setShown] = useState<Shown | null>(null);
  const [landed, setLanded] = useState(0);
  const [loading, setLoading] = useState<"upload" | "paste" | "open" | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [showPreview, setShowPreview] = useState(false);

  const error = localError ?? job.error?.message ?? null;
  const busy = job.busy || loading !== null;

  useEffect(() => {
    let cancelled = false;
    listDatasets().then(
      (items) => {
        if (!cancelled) {
          setSaved(items);
        }
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, []);

  function adopt(next: DatasetPayload) {
    setDataset(next);
    setHistory([]);
    setShown(null);
    setLocalError(null);
    setSaved((items) => (items.some((item) => item.id === next.id) ? items : [next, ...items]));
  }

  async function onUpload(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) {
      return;
    }
    setLoading("upload");
    setLocalError(null);
    try {
      adopt(await uploadDatasetFile(file));
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : t("data.errors.upload"));
    } finally {
      setLoading(null);
    }
  }

  async function onUsePasted() {
    if (!pasted.trim()) {
      return;
    }
    setLoading("paste");
    setLocalError(null);
    try {
      adopt(await createPastedDataset(t("data.pastedTable"), pasted));
      setPasted("");
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : t("data.errors.paste"));
    } finally {
      setLoading(null);
    }
  }

  async function onOpenSaved(id: string) {
    if (!id) {
      return;
    }
    setLoading("open");
    setLocalError(null);
    try {
      adopt(await getDataset(id));
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : t("data.errors.open"));
    } finally {
      setLoading(null);
    }
  }

  async function onGenerate(event: FormEvent) {
    event.preventDefault();
    const question = prompt.trim();
    if (!question || busy || needsKey) {
      return;
    }
    if (!dataset) {
      setLocalError(t("data.errors.needTable"));
      return;
    }
    setLocalError(null);
    const result = await job.run("/api/v1/data/stream", {
      datasetId: dataset.id,
      prompt: question,
      // Only a deliberate pick travels as pinned: a seeded default stays rescuable by the host's fallback.
      ...modelPickBody(studioModelPick(model, modelPinned)),
      history,
    });
    if (result) {
      setShown({ result });
      setLanded((count) => count + 1);
      setHistory((items) => [...items, { question, summary: result.analysis.summary }].slice(-HISTORY_MAX));
      setPrompt("");
    }
  }

  return (
    <StudioFrame
      mode="data"
      headerVariant="mode"
      title={t("data.title")}
      outcome={t("data.expectedInputs")}
      testId="data-studio"
      alerts={
        error && !isGatewayBlockedText(error) ? (
          <StudioAlert tone="danger" testId="data-error">
            {error}
            {needsSettingsHint(error) && !/settings/i.test(error) ? (
              <>
                {" "}
                <SettingsLinkHint i18nKey="data.openSettings" />
              </>
            ) : null}
          </StudioAlert>
        ) : null
      }
    >
      {/* Where the profile and the SQL trace come from. Not needed to get started. */}
      <StudioDisclosure summary={t("data.howItWorks")} testId="data-how">
        <p className="max-w-[68ch] text-[length:var(--t-xs)] text-[var(--ink-3)]">
          {t("data.howItWorksBody", { productName })}
        </p>
      </StudioDisclosure>
      <div className="grid items-start gap-5 lg:[grid-template-columns:380px_minmax(0,1fr)]">
        <section className="studio-panel space-y-3" data-testid="data-source">
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={fileInput}
              type="file"
              accept={DATASET_ACCEPT}
              className="hidden"
              onChange={(event) => void onUpload(event)}
              data-testid="data-file-input"
            />
            <Button
              variant="primary"
              onClick={() => fileInput.current?.click()}
              disabled={busy}
              data-testid="data-upload"
            >
              {loading === "upload" ? <WorkingStatus label={t("data.reading")} /> : t("data.upload")}
            </Button>
            {saved.length > 0 ? (
              <select
                className="input"
                value={dataset?.id ?? ""}
                onChange={(event) => void onOpenSaved(event.target.value)}
                disabled={busy}
                aria-label={t("data.savedAria")}
                data-testid="data-saved"
              >
                <option value="">{t("data.savedPlaceholder")}</option>
                {saved.map((item) => (
                  <option key={item.id} value={item.id}>
                    {t("data.savedOption", { name: item.name, rows: item.rows })}
                  </option>
                ))}
              </select>
            ) : null}
          </div>
          {/* The optional second way in. The primary input — the upload above — stays open. */}
          <StudioDisclosure summary={t("data.pasteOptional")} testId="data-paste">
            <div>
              <label htmlFor="data-csv" className="panel-label">
                {t("data.pasteLabel")}
              </label>
              <textarea
                id="data-csv"
                rows={6}
                value={pasted}
                onChange={(event) => setPasted(event.target.value)}
                data-ui="textarea"
                className="mt-2 font-mono text-[length:var(--t-xs)]"
                placeholder={t("data.pastePlaceholder")}
                disabled={busy}
                data-testid="data-csv"
              />
              <Button
                variant="secondary"
                size="sm"
                className="mt-2"
                onClick={() => void onUsePasted()}
                disabled={busy || !pasted.trim()}
                data-testid="data-use-pasted"
              >
                {loading === "paste" ? t("data.reading") : t("data.usePasted")}
              </Button>
            </div>
          </StudioDisclosure>
          {dataset ? (
            <div className="space-y-2" data-testid="data-dataset">
              <p className="text-[length:var(--t-sm)] font-semibold text-[var(--ink)]" data-testid="data-dataset-name">
                {dataset.name}
              </p>
              <p className="text-[length:var(--t-xs)] text-[var(--ink-3)]">
                {t("data.datasetMeta", {
                  rows: dataset.rows,
                  cols: dataset.cols,
                  size: formatBytes(dataset.sizeBytes),
                })}
              </p>
              <DatasetProfile profile={dataset.profile} testId="data-profile" />
              <button
                type="button"
                className="text-[length:var(--t-xs)] font-semibold text-[var(--accent-ink)] underline-offset-2 hover:underline"
                onClick={() => setShowPreview((value) => !value)}
                data-testid="data-preview-toggle"
              >
                {showPreview ? t("data.hideRows") : t("data.showRows")}
              </button>
              {showPreview ? (
                <DataGrid
                  columns={dataset.preview.columns}
                  rows={dataset.preview.rows}
                  maxRows={100}
                  testId="data-preview"
                  caption={t("data.previewCaption", { total: dataset.preview.total })}
                />
              ) : null}
            </div>
          ) : null}
        </section>
        <div className="space-y-4">
          {job.busy || (job.progress.phases.length > 0 && !shown) ? (
            <JobProgressList progress={job.progress} busy={job.busy} mode="data" testId="data-progress" />
          ) : null}
          {shown ? (
            <div className="enter-rise relative space-y-4">
              {landed > 0 ? <Confetti key={landed} /> : null}
              <ArtifactActions
                title={shown.result.analysis.title}
                markdown={shown.result.markdown}
                artifactId={shown.result.artifactId}
                kbType="Analysis"
                disabled={busy}
                testIdPrefix="data"
              />
              <DataAnalysisView analysis={shown.result.analysis} testIdPrefix="data" />
            </div>
          ) : null}
          <div className="flex flex-col gap-2" data-testid="data-starters">
            {DATA_STARTERS.map((starter, index) => (
              <button
                key={starter.id}
                type="button"
                data-ui="card"
                data-interactive=""
                className="enter-rise px-4 py-3 text-left text-[length:var(--t-sm)] font-medium text-[var(--ink)]"
                style={{ "--i": index } as CSSProperties}
                data-testid="data-starter"
                onClick={() => setPrompt(labeled(`data.starters.${starter.id}.prompt`, starter.prompt))}
                disabled={busy}
              >
                {labeled(`data.starters.${starter.id}.label`, starter.label)}
              </button>
            ))}
          </div>
        </div>
      </div>
      <form
        className="studio-composer"
        onSubmit={(event) => void onGenerate(event)}
        data-testid="data-studio-prompt-bar"
      >
        <div className="studio-composer-body">
          <div className={PROMPT_ROW}>
            <input
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              data-ui="input"
              className="min-w-0 flex-1"
              placeholder={dataset ? t("data.promptWithTable") : t("data.promptNoTable")}
              disabled={busy}
              data-testid="data-prompt"
            />
            <div className={PROMPT_ACTIONS}>
              {job.busy ? (
                <Button variant="secondary" onClick={job.cancel} data-testid="data-cancel">
                  {t("data.cancel")}
                </Button>
              ) : null}
              <Button
                type="submit"
                variant="primary"
                disabled={busy || !prompt.trim() || needsKey}
                data-testid="data-generate"
              >
                {job.busy ? <WorkingStatus label={t("data.working")} /> : t("data.analyze")}
              </Button>
            </div>
          </div>
          {needsKey ? (
            <NeedsKeyNote testId="data-needs-key" className="text-[length:var(--t-xs)] text-[var(--ink-3)]" />
          ) : null}
        </div>
        <div className="studio-composer-bar">
          <EnhancePromptButton
            text={prompt}
            surface="data"
            model={model}
            disabled={busy}
            testId="data-enhance"
            onApply={setPrompt}
          />
          <ModelSelect
            models={models}
            value={model}
            onChange={setModel}
            disabled={busy}
            testId="data-studio-model"
            className="select-field min-w-0 max-w-md flex-1 basis-48"
          />
          {history.length > 0 ? (
            <span className="text-[length:var(--t-xs)] text-[var(--ink-3)]" data-testid="data-history">
              {t("data.followUp", { n: history.length + 1 })}
            </span>
          ) : null}
        </div>
      </form>
      {dataset || shown || busy || job.progress.phases.length > 0 ? null : <StudioEmptyDesk mode="data" />}
    </StudioFrame>
  );
}
