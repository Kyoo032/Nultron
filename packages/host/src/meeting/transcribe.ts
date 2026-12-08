/**
 * Meeting mode — recording to text, through the Toko Token gateway.
 *
 * Two wires, because the gateway does not serve one shape for every recogniser
 * (docs/internal/gateway-model-selection.md §2.1):
 *
 *  - `chat_audio`            `POST /v1/chat/completions` with an `input_audio` part. This is how
 *                            every id that works on this gateway is driven; the encoding of the
 *                            bytes differs per model family (`./transcribe-request.ts`).
 *  - `audio_transcriptions`  multipart `POST /v1/audio/transcriptions`, the Whisper shape that
 *                            `edit/asr.ts` already speaks. Kept for a gateway that serves it.
 *
 * Nothing here invents a model id: when the live catalog lists no recogniser the caller is told so
 * and falls back to a pasted transcript. What it does do is try more than one — a single dead
 * model must not end a run that the tenant has already paid to encode.
 */

import { ApiError, reportModelOutcome, resolveProviderKeys, type TenantContext } from "@agentforge/core";
import {
  isTranscriptionModelId,
  transcriptionCandidates,
  transcriptionShapeFor,
  transcriptionWireFor,
  type TranscriptionWire,
} from "@agentforge/core/meeting";
import type { MeetingTranscript, TranscriptSegment } from "@agentforge/core/meeting";
import { dropRefusedIds } from "../model-availability";
import { loadModelCache, modelCacheScopeOf, type ModelCacheScope } from "../model-cache";
import { warmHostedModelCache } from "../selectable-models";
import { loadSettings, type SettingsScope } from "../settings-store";
import { log } from "../log";
import { transcribeChunkWith } from "./transcribe-request";

export type MeetingAsrCapability = {
  available: boolean;
  model: string | null;
  wire: TranscriptionWire | null;
  /** Best first. The run walks this when a model refuses, so one bad id is not the end of the job. */
  candidates: string[];
  /** Why it is unavailable, for the UI to show instead of a silent empty transcript. */
  reason: "ok" | "no_model" | "no_key";
};

const NO_MODEL_MESSAGE = "This gateway key lists no speech-to-text model. Paste the transcript instead.";
const NO_KEY_MESSAGE = "Save a gateway key in Settings before transcribing.";

/** Every id the desk has seen from the gateway, across provider dialects. */
export function cachedModelIds(scope?: ModelCacheScope): string[] {
  // Hosted only: a tenant that upgraded with a key and no cached catalogue gets one background refill.
  warmHostedModelCache(scope);
  const cache = loadModelCache(scope);
  // Models a real call has just said do not work on this key are not candidates (`model-availability.ts`).
  return dropRefusedIds(
    [...(cache.openai ?? []), ...(cache.anthropic ?? []), ...(cache.google ?? []), ...(cache.volcengine ?? [])].map(
      (model) => model.id,
    ),
    scope,
  );
}

/**
 * `AGENTFORGE_MEETING_ASR_MODEL` pins one id by hand — the same escape hatch Edit has as
 * `AGENTFORGE_EDIT_ASR_MODEL`, for a gateway whose catalog is ahead of the id lists in this repo.
 * A pin means exactly that: one model, no fallback, so a deliberate choice is never silently
 * replaced by ours.
 */
function candidateModels(scope?: ModelCacheScope): string[] {
  const pinned = process.env.AGENTFORGE_MEETING_ASR_MODEL?.trim();
  return pinned ? [pinned] : transcriptionCandidates(cachedModelIds(scope));
}

/** Which recognisers this desk can use, best first. */
export function resolveMeetingAsr(tenant?: SettingsScope): MeetingAsrCapability {
  const key = resolveProviderKeys(loadSettings(tenant)).openai;
  const candidates = candidateModels(modelCacheScopeOf(tenant));
  const model = candidates[0] ?? null;
  if (!model) {
    return { available: false, model: null, wire: null, candidates: [], reason: "no_model" };
  }
  const wire = transcriptionWireFor(model);
  if (!key) {
    return { available: false, model, wire, candidates, reason: "no_key" };
  }
  return { available: true, model, wire, candidates, reason: "ok" };
}

export type TranscribeOptions = {
  /** "en" / "id", or empty to let the recogniser decide. */
  language?: string;
  /**
   * Whose gateway key pays for the recognition. Phase 3 lane D: a `TenantContext`, never a bare
   * desk id, because a hosted call that cannot name its tenant must not spend another tenant's key.
   */
  tenant?: SettingsScope;
  /** Offset of each chunk from the start of the recording, in seconds. */
  offsets?: number[];
  fetchImpl?: typeof fetch;
  onChunk?: (index: number, total: number) => void;
  signal?: AbortSignal;
  /** Delay before one same-model retry for an overload/availability failure. Defaults to 1.5 seconds. */
  retryDelayMs?: number;
};

type ChunkAttempt = { text: string; model: string };

const DEFAULT_ASR_RETRY_DELAY_MS = 1_500;
const TRANSIENT_ASR_MESSAGE = /overload|cpu|busy|temporarily unavailable|rate.?limit|timed? ?out|econnreset|socket hang up|fetch failed/i;

/** Gateway pressure, not a malformed request: worth one same-model retry before spending the fallback. */
export function isTransientAsrFailure(error: unknown): boolean {
  const status = error instanceof ApiError ? error.status : undefined;
  const message = error instanceof Error ? error.message : String(error);
  return (
    status === 429 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    /\((?:429|50[234])\)/.test(message) ||
    TRANSIENT_ASR_MESSAGE.test(message)
  );
}

function sleepBeforeRetry(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(new ApiError("aborted", "Transcription cancelled", 400));
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Tell the availability memory what one real transcription call came to. Never throws. */
function reportTranscriptionOutcome(
  scope: SettingsScope,
  model: string,
  outcome: { ok: true } | { ok: false; error: unknown },
): void {
  if (typeof scope !== "object" || scope === null) {
    return;
  }
  reportModelOutcome({ tenant: scope as TenantContext, model, kind: "transcription", ...outcome });
}

/** Every model that was asked and what it said, in one sentence the owner can act on. */
function chainFailure(failures: Array<{ model: string; error: unknown }>): ApiError {
  const last = failures[failures.length - 1]?.error;
  if (failures.length === 1 && last instanceof ApiError) {
    return last;
  }
  const detail = failures
    .map(({ model, error }) => `${model}: ${error instanceof Error ? error.message : String(error)}`)
    .join(" | ");
  return new ApiError(
    "transcription_failed",
    `No speech-to-text model on this gateway could read the recording. ${detail}`,
    last instanceof ApiError ? last.status : 502,
  );
}

/**
 * One chunk, walking the chain from whichever model last worked. A model that refuses, times out
 * or answers with nothing is dropped for the rest of this chunk and the next one is asked; the
 * first that answers becomes the preferred model for every chunk after it, so a healthy run still
 * makes exactly one call per chunk.
 */
async function transcribeOneChunk(
  file: string,
  models: string[],
  context: { base: string; key: string; options: TranscribeOptions },
): Promise<ChunkAttempt> {
  const failures: Array<{ model: string; error: unknown }> = [];
  for (const model of models) {
    let retried = false;
    for (;;) {
      try {
        const text = await transcribeChunkWith({
          file,
          model,
          base: context.base,
          key: context.key,
          ...(context.options.language ? { language: context.options.language } : {}),
          ...(context.options.signal ? { signal: context.options.signal } : {}),
          fetchImpl: context.options.fetchImpl ?? fetch,
        });
        if (text) {
          reportTranscriptionOutcome(context.options.tenant, model, { ok: true });
          return { text, model };
        }
        // A 200 with no words is a refusal the gateway did not label as one. `gpt-audio` answers
        // exactly like that, which is why it is not on the preference list at all.
        failures.push({ model, error: new Error("answered with no text") });
        log.warn("meeting_chunk_empty", { model });
        break;
      } catch (error) {
        if (context.options.signal?.aborted) {
          throw error;
        }
        if (!retried && isTransientAsrFailure(error)) {
          retried = true;
          log.warn("meeting_chunk_model_retry", {
            model,
            code: error instanceof ApiError ? error.code : "internal_error",
          });
          await sleepBeforeRetry(context.options.retryDelayMs ?? DEFAULT_ASR_RETRY_DELAY_MS, context.options.signal);
          continue;
        }
        failures.push({ model, error });
        reportTranscriptionOutcome(context.options.tenant, model, { ok: false, error });
        log.warn("meeting_chunk_model_failed", {
          model,
          code: error instanceof ApiError ? error.code : "internal_error",
        });
        break;
      }
    }
  }
  throw chainFailure(failures);
}

/** The chain reordered so the model that just worked is asked first next time. */
function preferWorkingModel(models: string[], working: string): string[] {
  return [working, ...models.filter((model) => model !== working)];
}

/**
 * Transcribe every chunk in order. An empty answer is a failure, not a gap: unlike
 * `edit/asr.ts`, which skips a failed chunk and returns whatever is left, a meeting that lost a
 * ten-minute stretch would produce minutes that are quietly wrong about what was decided.
 */
export async function transcribeChunks(files: string[], options: TranscribeOptions = {}): Promise<MeetingTranscript> {
  const capability = resolveMeetingAsr(options.tenant);
  if (!capability.available || capability.candidates.length === 0) {
    throw new ApiError("asr_unavailable", capability.reason === "no_key" ? NO_KEY_MESSAGE : NO_MODEL_MESSAGE, 503);
  }
  const keys = resolveProviderKeys(loadSettings(options.tenant));
  const base = keys.openaiBaseUrl;
  const key = keys.openai;
  if (!base || !key) {
    throw new ApiError("asr_unavailable", NO_KEY_MESSAGE, 503);
  }
  let models = capability.candidates;
  const segments: TranscriptSegment[] = [];
  const used = new Set<string>();
  for (const [index, file] of files.entries()) {
    options.onChunk?.(index + 1, files.length);
    const attempt = await transcribeOneChunk(file, models, { base, key, options });
    models = preferWorkingModel(models, attempt.model);
    used.add(attempt.model);
    const startSeconds = options.offsets?.[index];
    segments.push({ ...(startSeconds === undefined ? {} : { startSeconds }), speaker: "", text: attempt.text });
  }
  return {
    text: segments
      .map((segment) => segment.text)
      .join("\n\n")
      .trim(),
    segments,
    language: options.language ?? "",
    source: "gateway",
    model: [...used].join(", "),
  };
}

export { isTranscriptionModelId, transcriptionShapeFor };
