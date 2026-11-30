import { MEDIA_MODEL_PREFERENCES, mediaKind } from "../models/media-kind";

/**
 * Images harness for a person who brings no method.
 *
 * Write a brief, choose a frame, make one still, and try once more only when the
 * call never reached the gateway. Keeping the file stays in the host.
 */

/**
 * The five skills of the Images mode, read by `harness/modes/images.ts`. Three are wired here
 * (`new`): the brief, the frame chosen from the sentence, and the one retry. Making the still (and
 * keeping it in the gallery) and the cost line plus Enhance stay as they were (`has`). The retry
 * runs inline in `runImageSkills`, not through `runChecked`, so the spec's `repairRounds` stays 0.
 * `generate-still` carries what "keep the gallery" used to name: the picture is kept with the
 * sentence they typed.
 */
export const IMAGES_HARNESS_SKILLS = [
  { id: "write-brief", name: "Write the brief", status: "new" },
  { id: "choose-frame", name: "Choose the frame", status: "new" },
  { id: "generate-still", name: "Make one still and keep it", status: "has" },
  { id: "retry-unsent", name: "Try once if the call never left", status: "new" },
  { id: "estimate-and-tighten", name: "Estimate the cost and tighten the prompt", status: "has" },
] as const;

export type ImagesHarnessSkillId = (typeof IMAGES_HARNESS_SKILLS)[number]["id"];

export type ImageAspect = "square" | "landscape" | "portrait";

export type ImageSkillAttempt = {
  prompt: string;
  aspect: ImageAspect;
  model: string;
};

export type ImageExecuteResult<T> = {
  url: string | null;
  error?: string;
  status?: number;
  code?: string;
  refusalClass?: string;
  extra?: T;
};

export class ImageModelRejectedError extends Error {
  constructor() {
    super("image_model_rejected");
    this.name = "ImageModelRejectedError";
  }
}

export class ImageSupplyPoolError extends Error {
  readonly code = "supply_pool_unavailable" as const;
  readonly status = 503 as const;
  readonly suggestModel?: string;

  constructor(message: string, suggestModel?: string) {
    super(message);
    this.name = "ImageSupplyPoolError";
    if (suggestModel) {
      this.suggestModel = suggestModel;
    }
  }
}

const PORTRAIT = /\b(poster|story|cover|portrait|vertical|sampul|potret|vertikal|9:16|9x16)\b/i;
const LANDSCAPE = /\b(banner|header|landscape|wide|cinematic|widescreen|horizontal|lanskap|sinematik|16:9|16x9)\b/i;

/** A connection that never reached the gateway. A timeout may already have billed. */
const RETRY_ONCE = /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|getaddrinfo|fetch failed|failed to fetch/i;
const NEVER_RETRY = /timed out|timeout|billed|gateway key|is not set|does not make images/i;
const SUPPLY_POOL_UNAVAILABLE =
  /supply pool unavailable|no available (?:configurable )?(?:resource )?channel|无可用渠道|get_channel_failed|no live gateway channel/i;

const DEFAULT_MAX_FALLBACKS = 2;

export function isImageSupplyPoolFailure(result: {
  error?: string;
  status?: number;
  code?: string;
  refusalClass?: string;
}): boolean {
  if (result.refusalClass === "no_channel" || result.code === "supply_pool_unavailable") {
    return true;
  }
  if (result.status === 503) {
    return true;
  }
  return Boolean(result.error && SUPPLY_POOL_UNAVAILABLE.test(result.error));
}

/** Rank healthy offered image models in `IMAGE_PREF` order, skipping any already tried. */
export function rankImageFallbackModels(availableIds: readonly string[], tried: ReadonlySet<string>): string[] {
  const seen = new Set<string>(tried);
  const byLower = new Map<string, string>();
  const remaining: string[] = [];
  for (const raw of availableIds) {
    const id = raw.trim();
    if (!id || mediaKind(id) !== "image") {
      continue;
    }
    const key = id.toLowerCase();
    if (seen.has(key) || byLower.has(key)) {
      continue;
    }
    byLower.set(key, id);
    remaining.push(id);
  }
  const ordered: string[] = [];
  for (const preferred of MEDIA_MODEL_PREFERENCES.image) {
    const match = byLower.get(preferred.toLowerCase());
    if (match) {
      ordered.push(match);
      seen.add(match.toLowerCase());
    }
  }
  for (const id of remaining) {
    if (!seen.has(id.toLowerCase())) {
      ordered.push(id);
      seen.add(id.toLowerCase());
    }
  }
  return ordered;
}

/** Their sentence is the subject. The scaffold is the method they did not bring. */
export function writeImageBrief(prompt: string): string {
  const subject = prompt.trim();
  return [
    "One still image.",
    `Subject: ${subject}`,
    "Single frame, not a collage and not a contact sheet.",
    "Do not add readable text, logos, or watermarks unless the subject asks for them.",
  ].join("\n");
}

/**
 * Use an explicit frame when they picked one.
 * Otherwise a poster is portrait, a banner is landscape, and a clash stays square.
 */
export function chooseImageFrame(prompt: string, aspect?: ImageAspect): ImageAspect {
  if (aspect) {
    return aspect;
  }
  const portrait = PORTRAIT.test(prompt);
  const landscape = LANDSCAPE.test(prompt);
  if (portrait && !landscape) {
    return "portrait";
  }
  if (landscape && !portrait) {
    return "landscape";
  }
  return "square";
}

/** An empty id is resolved by the caller. Anything else must be an image model. */
export function imageModelAccepted(model: string): boolean {
  const id = model.trim();
  if (!id) {
    return true;
  }
  return mediaKind(id) === "image";
}

export function imageMissMayRetry(message: string): boolean {
  const text = message.trim();
  if (!text || NEVER_RETRY.test(text)) {
    return false;
  }
  return RETRY_ONCE.test(text);
}

export type ImageSkillResult<T> = {
  url: string;
  aspect: ImageAspect;
  brief: string;
  attempts: number;
  model?: string;
  extra?: T;
};

/**
 * Run the skills that happen before the file is kept.
 * The execute callback is one image call. A retry uses the same attempt; a supply-pool 503
 * falls back across healthy offered `IMAGE_PREF` models when `!modelExplicit` (or surfaces a
 * structured `ImageSupplyPoolError` carrying `suggestModel` when `modelExplicit` or exhausted).
 */
export async function runImageSkills<T>(input: {
  prompt: string;
  aspect?: ImageAspect;
  model: string;
  modelExplicit?: boolean;
  fallbackModels?: readonly string[];
  maxFallbacks?: number;
  execute: (attempt: ImageSkillAttempt) => Promise<ImageExecuteResult<T>>;
}): Promise<ImageSkillResult<T>> {
  const model = input.model.trim();
  if (!imageModelAccepted(model)) {
    throw new ImageModelRejectedError();
  }
  const aspect = chooseImageFrame(input.prompt, input.aspect);
  const brief = writeImageBrief(input.prompt);
  const attempt: ImageSkillAttempt = { prompt: brief, aspect, model };
  let usedModel = model;
  let result = await input.execute(attempt);
  let attempts = 1;
  if (!result.url && imageMissMayRetry(result.error ?? "")) {
    result = await input.execute(attempt);
    attempts = 2;
  }
  if (!result.url && isImageSupplyPoolFailure(result)) {
    const tried = new Set<string>(model ? [model.toLowerCase()] : []);
    const candidates = rankImageFallbackModels(input.fallbackModels ?? [], tried);
    const maxFallbacks = Math.max(0, input.maxFallbacks ?? DEFAULT_MAX_FALLBACKS);
    if (!input.modelExplicit) {
      let fallbacks = 0;
      while (!result.url && isImageSupplyPoolFailure(result) && fallbacks < maxFallbacks && candidates.length > 0) {
        const nextModel = candidates.shift();
        if (!nextModel) {
          break;
        }
        tried.add(nextModel.toLowerCase());
        usedModel = nextModel;
        fallbacks += 1;
        attempts += 1;
        result = await input.execute({ prompt: brief, aspect, model: nextModel });
      }
    }
    if (!result.url && isImageSupplyPoolFailure(result)) {
      const suggestModel = candidates[0];
      throw new ImageSupplyPoolError(result.error?.trim() || "supply_pool_unavailable", suggestModel);
    }
  }
  if (!result.url) {
    throw new Error(result.error?.trim() || "image_generate_failed");
  }
  return {
    url: result.url,
    aspect,
    brief,
    attempts,
    ...(usedModel ? { model: usedModel } : {}),
    ...(result.extra !== undefined ? { extra: result.extra } : {}),
  };
}
