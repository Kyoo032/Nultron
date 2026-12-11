import type { GatewayFailure } from "../gateway-http-copy";
import { firstLiveId } from "./media-kind";
import { JOB_MODE_PREFERENCES, type JobMode } from "./mode-defaults";

/**
 * Notice code a job result carries when it answered on a model the person did not ask for.
 * The desk turns the code plus the two ids into its own sentence ("<from> is unavailable; used
 * <to>"), so no half of that sentence is written here and neither locale is hardcoded.
 */
export const MODEL_FALLBACK_NOTICE = "model_fallback";

export type JobModelFallbackNotice = {
  code: typeof MODEL_FALLBACK_NOTICE;
  /** The model the request asked for and could not reach. */
  from: string;
  /** The model that actually answered. */
  to: string;
};

export function modelFallbackNotice(from: string, to: string): JobModelFallbackNotice {
  return { code: MODEL_FALLBACK_NOTICE, from, to };
}

/**
 * Ranked stand-ins every job mode may borrow once its own preference list runs out. Kept separate
 * from `JOB_MODE_PREFERENCES` on purpose: that list decides which model a mode gets on a healthy
 * gateway (`resolveModeDefaults`), and reordering its head would move every desk's default. This
 * list only ever runs when the first choice could not be reached.
 *
 * The order is what the gateway actually answered. On 2026-09-17
 * `gpt-5.6-luna` and `claude-sonnet-5` returned briefs while `deepseek-v4-flash`, `gpt-5.6-terra` and
 * `glm-5.2` all came back 503. On 2026-09-30 the probe (packages/host/eval/models) had `gpt-6-luna`
 * ($0.10 / $0.50 per 1M, first token about 2 s), `claude-sonnet-5-5` (2 to 4 s) and
 * `deepseek-v4-1-flash` (1.3 to 1.9 s) answer HTTP 200 at every level it tried. On 2026-11-10 the
 * third place went from `gpt-5.6-luna` (superseded, `superseded.ts`) to `gpt-6-sol` ($2 / $10, probed
 * the same day as the others), and the DeepSeek id stays last, so every stand-in here was probed and the
 * first two come from two different vendors. A stand-in only has to answer; the mode's own list carries
 * the quality choice.
 * Nothing here is assumed live — every id is intersected with the workspace catalog before it is offered.
 */
export const JOB_FALLBACK_TAIL = ["gpt-6-luna", "claude-sonnet-5-5", "gpt-6-sol", "deepseek-v4.1-flash"];

/**
 * The gateway could not answer at all, so the same prompt on another model is worth one try.
 * Covers the three shapes the eval run produced — the 5xx sentence from `gatewayHttpFailure`, the
 * response-header abort in `ai-sdk-runtime.ts` (`HEADERS_TIMEOUT_MS`), and the first-token watchdog — in
 * both locales.
 */
const GATEWAY_UNAVAILABLE =
  /\b50[234]\b|unavailable|unreachable|no available channel|could not reach|could not be contacted|econnrefused|enotfound|etimedout|econnreset|socket hang up|fetch failed|failed to fetch|no response within|no first token from|no stream events from|tidak tersedia|tidak dapat dihubungi|tidak dapat menghubungi|tidak dapat dijangkau|tidak ada respons dalam|token pertama dari|peristiwa stream dari/i;

/**
 * Failures a second model would hit the same way (the key, the endpoint) or differently in a way
 * the person must see (a rejected prompt, a filtered answer). Swapping the model would hide a
 * wrong key behind a mystery model change, so these are checked first and always win.
 *
 * "returned no text" belongs here even though the runtime wraps it in the same "Could not reach X
 * after N tries" sentence as a real outage: the model answered, with nothing. That is a wire or a
 * tools mismatch for this model, and swapping models would hide it.
 */
const NOT_A_TRANSPORT_FAILURE =
  /\b(400|401|403|404|422|429)\b|unauthorized|forbidden|invalid api key|incorrect api key|model_not_found|does not exist|unknown model|not a valid model|context length|maximum context|too many tokens|invalid_request|content[ _]filter|content policy|rate.?limit|returned no text|tidak ada teks|tidak menerima api key|menolak permintaan|membatasi laju/i;

/** True only for a transport-class failure: the caller may retry this prompt on another model. */
export function isGatewayUnavailableFailure(message: string): boolean {
  const text = message.trim();
  if (!text) {
    return false;
  }
  if (NOT_A_TRANSPORT_FAILURE.test(text)) {
    return false;
  }
  return GATEWAY_UNAVAILABLE.test(text);
}

/**
 * A 5xx: the gateway could not answer at all. Every 5xx shares one headline in `gatewayHttpFailure`
 * ("unavailable right now"), which `isGatewayUnavailableFailure` has always read as a reason to move.
 */
export function isGatewayUnavailableStatus(status: number): boolean {
  return status >= 500 && status < 600;
}

/** Upstream words for a prompt or answer the model's filter stopped. */
const CONTENT_FILTERED =
  /content[ _-]?filter|content[ _-]?policy|moderation|safety[ _-]?(?:filter|policy|block)|flagged|kebijakan konten|filter konten/i;

/** A 403 that names the model: this key may not use this model, and may well use the next one. */
const MODEL_ACCESS_DENIED = (() => {
  const denied = "not allowed|not permitted|no access|access denied|tidak diizinkan|tidak (?:memiliki|punya) akses|akses ditolak";
  return new RegExp(`\\bmodel[\\s\\S]{0,80}?(?:${denied})|(?:${denied})[\\s\\S]{0,80}?\\bmodel`, "i");
})();

/**
 * The gateway's own answer says this model refused the task, so the same prompt on another model is
 * worth one try. Read from the raw status and body, never from our translated copy: `gatewayHttpFailure`
 * gives every 400 and 403 the same generic sentence, so the copy cannot tell a content filter from a
 * malformed request or a key that may use nothing.
 */
export function isModelBlockedGatewayFailure(failure: GatewayFailure): boolean {
  const { status, body } = failure;
  if (status === 400 || status === 403 || status === 422) {
    if (CONTENT_FILTERED.test(body)) {
      return true;
    }
  }
  return status === 403 && MODEL_ACCESS_DENIED.test(body);
}

/**
 * A model that refused or filtered the task itself, rather than the gateway being unable to answer.
 * The same prompt on another model may well be accepted, so a tier run or an unpinned job may move
 * to the next candidate. Auth, key, context-length and unknown-model failures are not this class:
 * another model would hit them the same way, and swapping would hide the real cause.
 *
 * This reads only a message. A gateway HTTP failure carries its raw answer, and callers that have it
 * use `isModelBlockedGatewayFailure` instead. A bare `403` is not enough on its own — the host
 * answers `403 gateway_blocked` — so the message must name a content policy, filter or refusal.
 */
const MODEL_BLOCKED =
  /content[ _]filter|content[ _]policy|moderation|safety[ _](?:filter|policy|block)|refus(?:ed|al)|blocked by (?:the )?(?:model|provider|policy)|not allowed to use|menolak permintaan|diblokir|tidak diizinkan|kebijakan konten/i;

/**
 * Includes the generic 400 and 403 headlines from `gatewayHttpFailure`, in both locales. They say
 * nothing about which model, so they must never move a run: on an Indonesian desk "menolak permintaan"
 * read every 400 as a model refusal and benched the model for the whole company.
 */
const BLOCKED_NOT_A_MODEL_BLOCK =
  /\b(401|404|422|429)\b|unauthorized|invalid api key|incorrect api key|model_not_found|unknown model|not a valid model|context length|maximum context|too many tokens|gateway_blocked|the gateway rejected this request|gateway menolak permintaan ini|refused this request for this key|menolak permintaan ini untuk key/i;

/** True when the model itself declined the task and another model is worth one try. */
export function isModelBlockedFailure(message: string): boolean {
  const text = message.trim();
  if (!text || BLOCKED_NOT_A_MODEL_BLOCK.test(text)) {
    return false;
  }
  return MODEL_BLOCKED.test(text);
}

/**
 * The models this mode may run on, best first, in the workspace's own spelling. A hint that the
 * workspace does not list is dropped, so the chain can never name a model the gateway has not
 * offered. An unknown mode still gets the shared tail — every job is worth one more try.
 */
export function jobFallbackChain(mode: JobMode | undefined, availableIds: string[]): string[] {
  const ranked = mode ? [...JOB_MODE_PREFERENCES[mode], ...JOB_FALLBACK_TAIL] : JOB_FALLBACK_TAIL;
  const seen = new Set<string>();
  const chain: string[] = [];
  for (const want of ranked) {
    const live = firstLiveId([want], availableIds);
    if (!live || seen.has(live.toLowerCase())) {
      continue;
    }
    seen.add(live.toLowerCase());
    chain.push(live);
  }
  return chain;
}

/**
 * The best model to try after `current` failed: the top of the chain that is neither `current` nor
 * marked down. `undefined` means there is nowhere left to go and the caller must surface the error.
 */
export function nextJobFallbackModel(options: {
  mode?: JobMode;
  current: string;
  availableIds: string[];
  isDown?: (model: string) => boolean;
}): string | undefined {
  const current = options.current.trim().toLowerCase();
  const isDown = options.isDown ?? (() => false);
  return jobFallbackChain(options.mode, options.availableIds).find(
    (id) => id.toLowerCase() !== current && !isDown(id),
  );
}
