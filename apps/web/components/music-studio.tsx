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
import { ModeHeader } from "@/components/mode-header";
import { MascotSlot } from "@/components/mascot-slot";
import { ModelSelect } from "@/components/model-select";
import { StudioEmptyDesk } from "@/components/studio-empty-desk";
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
    <main
      data-mode="music"
      className="flex min-h-full w-full flex-col px-6 py-4 text-[var(--text)]"
      data-testid="music-studio"
    >
      <ModeHeader icon="music" title={t("music.title")} outcome={t("music.expectedInputs")} />

      {shownCostConfirm ? (
        <div
          className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--line)] bg-[var(--surface)] px-4 py-3 text-sm text-[var(--text)]"
          role="alert"
          data-testid="music-studio-cost-confirm"
        >
          <div className="min-w-0 flex-1">
            <p className="font-medium text-[var(--text)]">{t("music.costConfirm.title")}</p>
            <p className="mt-0.5 text-xs text-[var(--text-2)]">{shownCostConfirm.message}</p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <button
              type="button"
              className="btn btn-primary h-8 rounded-pill px-3 text-xs"
              disabled={busy}
              onClick={() => void submitMusic({ confirmCost: true })}
              data-testid="music-studio-cost-confirm-submit"
            >
              {t("music.costConfirm.confirm")}
            </button>
            <button
              type="button"
              className="btn btn-secondary h-8 rounded-pill px-3 text-xs"
              disabled={busy}
              onClick={() => setCostConfirm(null)}
              data-testid="music-studio-cost-confirm-cancel"
            >
              {t("music.costConfirm.cancel")}
            </button>
          </div>
        </div>
      ) : null}

      {error && !isGatewayBlockedText(error) ? (
        <div
          className="mt-4 rounded-xl border border-[var(--line)] px-4 py-3 text-sm text-[var(--danger)]"
          role="alert"
          data-testid="music-studio-error"
        >
          {error}
        </div>
      ) : null}

      <form
        className="mt-6 space-y-3 rounded-xl border border-[var(--line)] bg-transparent p-3"
        onSubmit={onSubmit}
        data-testid="music-studio-prompt-bar"
      >
        <div className="flex flex-wrap gap-2">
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
        </div>

        {noModels ? (
          <div className="rounded-lg border border-[var(--line)] px-3 py-2" data-testid="music-studio-no-models">
            <p className="text-sm font-medium text-[var(--text)]">{t("music.noModels.title")}</p>
            <p className="mt-1 text-xs text-[var(--text-2)]">
              <SettingsLinkHint i18nKey="music.noModels.body" vars={{ gateway: gatewayName }} />
            </p>
          </div>
        ) : null}

        <p className="text-xs text-[var(--text-3)]" data-testid="music-studio-mode-hint">
          {t(MODES.find((item) => item.id === mode)?.hintKey ?? "music.describeHint")}
        </p>

        {!model || estimate.unknown ? null : (
          <div className="space-y-0.5">
            <p className="text-xs text-[var(--text-2)]" data-testid="music-studio-estimate">
              {estimate.line}
            </p>
            {estimate.compare ? (
              <p className="text-xs text-[var(--text-3)]" data-testid="music-studio-estimate-compare">
                {estimate.compare}
              </p>
            ) : null}
          </div>
        )}
        <p className="text-xs text-[var(--text-3)]" data-testid="music-studio-takes-note">
          {t("music.takesNote")}
        </p>

        {mode === "custom" ? (
          <textarea
            className="text-field min-h-[9rem] w-full resize-y outline-none placeholder:text-[var(--text-3)]"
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
          <details className="rounded-lg border border-[var(--line)] px-3 py-2" data-testid="music-studio-advanced">
            <summary className="cursor-pointer select-none text-xs font-medium text-[var(--text-2)]">
              {t("music.advanced")}
            </summary>
            <div className="mt-2 space-y-2">
              {caps.style || caps.title ? (
                <div className="flex flex-wrap gap-2">
                  {caps.style ? (
                    <input
                      type="text"
                      className="text-field min-w-[10rem] flex-1 outline-none placeholder:text-[var(--text-3)]"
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
                      className="text-field min-w-[10rem] flex-1 outline-none placeholder:text-[var(--text-3)]"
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
                <label className="flex items-center gap-2 text-xs text-[var(--text-2)]">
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
                  <span className="text-[var(--text-3)]">{t("music.instrumentalHint")}</span>
                </label>
              ) : null}
            </div>
          </details>
        ) : null}

        <div className={PROMPT_ROW}>
          {caps.lyrics ? (
            <button
              type="button"
              className={`${PROMPT_SUBMIT} shrink-0 wash inline-flex h-8 items-center justify-center rounded-pill border border-[var(--line)] px-3 py-2 text-sm text-[var(--text-2)] disabled:opacity-45`}
              onClick={() => void draftLyrics()}
              disabled={busy || !keyReady || noModels || !prompt.trim()}
              data-testid="music-studio-draft-lyrics"
            >
              {drafting ? <WorkingStatus label={t("music.writingLyrics")} /> : t("music.writeLyrics")}
            </button>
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
          <button
            type="submit"
            className={`${PROMPT_SUBMIT} ${
              keyReady
                ? "btn btn-primary h-8 shrink-0 rounded-pill px-4"
                : "inline-flex h-8 shrink-0 items-center justify-center rounded-pill bg-[var(--line)] px-4 text-sm text-[var(--text-3)]"
            }`}
            disabled={busy || !keyReady || noModels || !brief.trim()}
            title={keyReady ? undefined : t("music.needsKey", { gateway: gatewayName, settings: t("rail.settings") })}
            data-testid="music-studio-submit"
          >
            {generating ? <WorkingStatus label={t("music.generating")} /> : t("music.generate")}
          </button>
          {keyMissing || (!ready && !loading) ? (
            <p className="basis-full text-xs text-[var(--text-3)]" data-testid="music-studio-needs-key">
              <SettingsLinkHint i18nKey="music.needsKey" vars={{ gateway: gatewayName }} />
            </p>
          ) : null}
        </div>
        {generating ? (
          <p className="text-xs text-[var(--text-3)]" data-testid="music-studio-generating-hint">
            {t("music.generatingHint")}
          </p>
        ) : null}
      </form>

      {/* The voice-over half of the mode. It renders as a reason, not a dead button, because on this
          gateway there is no text-to-speech id a job route can reach. */}
      {speechUnavailable ? (
        <section className="mt-6" data-testid="music-studio-voice">
          <h2 className="text-sm font-medium tracking-[var(--track)] text-[var(--text)]">{t("music.voiceHeading")}</h2>
          <p
            className="mt-1 max-w-[var(--content-narrow)] text-xs text-[var(--text-3)]"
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

      <section className="mt-8" data-testid="music-studio-library">
        {loading ? (
          <p className="text-sm text-[var(--text-3)]">{t("music.loadingLibrary")}</p>
        ) : items.length === 0 ? (
          busy ? null : (
            <StudioEmptyDesk mode="music" flush />
          )
        ) : (
          <ul className="space-y-3">
            {items.map((item, index) => (
              <li
                key={item.id}
                className="card-live enter-rise px-3 py-3"
                style={{ "--i": index } as CSSProperties}
                data-testid="music-studio-track"
              >
                <div className="flex items-baseline justify-between gap-2">
                  <p className="min-w-0 truncate text-sm font-medium text-[var(--text)]">
                    {item.title?.trim() || t("music.untitled")}
                  </p>
                  {item.fileMissing ? null : (
                    <a
                      href={mediaSrc(item.url)}
                      download={`agentforge-track-${item.id}.mp3`}
                      className="shrink-0 text-xs underline text-[var(--text-2)]"
                      data-testid="music-studio-download"
                    >
                      {t("music.download")}
                    </a>
                  )}
                </div>
                {item.style || item.durationSeconds ? (
                  <p className="mt-0.5 truncate text-xs text-[var(--text-3)]">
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
                  <p className="mt-2 line-clamp-3 whitespace-pre-line text-xs text-[var(--text-2)]">{item.prompt}</p>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}
