"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent } from "react";
import type { MediaPrice } from "@agentforge/core/media-pricing";
import {
  musicCapabilities,
  MUSIC_LYRICS_MAX,
  MUSIC_PROMPT_MAX,
  MUSIC_STYLE_MAX,
  MUSIC_TITLE_MAX,
} from "@agentforge/core/audio-capabilities";
import { GalleryAudio } from "@/components/gallery-media";
import { MascotSlot } from "@/components/mascot-slot";
import { ModelSelect } from "@/components/model-select";
import { StudioEmptyDesk } from "@/components/studio-empty-desk";
import { StudioAlert, StudioDisclosure, StudioFrame } from "@/components/studio-frame";
import { Button } from "@/components/ui";
import { WorkingStatus } from "@/components/working-status";
import { SettingsLinkHint } from "@/components/settings-link-hint";
import { isGatewayBlockedText } from "@/lib/gateway-blocked";
import { useHostedNeedsKey } from "@/lib/use-desk-needs-key";
import { t } from "@/lib/i18n";
import { PROMPT_INPUT, PROMPT_ROW, PROMPT_SUBMIT } from "@/lib/prompt-row";
import { mediaPriceHints, musicEstimateView } from "@/lib/media-estimate";
import { keepModelChoice } from "@/lib/model-choice";
import { musicPickerEmpty, readApiErrorMessage } from "@/lib/music-models";
import { apiFetch, mediaSrc } from "@/lib/api-client";
import { activeCostConfirm, musicCostSignature, type CostConfirmPrompt } from "@/lib/cost-confirm";
import { useProductBrand } from "@/lib/product-brand";

type StudioModel = {
  id: string;
  label: string;
  provider?: string;
  inputModalities: string[];
  contextLength?: number;
  /** Flat per-job price for the cost estimate; null when the gateway catalog has no figure. */
  price?: MediaPrice | null;
};

type LibraryItem = {
  id: string;
  url: string;
  mime: string;
  createdAt: string;
  prompt?: string;
  model?: string;
  title?: string;
  style?: string;
  instrumental?: boolean;
  durationSeconds?: number;
  /** The host's word that the file is gone from the store: the row lists, the player does not load. */
  fileMissing?: boolean;
};

/**
 * `speechUnavailable` is the host's reason the voice-over control is off, or null when a
 * text-to-speech model the job route can reach appears in the live catalog.
 */
type LibraryResponse = {
  items: LibraryItem[];
  models: StudioModel[];
  defaultModel: string;
  ready: boolean;
  speechUnavailable: "no_audio_models" | "realtime_only" | "none_on_key" | null;
};

const MODES = [
  { id: "describe", labelKey: "music.modeDescribe", hintKey: "music.describeHint" },
  { id: "custom", labelKey: "music.modeCustom", hintKey: "music.customHint" },
] as const;

type Mode = (typeof MODES)[number]["id"];

export function MusicStudio() {
  const { gatewayName } = useProductBrand();
  const [items, setItems] = useState<LibraryItem[]>([]);
  const [models, setModels] = useState<StudioModel[]>([]);
  const [listed, setListed] = useState(false);
  const [model, setModel] = useState("");
  const [mode, setMode] = useState<Mode>("describe");
  const [prompt, setPrompt] = useState("");
  const [lyrics, setLyrics] = useState("");
  const [style, setStyle] = useState("");
  const [title, setTitle] = useState("");
  const [instrumental, setInstrumental] = useState(false);
  const [ready, setReady] = useState(true);
  const [speechUnavailable, setSpeechUnavailable] = useState<LibraryResponse["speechUnavailable"]>(null);
  const [loading, setLoading] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [drafting, setDrafting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [costConfirm, setCostConfirm] = useState<CostConfirmPrompt | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await apiFetch("/api/v1/music");
      const data = (await response.json().catch(() => ({}))) as LibraryResponse;
      if (!response.ok) {
        setError(readApiErrorMessage(data, t("music.loadError")));
        setReady(false);
        return;
      }
      setItems(data.items ?? []);
      setModels(data.models ?? []);
      setListed(true);
      // `load` runs again after every generate: keep the model the person chose while it is still listed.
      setModel((current) => keepModelChoice(current, data.models ?? [], data.defaultModel));
      setReady(Boolean(data.ready));
      setSpeechUnavailable(data.speechUnavailable ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("music.loadError"));
      setReady(false);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Nultron Enterprise: a signed-in tenant may open the desk before adding a key (hosted only; false
  // elsewhere). `ready` above is what the gallery read said at mount, so when a key is saved in Settings
  // the studio asks again instead of staying quiet until a reload.
  const keyMissing = useHostedNeedsKey();
  const wasMissing = useRef(false);
  useEffect(() => {
    if (wasMissing.current && !keyMissing) {
      void load();
    }
    wasMissing.current = keyMissing;
  }, [keyMissing, load]);
  const keyReady = ready && !keyMissing;

  const caps = musicCapabilities(model);

  // A model with no lyrics field only ever describes, so a stale "custom" pick is corrected here
  // rather than being sent as a brief the relay cannot read.
  useEffect(() => {
    if (!caps.lyrics) {
      setMode("describe");
    }
  }, [caps.lyrics]);

  const estimate = useMemo(() => musicEstimateView({ model, models }), [model, models]);
  const modelOptions = useMemo(() => {
    const hints = mediaPriceHints("music", models);
    return models.map((item) => ({ ...item, hint: hints[item.id] }));
  }, [models]);

  const brief = mode === "custom" ? lyrics : prompt;
  const busy = generating || drafting;
  // A disabled select with no options says nothing. An empty list the host really answered with means
  // this key can run no music model, and the panel says so with a link to the Models section.
  const noModels = musicPickerEmpty({ loading, models, listed, keyMissing });

  const costSignature = musicCostSignature({ model, mode, instrumental });
  const shownCostConfirm = activeCostConfirm(costConfirm, costSignature);

  async function draftLyrics() {
    if (!prompt.trim() || busy) {
      return;
    }
    setDrafting(true);
    setError(null);
    setCostConfirm(null);
    try {
      const response = await apiFetch("/api/v1/music/lyrics", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: prompt.trim() }),
      });
      const data = (await response.json().catch(() => ({}))) as { text?: string; title?: string };
      if (!response.ok || !data.text) {
        setError(readApiErrorMessage(data, t("music.lyricsError")));
        return;
      }
      setLyrics(data.text);
      if (data.title && !title.trim()) {
        setTitle(data.title);
      }
      setMode("custom");
    } catch (err) {
      setError(err instanceof Error ? err.message : t("music.lyricsError"));
    } finally {
      setDrafting(false);
    }
  }

  async function submitMusic(options?: { confirmCost?: boolean }) {
    if (!brief.trim() || busy || !keyReady) {
      return;
    }
    setGenerating(true);
    setError(null);
    setCostConfirm(null);
    try {
      const response = await apiFetch("/api/v1/music", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode,
          prompt: mode === "describe" ? prompt.trim() : undefined,
          lyrics: mode === "custom" ? lyrics.trim() : undefined,
          style: caps.style ? style.trim() || undefined : undefined,
          title: caps.title ? title.trim() || undefined : undefined,
          instrumental: caps.instrumental ? instrumental : undefined,
          model: model || undefined,
          ...(options?.confirmCost ? { confirmCost: true } : {}),
        }),
      });
      const data = (await response.json().catch(() => ({}))) as {
        error?: {
          code?: string;
          message?: string;
          estimatedUsd?: number;
          thresholdUsd?: number;
          model?: string;
        };
      };
      if (!response.ok) {
        if (response.status === 409 && data.error?.code === "cost_confirmation_required") {
          const estimatedUsd = typeof data.error.estimatedUsd === "number" ? data.error.estimatedUsd : undefined;
          const costLabel = estimatedUsd !== undefined ? `$${estimatedUsd.toFixed(2)}` : "";
          setCostConfirm({
            message:
              data.error.message ??
              (costLabel ? t("music.costConfirm.body", { cost: costLabel }) : t("music.costConfirm.title")),
            estimatedUsd,
            thresholdUsd: typeof data.error.thresholdUsd === "number" ? data.error.thresholdUsd : undefined,
            model: typeof data.error.model === "string" ? data.error.model : model || undefined,
            signature: costSignature,
          });
          return;
        }
        // Whatever the gateway said — model not enabled for this key, quota exhausted, relay missing —
        // is in one of the host's two error shapes. Both reach the banner; neither is swallowed.
        setError(readApiErrorMessage(data, t("music.generateError")));
        return;
      }
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("music.generateError"));
    } finally {
      setGenerating(false);
    }
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    await submitMusic();
  }

  return (
    <StudioFrame
      mode="music"
      headerVariant="mode"
      title={t("music.title")}
      outcome={t("music.expectedInputs")}
      testId="music-studio"
      alerts={
        <>
          {shownCostConfirm ? (
            <StudioAlert
              tone="warn"
              testId="music-studio-cost-confirm"
              actions={
                <>
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={busy}
                    onClick={() => void submitMusic({ confirmCost: true })}
                    data-testid="music-studio-cost-confirm-submit"
                  >
                    {t("music.costConfirm.confirm")}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={busy}
                    onClick={() => setCostConfirm(null)}
                    data-testid="music-studio-cost-confirm-cancel"
                  >
                    {t("music.costConfirm.cancel")}
                  </Button>
                </>
              }
            >
              <p className="font-semibold text-[var(--ink)]">{t("music.costConfirm.title")}</p>
              <p className="mt-0.5 text-[length:var(--t-xs)] text-[var(--ink-2)]">{shownCostConfirm.message}</p>
            </StudioAlert>
          ) : null}

          {error && !isGatewayBlockedText(error) ? (
            <StudioAlert tone="danger" testId="music-studio-error">
              {error}
            </StudioAlert>
          ) : null}
        </>
      }
    >
      <form className="studio-composer" onSubmit={onSubmit} data-testid="music-studio-prompt-bar">
        <div className="studio-composer-body">
          <div className={PROMPT_ROW}>
            {caps.lyrics ? (
              <Button
                variant="secondary"
                size="sm"
                className={PROMPT_SUBMIT}
                onClick={() => void draftLyrics()}
                disabled={busy || !keyReady || noModels || !prompt.trim()}
                data-testid="music-studio-draft-lyrics"
              >
                {drafting ? <WorkingStatus label={t("music.writingLyrics")} /> : t("music.writeLyrics")}
              </Button>
            ) : null}
            <input
              type="text"
              className={PROMPT_INPUT}
              placeholder={t("music.promptPlaceholder")}
              maxLength={MUSIC_PROMPT_MAX}
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              disabled={busy}
              data-testid="music-studio-prompt"
            />
            {generating ? <MascotSlot mode="music" placement="beside" busy decorative /> : null}
            <Button
              type="submit"
              variant="primary"
              className={PROMPT_SUBMIT}
              disabled={busy || !keyReady || noModels || !brief.trim()}
              title={keyReady ? undefined : t("music.needsKey", { gateway: gatewayName, settings: t("rail.settings") })}
              data-testid="music-studio-submit"
            >
              {generating ? <WorkingStatus label={t("music.generating")} /> : t("music.generate")}
            </Button>
            {keyMissing || (!ready && !loading) ? (
              <p className="basis-full text-[length:var(--t-xs)] text-[var(--ink-3)]" data-testid="music-studio-needs-key">
                <SettingsLinkHint i18nKey="music.needsKey" vars={{ gateway: gatewayName }} />
              </p>
            ) : null}
          </div>

          {mode === "custom" ? (
            <textarea
              data-ui="textarea"
              className="min-h-[9rem] w-full resize-y"
              placeholder={t("music.lyricsPlaceholder")}
              maxLength={MUSIC_LYRICS_MAX}
              value={lyrics}
              onChange={(event) => setLyrics(event.target.value)}
              disabled={busy}
              data-testid="music-studio-lyrics"
            />
          ) : null}

          {caps.style || caps.title || caps.instrumental ? (
            /* Style, title and the instrumental toggle are optional on the Suno relay;
               the description and the mode choice already describe the run. */
            <StudioDisclosure summary={t("music.advanced")} testId="music-studio-advanced">
              {caps.style || caps.title ? (
                <div className="flex flex-wrap gap-2">
                  {caps.style ? (
                    <input
                      type="text"
                      data-ui="input"
                      className="min-w-[10rem] flex-1"
                      placeholder={t("music.stylePlaceholder")}
                      maxLength={MUSIC_STYLE_MAX}
                      value={style}
                      onChange={(event) => setStyle(event.target.value)}
                      disabled={busy}
                      data-testid="music-studio-style"
                    />
                  ) : null}
                  {caps.title ? (
                    <input
                      type="text"
                      data-ui="input"
                      className="min-w-[10rem] flex-1"
                      placeholder={t("music.titlePlaceholder")}
                      maxLength={MUSIC_TITLE_MAX}
                      value={title}
                      onChange={(event) => setTitle(event.target.value)}
                      disabled={busy}
                      data-testid="music-studio-title"
                    />
                  ) : null}
                </div>
              ) : null}
              {caps.instrumental ? (
                <label className="flex items-center gap-2 text-[length:var(--t-xs)] text-[var(--ink-2)]">
                  <input
                    type="checkbox"
                    checked={instrumental}
                    onChange={(event) => {
                      setInstrumental(event.target.checked);
                      setCostConfirm(null);
                    }}
                    disabled={busy}
                    data-testid="music-studio-instrumental"
                  />
                  {t("music.instrumental")}
                  <span className="text-[var(--ink-3)]">{t("music.instrumentalHint")}</span>
                </label>
              ) : null}
            </StudioDisclosure>
          ) : null}
        </div>

        <div className="studio-composer-bar">
          <select
            className="select-field"
            value={mode}
            onChange={(event) => {
              setMode(event.target.value as Mode);
              setCostConfirm(null);
            }}
            disabled={busy || !caps.lyrics}
            aria-label={t("music.modeLabel")}
            data-testid="music-studio-mode"
          >
            {MODES.map((item) => (
              <option key={item.id} value={item.id}>
                {t(item.labelKey)}
              </option>
            ))}
          </select>
          {noModels ? null : (
            <ModelSelect
              models={modelOptions}
              value={model}
              onChange={(next) => {
                setModel(next);
                setCostConfirm(null);
              }}
              disabled={busy}
              testId="music-studio-model"
              className="select-field min-w-[12rem] flex-1"
            />
          )}
          {!model || estimate.unknown ? null : (
            <span className="studio-cost-pill" data-testid="music-studio-estimate">
              <span>{estimate.line}</span>
              {estimate.compare ? (
                <span className="studio-cost-compare hidden md:inline" data-testid="music-studio-estimate-compare">
                  · {estimate.compare}
                </span>
              ) : null}
            </span>
          )}
        </div>

        <div className="studio-composer-notes">
          {noModels ? (
            <div data-testid="music-studio-no-models">
              <p className="text-[length:var(--t-xs)] font-semibold text-[var(--ink)]">{t("music.noModels.title")}</p>
              <p className="mt-0.5 text-[length:var(--t-xs)] text-[var(--ink-2)]">
                <SettingsLinkHint i18nKey="music.noModels.body" vars={{ gateway: gatewayName }} />
              </p>
            </div>
          ) : null}
          <p data-testid="music-studio-mode-hint">
            {t(MODES.find((item) => item.id === mode)?.hintKey ?? "music.describeHint")}
          </p>
          <p data-testid="music-studio-takes-note">{t("music.takesNote")}</p>
          {generating ? <p data-testid="music-studio-generating-hint">{t("music.generatingHint")}</p> : null}
        </div>
      </form>

      {/* The voice-over half of the mode. It renders as a reason, not a dead button, because on this
          gateway there is no text-to-speech id a job route can reach. */}
      {speechUnavailable ? (
        <section className="studio-panel" data-testid="music-studio-voice">
          <h2 className="text-[length:var(--t-sm)] font-semibold text-[var(--ink)]">{t("music.voiceHeading")}</h2>
          <p
            className="mt-1 max-w-[68ch] text-[length:var(--t-xs)] text-[var(--ink-3)]"
            data-testid="music-studio-voice-unavailable"
          >
            {speechUnavailable === "realtime_only" ? (
              t("music.voiceUnavailable.realtimeOnly")
            ) : speechUnavailable === "none_on_key" ? (
              <SettingsLinkHint i18nKey="music.voiceUnavailable.noneOnKey" vars={{ gateway: gatewayName }} />
            ) : (
              t("music.voiceUnavailable.noAudioModels")
            )}
          </p>
        </section>
      ) : null}

      <section className="pt-2" data-testid="music-studio-library">
        {loading ? (
          <p className="text-[length:var(--t-sm)] text-[var(--ink-3)]">{t("music.loadingLibrary")}</p>
        ) : items.length === 0 ? (
          busy ? null : (
            <StudioEmptyDesk mode="music" flush />
          )
        ) : (
          <ul className="space-y-3">
            {items.map((item, index) => (
              <li
                key={item.id}
                data-ui="card"
                data-padded=""
                className="enter-rise"
                style={{ "--i": index } as CSSProperties}
                data-testid="music-studio-track"
              >
                <div className="flex items-baseline justify-between gap-2">
                  <p className="min-w-0 truncate text-[length:var(--t-sm)] font-semibold text-[var(--ink)]">
                    {item.title?.trim() || t("music.untitled")}
                  </p>
                  {item.fileMissing ? null : (
                    <a
                      href={mediaSrc(item.url)}
                      download={`agentforge-track-${item.id}.mp3`}
                      className="shrink-0 text-[length:var(--t-xs)] font-semibold text-[var(--accent-ink)] underline underline-offset-2"
                      data-testid="music-studio-download"
                    >
                      {t("music.download")}
                    </a>
                  )}
                </div>
                {item.style || item.durationSeconds ? (
                  <p className="mt-0.5 truncate text-[length:var(--t-xs)] text-[var(--ink-3)]">
                    {[
                      item.style,
                      item.durationSeconds ? t("music.duration", { n: Math.round(item.durationSeconds) }) : "",
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                ) : null}
                <GalleryAudio src={mediaSrc(item.url)} missing={item.fileMissing === true} />
                {item.prompt ? (
                  <p className="mt-2 line-clamp-3 whitespace-pre-line text-[length:var(--t-xs)] text-[var(--ink-2)]">
                    {item.prompt}
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </section>
    </StudioFrame>
  );
}
