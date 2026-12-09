"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { messageUnlessBlocked } from "@/lib/gateway-blocked";
import { Link } from "@/lib/nav";
import { SourceMaterialField } from "@/components/source-material-field";
import { DeskSourcePicker } from "@/components/desk-source-picker";
import { PresentationChecksNote } from "@/components/presentation-checks-note";
import {
  MAX_SLIDE_COUNT,
  MIN_SLIDE_COUNT,
  readOutlineChecks,
  readSlideCountInput,
  type PresentationCheckNote,
} from "@/lib/presentation-checks";
import { subscribeModeHandoff } from "@/lib/mode-handoff";
import { Confetti } from "@/components/confetti";
import { EnhancePromptButton } from "@/components/enhance-prompt-button";
import { ExampleGallery } from "@/components/example-gallery";
import { JobProgressList } from "@/components/job-progress";
import { StudioAlert, StudioDisclosure, StudioFrame } from "@/components/studio-frame";
import { Button, Chip } from "@/components/ui";
import { useJobStream } from "@/lib/use-job-stream";
import { ModelSelect } from "@/components/model-select";
import { isGatewayBlockedText } from "@/lib/gateway-blocked";
import { NeedsKeyNote } from "@/components/needs-key-note";
import { StudioEmptyDesk } from "@/components/studio-empty-desk";
import { WorkingStatus } from "@/components/working-status";
import type { JobRegenSubmit } from "@/components/job-regen-panel";
import { PresentationPreview } from "@/components/presentation-preview";
import { OpenSlideStage } from "@/components/open-slide-stage";
import {
  parseOpenSlideDeck,
  type OpenSlideDeck,
  type OpenSlideDensity,
  type OpenSlideMotion,
  type OpenSlidePageCount,
} from "@agentforge/core/open-slide";
import { filenameFromDisposition } from "@/lib/download-name";
import { getLocale, t } from "@/lib/i18n";
import type { PresentationOutline, PresentationOutlineInput } from "@/lib/presentation-outline";
import { parsePresentationOutlineBody } from "@/lib/presentation-outline";
import { presentationStarters } from "@/lib/job-starters";
import { useHostedNeedsKey } from "@/lib/use-desk-needs-key";
import { useJobModel } from "@/lib/use-job-model";
import { modelPickBody, regenModelPick, studioModelPick } from "@/lib/model-choice";
import { apiFetch } from "@/lib/api-client";

function errorMessage(payload: unknown, fallback: string): string {
  // Hosted only: a 403 gateway_blocked is "no usable key", said as the catalog sentence (`gateway-blocked.ts`).
  const blocked = messageUnlessBlocked(payload, () => "");
  if (blocked) {
    return blocked;
  }
  if (payload && typeof payload === "object") {
    const error = (payload as { error?: { message?: unknown } }).error;
    if (error && typeof error.message === "string" && error.message.trim()) {
      return error.message;
    }
  }
  return fallback;
}

export function PresentationsStudio() {
  // Nultron Enterprise: a signed-in tenant may open the desk before adding a key. Hosted only; false elsewhere.
  const needsKey = useHostedNeedsKey();
  const { models, model, pinned: modelPinned, setModel } = useJobModel("presentations");
  const job = useJobStream<OpenSlideDeck | PresentationOutline>();
  const [prompt, setPrompt] = useState("");
  const [sourceText, setSourceText] = useState("");
  const [sourceTitle, setSourceTitle] = useState<string | null>(null);
  const [sourceFiles, setSourceFiles] = useState<string[]>([]);
  const [deskRefresh, setDeskRefresh] = useState(0);
  const [slideCountText, setSlideCountText] = useState("");
  const [checks, setChecks] = useState<PresentationCheckNote[]>([]);
  const slideCount = readSlideCountInput(slideCountText);
  const [outline, setOutline] = useState<PresentationOutline | null>(null);
  const [deckId, setDeckId] = useState<string | null>(null);
  const [engine, setEngine] = useState<"nultron" | "open-slide">("open-slide");
  const [toolsHost, setToolsHost] = useState<HTMLDivElement | null>(null);
  const [openDeck, setOpenDeck] = useState<OpenSlideDeck | null>(null);
  const [openDeckId, setOpenDeckId] = useState<string | null>(null);
  const [openDecks, setOpenDecks] = useState<Array<{ id: string; title: string }>>([]);
  const [pageCount, setPageCount] = useState<OpenSlidePageCount>("standard");
  const [density, setDensity] = useState<OpenSlideDensity>("light");
  const [motion, setMotion] = useState<OpenSlideMotion>("static");
  const [decks, setDecks] = useState<Array<{ id: string; title: string }>>([]);
  const [savedNote, setSavedNote] = useState(false);
  const [busy, setBusy] = useState<"generate" | "download" | "regen" | "save" | null>(null);
  const [regenIndex, setRegenIndex] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [landed, setLanded] = useState(0);

  function showStarter(next: PresentationOutlineInput) {
    setEngine("nultron");
    setOutline(parsePresentationOutlineBody(next));
    setChecks([]);
    setDeckId(null);
    setSavedNote(false);
  }

  function landOutline(next: PresentationOutline, notes: PresentationCheckNote[]) {
    setOutline(next);
    setChecks(notes);
    setDeckId(null);
    setSavedNote(false);
    setLanded((count) => count + 1);
  }

  const loadDecks = useCallback(async () => {
    const res = await apiFetch("/api/v1/presentations/decks");
    const data = (await res.json().catch(() => null)) as { decks?: Array<{ id: string; title: string }> } | null;
    if (res.ok && data?.decks) {
      setDecks(data.decks);
    }
  }, []);

  const loadOpenDecks = useCallback(async () => {
    const res = await apiFetch("/api/v1/presentations/open-slide/decks");
    const data = (await res.json().catch(() => null)) as { decks?: Array<{ id: string; title: string }> } | null;
    if (res.ok && data?.decks) {
      setOpenDecks(data.decks);
    }
  }, []);

  useEffect(() => {
    void loadDecks();
    void loadOpenDecks();
  }, [loadDecks, loadOpenDecks]);

  async function openSavedOutline(id: string) {
    const res = await apiFetch(`/api/v1/presentations/decks?id=${encodeURIComponent(id)}`);
    const data = (await res.json().catch(() => null)) as { deck?: { id: string; outline: PresentationOutline } } | null;
    if (!res.ok || !data?.deck) {
      setError(errorMessage(data, t("presentation.saveError")));
      return;
    }
    setEngine("nultron");
    setOutline(parsePresentationOutlineBody(data.deck.outline));
    setChecks([]);
    setDeckId(data.deck.id);
    setSavedNote(false);
    setError(null);
  }

  async function openSavedOpenSlide(id: string) {
    const res = await apiFetch(`/api/v1/presentations/open-slide/decks?id=${encodeURIComponent(id)}`);
    const data = (await res.json().catch(() => null)) as { deck?: { id: string; deck: OpenSlideDeck } } | null;
    if (!res.ok || !data?.deck) {
      setError(errorMessage(data, t("presentation.saveError")));
      return;
    }
    setEngine("open-slide");
    setOpenDeck(parseOpenSlideDeck(data.deck.deck));
    setOpenDeckId(data.deck.id);
    setSavedNote(false);
    setError(null);
  }

  async function onSave() {
    if (busy) {
      return;
    }
    if (engine === "open-slide") {
      if (!openDeck) {
        return;
      }
      setBusy("save");
      setError(null);
      setSavedNote(false);
      try {
        const res = await apiFetch("/api/v1/presentations/open-slide/decks", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: openDeckId ?? undefined, deck: openDeck }),
        });
        const data = (await res.json().catch(() => null)) as { deck?: { id: string } } | null;
        if (!res.ok || !data?.deck) {
          throw new Error(errorMessage(data, t("presentation.saveError")));
        }
        setOpenDeckId(data.deck.id);
        setSavedNote(true);
        await loadOpenDecks();
      } catch (err) {
        setError(err instanceof Error ? err.message : t("presentation.saveError"));
      } finally {
        setBusy(null);
      }
      return;
    }
    if (!outline) {
      return;
    }
    setBusy("save");
    setError(null);
    setSavedNote(false);
    try {
      const res = await apiFetch("/api/v1/presentations/decks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: deckId ?? undefined, outline }),
      });
      const data = (await res.json().catch(() => null)) as { deck?: { id: string } } | null;
      if (!res.ok || !data?.deck) {
        throw new Error(errorMessage(data, t("presentation.saveError")));
      }
      setDeckId(data.deck.id);
      setSavedNote(true);
      await loadDecks();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("presentation.saveError"));
    } finally {
      setBusy(null);
    }
  }

  useEffect(
    () =>
      subscribeModeHandoff("presentations", (handoff) => {
        setSourceText(handoff.sourceText);
        setSourceTitle(handoff.title ?? null);
        setPrompt(handoff.prompt);
        setError(null);
      }),
    [],
  );

  async function onGenerate(event: FormEvent) {
    event.preventDefault();
    const topic = prompt.trim();
    if (!topic || busy || needsKey) {
      return;
    }
    setBusy("generate");
    setError(null);
    setChecks([]);
    try {
      if (engine === "open-slide") {
        const data = await job.run("/api/v1/presentations/open-slide/stream", {
          prompt: topic,
          brief: { pageCount, density, motion },
          ...modelPickBody(studioModelPick(model, modelPinned)),
          sourceText: sourceText.trim() || undefined,
          sourceFiles: sourceFiles.length > 0 ? sourceFiles : undefined,
        });
        if (!data || !("pages" in data)) {
          setOpenDeck(null);
          return;
        }
        setOpenDeck(parseOpenSlideDeck(data));
        setOpenDeckId(null);
        setSavedNote(false);
        setLanded((count) => count + 1);
        return;
      }
      const data = await job.run("/api/v1/presentations/stream", {
        prompt: `${topic}\n\n${t("presentation.shapeNote", {
          length: t(
            pageCount === "short"
              ? "presentation.openSlidePagesShort"
              : pageCount === "deep"
                ? "presentation.openSlidePagesDeep"
                : "presentation.openSlidePagesStandard",
          ),
          style: t(
            density === "minimal"
              ? "presentation.openSlideDensityMinimal"
              : density === "standard" || density === "dense"
                ? "presentation.openSlideDensityStandard"
                : "presentation.openSlideDensityLight",
          ),
        })}`,
        // Only a deliberate pick travels as pinned: a seeded default stays rescuable by the host's fallback.
        ...modelPickBody(studioModelPick(model, modelPinned)),
        sourceText: sourceText.trim() || undefined,
        sourceFiles: sourceFiles.length > 0 ? sourceFiles : undefined,
        slideCount: slideCount.value ?? undefined,
      });
      if (!data || !("slides" in data)) {
        setOutline(null);
        return;
      }
      landOutline(parsePresentationOutlineBody(data), readOutlineChecks(data));
    } catch (err) {
      if (engine === "open-slide") {
        setOpenDeck(null);
      } else {
        setOutline(null);
      }
      setError(err instanceof Error ? err.message : t("presentation.generateError"));
    } finally {
      setBusy(null);
    }
  }

  async function onRegenerate(index: number, payload: JobRegenSubmit) {
    if (!outline || busy || needsKey) {
      return;
    }
    setBusy("regen");
    setRegenIndex(index);
    setError(null);
    try {
      const res = await apiFetch("/api/v1/presentations/regenerate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          outline,
          slideIndex: index,
          prompt,
          instruction: payload.instruction || undefined,
          ...modelPickBody(regenModelPick(payload.model, model, modelPinned)),
          attachments: payload.attachments.length > 0 ? payload.attachments : undefined,
          sourceText: sourceText.trim() || undefined,
          sourceFiles: sourceFiles.length > 0 ? sourceFiles : undefined,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(errorMessage(data, t("presentation.regenError")));
      }
      setOutline(parsePresentationOutlineBody(data));
      setChecks([]);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("presentation.regenError"));
    } finally {
      setBusy(null);
      setRegenIndex(null);
    }
  }

  async function onDownload() {
    const payload = engine === "open-slide" ? openDeck : outline;
    if (!payload || busy) {
      return;
    }
    setBusy("download");
    setError(null);
    try {
      const res = await apiFetch(
        engine === "open-slide" ? "/api/v1/presentations/open-slide/pptx" : "/api/v1/presentations/pptx",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        },
      );
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        throw new Error(errorMessage(data, t("presentation.downloadError")));
      }
      const blob = await res.blob();
      const disposition = res.headers.get("Content-Disposition") ?? "";
      const filename = filenameFromDisposition(disposition) ?? "presentation.pptx";
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = filename;
      anchor.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("presentation.downloadError"));
    } finally {
      setBusy(null);
    }
  }

  const shownError = error ?? job.error?.message ?? null;
  const showingOpenSlide = engine === "open-slide";
  const hasDeck = showingOpenSlide ? openDeck !== null : outline !== null;

  const lengthChips = (
    <div className="flex flex-wrap items-center gap-1.5" data-testid="presentations-open-slide-pages">
      <span className="mr-1 text-[length:var(--t-xs)] font-medium text-[var(--ink-3)]">
        {t("presentation.openSlidePages")}
      </span>
      {(
        [
          ["short", "presentation.openSlidePagesShort"],
          ["standard", "presentation.openSlidePagesStandard"],
          ["deep", "presentation.openSlidePagesDeep"],
        ] as const
      ).map(([value, key]) => (
        <Chip
          key={value}
          disabled={busy !== null}
          pressed={pageCount === value}
          data-testid={`presentations-length-${value}`}
          onClick={() => setPageCount(value)}
        >
          {t(key)}
        </Chip>
      ))}
    </div>
  );

  const styleChips = (
    <div className="flex flex-wrap items-center gap-1.5" data-testid="presentations-open-slide-density">
      <span className="mr-1 text-[length:var(--t-xs)] font-medium text-[var(--ink-3)]">
        {t("presentation.openSlideDensity")}
      </span>
      {(
        [
          ["minimal", "presentation.openSlideDensityMinimal"],
          ["light", "presentation.openSlideDensityLight"],
          ["standard", "presentation.openSlideDensityStandard"],
        ] as const
      ).map(([value, key]) => (
        <Chip
          key={value}
          disabled={busy !== null}
          pressed={density === value}
          data-testid={`presentations-style-${value}`}
          onClick={() => setDensity(value)}
        >
          {t(key)}
        </Chip>
      ))}
    </div>
  );

  const topicField = (
    <textarea
      value={prompt}
      onChange={(event) => setPrompt(event.target.value)}
      rows={hasDeck ? 2 : 3}
      data-ui="textarea"
      className="min-h-24 w-full resize-none"
      placeholder={t("presentation.promptPlaceholder")}
      disabled={busy !== null}
      data-testid="presentations-prompt"
      aria-label={t("presentation.ask")}
    />
  );

  return (
    <StudioFrame
      mode="presentations"
      headerVariant="mode"
      title={t("presentation.title")}
      outcome={t("presentation.expectedInputs")}
      testId="presentations-studio"
      actions={
        hasDeck ? (
          <Button
            variant="primary"
            onClick={() => void onDownload()}
            disabled={busy !== null}
            data-testid="presentations-download"
          >
            {busy === "download" ? <WorkingStatus label={t("presentation.building")} /> : t("presentation.download")}
          </Button>
        ) : null
      }
      alerts={
        shownError && !isGatewayBlockedText(shownError) ? (
          <StudioAlert tone="danger" testId="presentations-error">
            {shownError}
            {/gateway|api key|settings|runtime_stub|live gateway/i.test(shownError) && !/settings/i.test(shownError) ? (
              <>
                {" "}
                <Link href="/settings" className="underline">
                  {t("presentation.openSettings")}
                </Link>
                .
              </>
            ) : null}
          </StudioAlert>
        ) : null
      }
    >
      <ExampleGallery mode="presentations" onSelect={(entry) => setPrompt(entry.prompt)} />

      <form
        className={hasDeck ? "space-y-3" : "studio-composer"}
        onSubmit={(event) => void onGenerate(event)}
        // A file made in Chat since this pane mounted shows up the next time the form is used.
        onFocusCapture={() => setDeskRefresh((count) => count + 1)}
        data-testid="presentations-studio-prompt-bar"
      >
        <div className={hasDeck ? "space-y-3" : "studio-composer-body"}>
          {hasDeck ? null : (
            <div className="space-y-3" data-testid="presentations-open-slide-choices">
              <label className="block text-[length:var(--t-sm)] font-semibold text-[var(--ink)]">
                {t("presentation.ask")}
                <span className="mt-2 block font-normal">{topicField}</span>
              </label>
              {lengthChips}
              {styleChips}
            </div>
          )}
          <div className="flex flex-col items-start gap-3">
            {needsKey ? <NeedsKeyNote testId="presentations-needs-key" /> : null}
            {hasDeck ? null : (
              <Button
                type="submit"
                variant="primary"
                disabled={busy !== null || job.busy || !prompt.trim() || needsKey}
                data-testid="presentations-generate"
              >
                {busy === "generate" || job.busy ? (
                  <WorkingStatus label={t("presentation.generating")} />
                ) : (
                  t("presentation.generate")
                )}
              </Button>
            )}
            <StudioDisclosure
              className="w-full min-w-0"
              testId="presentations-more-details"
              summary={t("presentation.more")}
              summaryTestId="presentations-more"
            >
              {hasDeck ? (
                <label className="block text-[length:var(--t-sm)] font-semibold text-[var(--ink-2)]">
                  {t("presentation.ask")}
                  <span className="mt-1.5 block font-normal">{topicField}</span>
                </label>
              ) : null}
              {hasDeck ? (
                <div className="space-y-2" data-testid="presentations-open-slide-choices">
                  {lengthChips}
                  {styleChips}
                </div>
              ) : null}
              <label className="flex flex-col gap-1 text-[length:var(--t-xs)] font-medium text-[var(--ink-2)]">
                {t("presentation.engineLabel")}
                <select
                  className="select-field w-full"
                  value={engine}
                  disabled={busy !== null}
                  data-testid="presentations-engine"
                  aria-label={t("presentation.engineLabel")}
                  onChange={(event) => setEngine(event.target.value === "open-slide" ? "open-slide" : "nultron")}
                >
                  <option value="nultron">{t("presentation.engineNultron")}</option>
                  <option value="open-slide">{t("presentation.engineOpenSlide")}</option>
                </select>
              </label>
              {engine === "nultron" ? (
                <label className="flex flex-col gap-1 text-[length:var(--t-xs)] font-medium text-[var(--ink-2)]">
                  {t("presentation.slideCount.label")}
                  <input
                    type="text"
                    inputMode="numeric"
                    maxLength={2}
                    className="select-field w-full"
                    value={slideCountText}
                    disabled={busy !== null}
                    placeholder={t("presentation.slideCount.placeholder")}
                    aria-invalid={slideCount.invalid}
                    data-testid="presentations-slide-count"
                    onChange={(event) => setSlideCountText(event.target.value.replace(/\D/g, ""))}
                  />
                  <span
                    className={slideCount.invalid ? "text-[var(--danger)]" : "text-[var(--ink-3)]"}
                    data-testid="presentations-slide-count-hint"
                  >
                    {t("presentation.slideCount.hint", { min: MIN_SLIDE_COUNT, max: MAX_SLIDE_COUNT })}
                  </span>
                </label>
              ) : null}
              <label className="flex flex-col gap-1 text-[length:var(--t-xs)] font-medium text-[var(--ink-2)]">
                {t("presentation.openSlideMotion")}
                <select
                  className="select-field w-full"
                  value={motion}
                  disabled={busy !== null}
                  data-testid="presentations-open-slide-motion"
                  aria-label={t("presentation.openSlideMotion")}
                  onChange={(event) => setMotion(event.target.value as OpenSlideMotion)}
                >
                  <option value="static">{t("presentation.openSlideMotionStatic")}</option>
                  <option value="subtle">{t("presentation.openSlideMotionSubtle")}</option>
                  <option value="rich">{t("presentation.openSlideMotionRich")}</option>
                </select>
              </label>
              <ModelSelect
                models={models}
                value={model}
                onChange={setModel}
                disabled={busy !== null || models.length === 0}
                testId="presentations-studio-model"
                className="select-field w-full"
              />
              <EnhancePromptButton
                text={prompt}
                surface="presentations"
                model={model}
                disabled={busy !== null}
                testId="presentations-enhance"
                onApply={setPrompt}
              />
              <SourceMaterialField
                value={sourceText}
                onChange={setSourceText}
                title={sourceTitle}
                onTitle={setSourceTitle}
                disabled={busy !== null}
                testIdPrefix="presentations"
              />
              <DeskSourcePicker
                selected={sourceFiles}
                onChange={setSourceFiles}
                disabled={busy !== null}
                pastedChars={sourceText.length}
                refreshKey={deskRefresh}
              />
              <div className="flex flex-wrap gap-2">
                {presentationStarters(getLocale()).map((starter) => (
                  <Button
                    key={starter.id}
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      showStarter(starter.outline);
                      setError(null);
                    }}
                    data-testid="presentations-starter"
                  >
                    {starter.label}
                  </Button>
                ))}
              </div>
              {decks.length > 0 ? (
                <div data-testid="presentations-deck-list">
                  <p className="text-[length:var(--t-xs)] font-semibold text-[var(--ink-2)]">
                    {t("presentation.savedDecks")}
                  </p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {decks.map((deck) => (
                      <Button
                        key={deck.id}
                        variant="secondary"
                        size="sm"
                        data-testid="presentations-deck-open"
                        onClick={() => void openSavedOutline(deck.id)}
                      >
                        {deck.title}
                      </Button>
                    ))}
                  </div>
                </div>
              ) : null}
              {openDecks.length > 0 ? (
                <div data-testid="presentations-open-slide-deck-list">
                  <div className="mt-2 flex flex-wrap gap-2">
                    {openDecks.map((deck) => (
                      <Button
                        key={deck.id}
                        variant="secondary"
                        size="sm"
                        data-testid="presentations-open-slide-deck-open"
                        onClick={() => void openSavedOpenSlide(deck.id)}
                      >
                        {deck.title}
                      </Button>
                    ))}
                  </div>
                </div>
              ) : null}
              {hasDeck ? (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => void onSave()}
                  disabled={busy !== null}
                  data-testid="presentations-save-deck"
                >
                  {busy === "save" ? t("presentation.savingDeck") : t("presentation.saveDeck")}
                </Button>
              ) : null}
              {savedNote ? (
                <p className="text-[length:var(--t-sm)] text-[var(--ink-2)]" data-testid="presentations-deck-saved">
                  {t("presentation.deckSaved")}
                </p>
              ) : null}
              <p className="text-[length:var(--t-xs)] text-[var(--ink-3)]" data-testid="presentations-download-note">
                {showingOpenSlide ? t("presentation.openSlideDownloadNote") : t("presentation.downloadNote")}
              </p>
              {hasDeck ? (
                <Button
                  type="submit"
                  variant="secondary"
                  size="sm"
                  disabled={busy !== null || job.busy || !prompt.trim() || needsKey}
                  data-testid="presentations-generate"
                >
                  {busy === "generate" || job.busy ? t("presentation.generating") : t("presentation.generate")}
                </Button>
              ) : null}
              <div ref={setToolsHost} />
            </StudioDisclosure>
          </div>
          {busy === "generate" || job.busy ? (
            <JobProgressList progress={job.progress} busy mode="presentations" testId="presentations-progress" />
          ) : null}
        </div>
      </form>

      <div className="pt-2">
        {showingOpenSlide && openDeck ? (
          <div className="enter-rise relative">
            {landed > 0 ? <Confetti key={landed} /> : null}
            <OpenSlideStage
              key={`${openDeck.id}:${openDeck.meta.createdAt}`}
              deck={openDeck}
              onChange={(next) => {
                setOpenDeck(next);
                setSavedNote(false);
              }}
            />
          </div>
        ) : outline && !showingOpenSlide ? (
          <div className="enter-rise relative">
            {landed > 0 ? <Confetti key={landed} /> : null}
            <PresentationChecksNote notes={checks} />
            <PresentationPreview
              outline={outline}
              models={models}
              defaultModel={model}
              regeneratingIndex={regenIndex}
              onRegenerate={(index, payload) => void onRegenerate(index, payload)}
              onOutlineChange={(next) => {
                setOutline(next);
                setChecks([]);
                setSavedNote(false);
              }}
              variant="simple"
              toolsHost={toolsHost}
            />
          </div>
        ) : hasDeck || busy !== null ? null : (
          <StudioEmptyDesk mode="presentations" flush />
        )}
      </div>
    </StudioFrame>
  );
}
