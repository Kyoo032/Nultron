import {
  resolveStudioGenerateDefault,
  resolvedGatewayBaseUrl,
  snapVideoSeconds,
  type MediaAspect,
  type TenantContext,
} from "@agentforge/core";
import type { HostRequest, HostResult } from "../types";
import { jsonError, jsonOk } from "../errors";
import { requireGatewayAllowedFor } from "../gateway-gate";
import { agentService, getTenant } from "../tenant";
import { loadSettings } from "../settings-store";
import {
  defaultStudioImageModel,
  defaultStudioMusicModel,
  defaultStudioVideoModel,
  generateStudioImage,
  generateStudioMusic,
  generateStudioVideo,
  listStudioGallery,
  listStudioImageModels,
  listStudioMusicModels,
  listStudioVideoModels,
  parseImageGenerateBody,
  parseLyricsWriteBody,
  parseMusicGenerateBody,
  parseVideoGenerateBody,
  studioRouteReady,
  studioMusicPicker,
  studioSpeechUnavailable,
  writeStudioLyrics,
} from "../studio-generate";
import { attachMediaPrices } from "../media-price";
import { attachMediaSpecs } from "../media-spec";
import { loadPricingCatalog } from "../account-usage";
import { generateDocumentDraft, regenerateDocumentSection } from "../document-generate";
import { parseDocumentDraftBody } from "../document-outline";
import { buildDocumentDocx } from "../document-docx";
import { generatePresentationOutline, regeneratePresentationSlide } from "../presentation-generate";
import { parsePresentationOutlineBody } from "../presentation-outline";
import { buildPresentationPptx } from "../presentation-pptx";
import { presentationLocale } from "../presentation-locale";
import { generateResearchNotes } from "../research-generate";
import { streamJob } from "../job-stream";
import { assertRequestWithin } from "../request-limits";
import { withRunSlot } from "../run-limits";
import { analyzeDataset } from "../data-generate";
import {
  admitGenerativeSpend,
  checkGenerativeRateLimit,
  enforceGenerativeRouteGuard,
  estimateStudioJobCostUsd,
  findCheaperMediaAlternative,
  requireHighCostConfirmation,
  spendGuardErrorResult,
  spendGuardResponse,
  withGenerativeGuardScope,
} from "../spend-guard";

/** SEC-06: prevent shared proxies and browser disk caches from storing private document exports. */
const NO_STORE_EXPORT_HEADERS: Readonly<Record<string, string>> = {
  "Cache-Control": "no-store, no-cache, must-revalidate, private",
  Pragma: "no-cache",
};

function parseImageQuality(raw: string | undefined): "low" | "medium" | "high" | undefined {
  const normalized = raw?.trim().toLowerCase();
  return normalized === "low" || normalized === "medium" || normalized === "high" ? normalized : undefined;
}

function parseVideoResolution(raw: string | undefined): "480p" | "720p" | "1080p" | "4k" | undefined {
  const normalized = raw?.trim().toLowerCase();
  return normalized === "480p" || normalized === "720p" || normalized === "1080p" || normalized === "4k"
    ? normalized
    : undefined;
}

async function resolveDefaultImageModelForCost(tenant: TenantContext): Promise<{
  model: string;
  offered: ReturnType<typeof listStudioImageModels>;
}> {
  const offered = listStudioImageModels(undefined, tenant);
  const settings = loadSettings(tenant);
  const sources = await agentService.listGenerateDefaultSources(tenant);
  const preferred = defaultStudioImageModel(offered, tenant);
  const pinned = resolveStudioGenerateDefault({
    kind: "image",
    sources,
    settingsModel: settings.imageGenModel,
    catalogPreferred: preferred,
  });
  const model =
    offered.length === 0
      ? preferred
      : (offered.find((item) => item.id.toLowerCase() === pinned.trim().toLowerCase())?.id ?? preferred);
  return { model, offered };
}

async function resolveDefaultVideoModelForCost(tenant: TenantContext): Promise<{
  model: string;
  offered: ReturnType<typeof listStudioVideoModels>;
}> {
  const offered = listStudioVideoModels(undefined, tenant);
  const settings = loadSettings(tenant);
  const sources = await agentService.listGenerateDefaultSources(tenant);
  const preferred = defaultStudioVideoModel(offered, tenant);
  const pinned = resolveStudioGenerateDefault({
    kind: "video",
    sources,
    settingsModel: settings.videoGenModel,
    catalogPreferred: preferred,
  });
  const model = offered.find((item) => item.id.toLowerCase() === pinned.trim().toLowerCase())?.id ?? preferred;
  return { model, offered };
}

async function resolveDefaultMusicModelForCost(tenant: TenantContext): Promise<{
  model: string;
  offered: ReturnType<typeof listStudioMusicModels>;
}> {
  const catalog = listStudioMusicModels(undefined, tenant);
  const settings = loadSettings(tenant);
  const sources = await agentService.listGenerateDefaultSources(tenant);
  const pinned = resolveStudioGenerateDefault({
    kind: "music",
    sources,
    settingsModel: settings.musicGenModel,
    catalogPreferred: defaultStudioMusicModel(catalog, tenant),
  });
  const picker = studioMusicPicker(catalog, pinned, tenant);
  return { model: picker.defaultModel || defaultStudioMusicModel(catalog, tenant), offered: picker.models };
}

function guardErrorOrJson(error: unknown): HostResult {
  return spendGuardErrorResult(error) ?? jsonError(error);
}

export async function handleGetImages(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    const items = await listStudioGallery(tenant, "image");
    const settings = loadSettings(tenant);
    const baseURL = resolvedGatewayBaseUrl();
    // PRD-3: refresh the gateway pricing catalog on cold cache (coalesced, fail-soft) so studio
    // prices populate immediately instead of returning null until Settings is visited.
    const pricingCatalog = await loadPricingCatalog(baseURL);
    const models = attachMediaSpecs(
      attachMediaPrices(listStudioImageModels(undefined, tenant), "image", pricingCatalog, baseURL),
      "image",
      tenant,
    );
    const sources = await agentService.listGenerateDefaultSources(tenant);
    const preferred = defaultStudioImageModel(models, tenant);
    const pinned = resolveStudioGenerateDefault({
      kind: "image",
      sources,
      settingsModel: settings.imageGenModel,
      catalogPreferred: preferred,
    });
    // A Settings or agent pin the refresh did not list is not offered: sending it would fail on a model
    // the picker no longer shows. An empty list keeps the catalogue preference, as before.
    const defaultModel =
      models.length === 0
        ? preferred
        : (models.find((model) => model.id.toLowerCase() === pinned.trim().toLowerCase())?.id ?? preferred);
    return jsonOk({ items, models, defaultModel, ready: studioRouteReady("image_gen", tenant) });
  } catch (error) {
    return jsonError(error);
  }
}

export async function handlePostImages(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    // Every path below reaches the gateway, so a closed gate is a 403 here and not a failed call.
    requireGatewayAllowedFor(tenant);
    return await withRunSlot(tenant, async () => {
      let releaseSpend: (() => void) | undefined;
      try {
        const rate = checkGenerativeRateLimit(tenant, "media");
        if (!rate.allowed) {
          return spendGuardResponse(rate.error);
        }
        const parsed = parseImageGenerateBody(request.body ?? {});
        const { model: defaultModel, offered } = await resolveDefaultImageModelForCost(tenant);
        const model = parsed.model ?? defaultModel;
        const baseURL = resolvedGatewayBaseUrl();
        const pricingCatalog = await loadPricingCatalog(baseURL);
        const estimateInput = {
          kind: "image" as const,
          model,
          count: parsed.count ?? 1,
          aspect: parsed.aspect as MediaAspect | undefined,
          quality: parseImageQuality(parsed.quality),
          catalog: pricingCatalog,
          baseURL,
        };
        const estimatedUsd = estimateStudioJobCostUsd(estimateInput);
        const cheaperAlternative =
          estimatedUsd !== null ? findCheaperMediaAlternative(estimateInput, estimatedUsd, offered) : null;
        const confirm = requireHighCostConfirmation({
          tenant,
          model,
          estimatedUsd,
          body: request.body,
          cheaperAlternative,
          headers: rate.headers,
        });
        if (!confirm.confirmed) {
          return spendGuardResponse(confirm.error);
        }
        const spend = admitGenerativeSpend(tenant, { estimatedUsd });
        if (!spend.allowed) {
          return {
            type: "json",
            status: spend.error.status,
            body: spend.error.payload,
            headers: { ...rate.headers, ...spend.headers },
          };
        }
        releaseSpend = spend.release;
        const result = await withGenerativeGuardScope(tenant, "media", () => generateStudioImage(tenant, parsed), {
          reservedMicros: spend.reservedMicros,
        });
        return jsonOk(result, 201, undefined, rate.headers);
      } finally {
        releaseSpend?.();
      }
    });
  } catch (error) {
    return guardErrorOrJson(error);
  }
}

export async function handleGetVideos(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    const items = await listStudioGallery(tenant, "video");
    const settings = loadSettings(tenant);
    const baseURL = resolvedGatewayBaseUrl();
    // PRD-3: warm the pricing catalog on cold cache so pricing metadata stays fresh.
    const pricingCatalog = await loadPricingCatalog(baseURL);
    // Video list prices are per second, so the gateway's flat per-call rate is never substituted here.
    const models = attachMediaSpecs(
      attachMediaPrices(listStudioVideoModels(undefined, tenant), "second", pricingCatalog, baseURL),
      "video",
      tenant,
    );
    const sources = await agentService.listGenerateDefaultSources(tenant);
    const preferred = defaultStudioVideoModel(models, tenant);
    const pinned = resolveStudioGenerateDefault({
      kind: "video",
      sources,
      settingsModel: settings.videoGenModel,
      catalogPreferred: preferred,
    });
    // A Settings or agent pin the refresh did not list is not offered and not priced.
    const defaultModel =
      models.find((model) => model.id.toLowerCase() === pinned.trim().toLowerCase())?.id ?? preferred;
    return jsonOk({ items, models, defaultModel, ready: studioRouteReady("video_gen", tenant) });
  } catch (error) {
    return jsonError(error);
  }
}

export async function handlePostVideos(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    // Every path below reaches the gateway, so a closed gate is a 403 here and not a failed call.
    requireGatewayAllowedFor(tenant);
    return await withRunSlot(tenant, async () => {
      let releaseSpend: (() => void) | undefined;
      try {
        const rate = checkGenerativeRateLimit(tenant, "media");
        if (!rate.allowed) {
          return spendGuardResponse(rate.error);
        }
        const parsed = parseVideoGenerateBody(request.body ?? {});
        const { model: defaultModel, offered } = await resolveDefaultVideoModelForCost(tenant);
        const model = parsed.model ?? defaultModel;
        const seconds = parsed.seconds ?? (model ? snapVideoSeconds(model, 5) : 5);
        const estimateInput = {
          kind: "video" as const,
          model,
          seconds,
          resolution: parseVideoResolution(parsed.resolution),
        };
        const estimatedUsd = estimateStudioJobCostUsd(estimateInput);
        const cheaperAlternative =
          estimatedUsd !== null ? findCheaperMediaAlternative(estimateInput, estimatedUsd, offered) : null;
        const confirm = requireHighCostConfirmation({
          tenant,
          model,
          estimatedUsd,
          body: request.body,
          cheaperAlternative,
          headers: rate.headers,
        });
        if (!confirm.confirmed) {
          return spendGuardResponse(confirm.error);
        }
        const spend = admitGenerativeSpend(tenant, { estimatedUsd });
        if (!spend.allowed) {
          return {
            type: "json",
            status: spend.error.status,
            body: spend.error.payload,
            headers: { ...rate.headers, ...spend.headers },
          };
        }
        releaseSpend = spend.release;
        const result = await withGenerativeGuardScope(tenant, "media", () => generateStudioVideo(tenant, parsed), {
          reservedMicros: spend.reservedMicros,
        });
        return jsonOk(result, 201, undefined, rate.headers);
      } finally {
        releaseSpend?.();
      }
    });
  } catch (error) {
    return guardErrorOrJson(error);
  }
}

export async function handleGetMusic(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    const items = await listStudioGallery(tenant, "audio");
    const settings = loadSettings(tenant);
    // `listStudioMusicModels` already merges the relay-only ids the gateway never lists (see
    // `withRelayMusicModels`), so the picker is not empty on a desk whose /v1/models has no music.
    const catalog = listStudioMusicModels(undefined, tenant);
    const sources = await agentService.listGenerateDefaultSources(tenant);
    const pinned = resolveStudioGenerateDefault({
      kind: "music",
      sources,
      settingsModel: settings.musicGenModel,
      catalogPreferred: defaultStudioMusicModel(catalog, tenant),
    });
    const baseURL = resolvedGatewayBaseUrl();
    const pricingCatalog = await loadPricingCatalog(baseURL);
    const picker = studioMusicPicker(catalog, pinned, tenant);
    const models = attachMediaPrices(picker.models, "track", pricingCatalog, baseURL);
    return jsonOk({
      items,
      models,
      defaultModel: picker.defaultModel,
      ready: studioRouteReady("music_gen", tenant),
      // Why the voice-over control is off, or null when a reachable TTS model exists.
      speechUnavailable: studioSpeechUnavailable(undefined, tenant),
    });
  } catch (error) {
    return jsonError(error);
  }
}

export async function handlePostMusic(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    // Every path below reaches the gateway, so a closed gate is a 403 here and not a failed call.
    requireGatewayAllowedFor(tenant);
    return await withRunSlot(tenant, async () => {
      let releaseSpend: (() => void) | undefined;
      try {
        const rate = checkGenerativeRateLimit(tenant, "media");
        if (!rate.allowed) {
          return spendGuardResponse(rate.error);
        }
        const parsed = parseMusicGenerateBody(request.body ?? {});
        const { model: defaultModel, offered } = await resolveDefaultMusicModelForCost(tenant);
        const model = parsed.model ?? defaultModel;
        const baseURL = resolvedGatewayBaseUrl();
        const pricingCatalog = await loadPricingCatalog(baseURL);
        const estimateInput = {
          kind: "music" as const,
          model,
          count: 1,
          catalog: pricingCatalog,
          baseURL,
        };
        const estimatedUsd = estimateStudioJobCostUsd(estimateInput);
        const cheaperAlternative =
          estimatedUsd !== null ? findCheaperMediaAlternative(estimateInput, estimatedUsd, offered) : null;
        const confirm = requireHighCostConfirmation({
          tenant,
          model,
          estimatedUsd,
          body: request.body,
          cheaperAlternative,
          headers: rate.headers,
        });
        if (!confirm.confirmed) {
          return spendGuardResponse(confirm.error);
        }
        const spend = admitGenerativeSpend(tenant, { estimatedUsd });
        if (!spend.allowed) {
          return {
            type: "json",
            status: spend.error.status,
            body: spend.error.payload,
            headers: { ...rate.headers, ...spend.headers },
          };
        }
        releaseSpend = spend.release;
        const result = await withGenerativeGuardScope(tenant, "media", () => generateStudioMusic(tenant, parsed), {
          reservedMicros: spend.reservedMicros,
        });
        return jsonOk(result, 201, undefined, rate.headers);
      } finally {
        releaseSpend?.();
      }
    });
  } catch (error) {
    return guardErrorOrJson(error);
  }
}

export async function handlePostMusicLyrics(request: HostRequest): Promise<HostResult> {
  let releaseSpend: (() => void) | undefined;
  try {
    const tenant = await getTenant(request);
    requireGatewayAllowedFor(tenant);
    const guard = enforceGenerativeRouteGuard(request, tenant, { bucket: "text" });
    if (!guard.ok) {
      return guard.response;
    }
    releaseSpend = guard.release;
    const result = await withRunSlot(tenant, () =>
      withGenerativeGuardScope(
        tenant,
        "text",
        () => writeStudioLyrics(tenant, parseLyricsWriteBody(request.body ?? {})),
        { reservedMicros: guard.reservedMicros },
      ),
    );
    return jsonOk(result, 200, undefined, guard.headers);
  } catch (error) {
    return guardErrorOrJson(error);
  } finally {
    releaseSpend?.();
  }
}

export async function handlePostDocuments(request: HostRequest): Promise<HostResult> {
  let releaseSpend: (() => void) | undefined;
  try {
    const tenant = await getTenant(request);
    // Every path below reaches the gateway, so a closed gate is a 403 here and not a failed call.
    requireGatewayAllowedFor(tenant);
    const guard = enforceGenerativeRouteGuard(request, tenant, { bucket: "text" });
    if (!guard.ok) {
      return guard.response;
    }
    releaseSpend = guard.release;
    const result = await withRunSlot(tenant, () =>
      withGenerativeGuardScope(
        tenant,
        "text",
        () => generateDocumentDraft(tenant, request.body ?? null, request.abortSignal),
        { reservedMicros: guard.reservedMicros },
      ),
    );
    return jsonOk(result, 200, undefined, guard.headers);
  } catch (error) {
    return guardErrorOrJson(error);
  } finally {
    releaseSpend?.();
  }
}

export async function handlePostDocumentsRegen(request: HostRequest): Promise<HostResult> {
  let releaseSpend: (() => void) | undefined;
  try {
    const tenant = await getTenant(request);
    // Every path below reaches the gateway, so a closed gate is a 403 here and not a failed call.
    requireGatewayAllowedFor(tenant);
    const guard = enforceGenerativeRouteGuard(request, tenant, { bucket: "text" });
    if (!guard.ok) {
      return guard.response;
    }
    releaseSpend = guard.release;
    const result = await withRunSlot(tenant, () =>
      withGenerativeGuardScope(
        tenant,
        "text",
        () => regenerateDocumentSection(tenant, request.body ?? null, request.abortSignal),
        { reservedMicros: guard.reservedMicros },
      ),
    );
    return jsonOk(result, 200, undefined, guard.headers);
  } catch (error) {
    return guardErrorOrJson(error);
  } finally {
    releaseSpend?.();
  }
}

export async function handlePostDocumentsDocx(request: HostRequest): Promise<HostResult> {
  try {
    assertRequestWithin(request.body, "Document draft");
    const draft = parseDocumentDraftBody(request.body ?? null);
    const { buffer, filename } = await buildDocumentDocx(draft);
    return {
      type: "bytes",
      status: 200,
      bytes: new Uint8Array(buffer),
      contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      filename,
      headers: { ...NO_STORE_EXPORT_HEADERS },
    };
  } catch (error) {
    return jsonError(error);
  }
}

export async function handlePostPresentations(request: HostRequest): Promise<HostResult> {
  let releaseSpend: (() => void) | undefined;
  try {
    const tenant = await getTenant(request);
    // Every path below reaches the gateway, so a closed gate is a 403 here and not a failed call.
    requireGatewayAllowedFor(tenant);
    const guard = enforceGenerativeRouteGuard(request, tenant, { bucket: "text" });
    if (!guard.ok) {
      return guard.response;
    }
    releaseSpend = guard.release;
    const result = await withRunSlot(tenant, () =>
      withGenerativeGuardScope(
        tenant,
        "text",
        () => generatePresentationOutline(tenant, request.body ?? null, undefined, request.abortSignal),
        { reservedMicros: guard.reservedMicros },
      ),
    );
    return jsonOk(result, 200, undefined, guard.headers);
  } catch (error) {
    return guardErrorOrJson(error);
  } finally {
    releaseSpend?.();
  }
}

/** Same outline as POST /api/v1/presentations, with job.phase progress. */
export async function handlePostPresentationsStream(request: HostRequest): Promise<HostResult> {
  let releaseSpend: (() => void) | undefined;
  try {
    const tenant = await getTenant(request);
    requireGatewayAllowedFor(tenant);
    const guard = enforceGenerativeRouteGuard(request, tenant, { bucket: "text" });
    if (!guard.ok) {
      return guard.response;
    }
    const spendRelease = guard.release;
    releaseSpend = spendRelease;
    const stream = streamJob(
      async (emit, abortSignal) => {
        try {
          return await withGenerativeGuardScope(
            tenant,
            "text",
            () => generatePresentationOutline(tenant, request.body ?? null, emit, abortSignal),
            { reservedMicros: guard.reservedMicros },
          );
        } finally {
          spendRelease();
        }
      },
      { abortSignal: request.abortSignal, tenant },
    );
    releaseSpend = undefined;
    return stream;
  } catch (error) {
    return guardErrorOrJson(error);
  } finally {
    releaseSpend?.();
  }
}

export async function handlePostPresentationsRegen(request: HostRequest): Promise<HostResult> {
  let releaseSpend: (() => void) | undefined;
  try {
    const tenant = await getTenant(request);
    // Every path below reaches the gateway, so a closed gate is a 403 here and not a failed call.
    requireGatewayAllowedFor(tenant);
    const guard = enforceGenerativeRouteGuard(request, tenant, { bucket: "text" });
    if (!guard.ok) {
      return guard.response;
    }
    releaseSpend = guard.release;
    const result = await withRunSlot(tenant, () =>
      withGenerativeGuardScope(
        tenant,
        "text",
        () => regeneratePresentationSlide(tenant, request.body ?? null, request.abortSignal),
        { reservedMicros: guard.reservedMicros },
      ),
    );
    return jsonOk(result, 200, undefined, guard.headers);
  } catch (error) {
    return guardErrorOrJson(error);
  } finally {
    releaseSpend?.();
  }
}

export async function handlePostPresentationsPptx(request: HostRequest): Promise<HostResult> {
  try {
    assertRequestWithin(request.body, "Presentation outline");
    const outline = parsePresentationOutlineBody(request.body ?? null);
    const locale = presentationLocale();
    const { buffer, filename } = await buildPresentationPptx(outline, { locale });
    return {
      type: "bytes",
      status: 200,
      bytes: new Uint8Array(buffer),
      contentType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      filename,
      headers: { ...NO_STORE_EXPORT_HEADERS },
    };
  } catch (error) {
    return jsonError(error);
  }
}

export async function handlePostResearch(request: HostRequest): Promise<HostResult> {
  let releaseSpend: (() => void) | undefined;
  try {
    const tenant = await getTenant(request);
    // Every path below reaches the gateway, so a closed gate is a 403 here and not a failed call.
    requireGatewayAllowedFor(tenant);
    const guard = enforceGenerativeRouteGuard(request, tenant, { bucket: "text" });
    if (!guard.ok) {
      return guard.response;
    }
    releaseSpend = guard.release;
    const result = await withRunSlot(tenant, () =>
      withGenerativeGuardScope(
        tenant,
        "text",
        () => generateResearchNotes(tenant, request.body ?? null, undefined, request.abortSignal),
        { reservedMicros: guard.reservedMicros },
      ),
    );
    return jsonOk(result, 200, undefined, guard.headers);
  } catch (error) {
    return guardErrorOrJson(error);
  } finally {
    releaseSpend?.();
  }
}

/** Same job as POST /api/v1/research, streamed as job.* SSE events (phase → step → source → done). */
export async function handlePostResearchStream(request: HostRequest): Promise<HostResult> {
  let releaseSpend: (() => void) | undefined;
  try {
    const tenant = await getTenant(request);
    // Every path below reaches the gateway, so a closed gate is a 403 here and not a failed call.
    requireGatewayAllowedFor(tenant);
    const guard = enforceGenerativeRouteGuard(request, tenant, { bucket: "text" });
    if (!guard.ok) {
      return guard.response;
    }
    const spendRelease = guard.release;
    releaseSpend = spendRelease;
    const stream = streamJob(
      async (emit, abortSignal) => {
        try {
          return await withGenerativeGuardScope(
            tenant,
            "text",
            () => generateResearchNotes(tenant, request.body ?? null, emit, abortSignal),
            { reservedMicros: guard.reservedMicros },
          );
        } finally {
          spendRelease();
        }
      },
      { abortSignal: request.abortSignal, tenant },
    );
    releaseSpend = undefined;
    return stream;
  } catch (error) {
    return guardErrorOrJson(error);
  } finally {
    releaseSpend?.();
  }
}

export async function handlePostData(request: HostRequest): Promise<HostResult> {
  let releaseSpend: (() => void) | undefined;
  try {
    const tenant = await getTenant(request);
    // Every path below reaches the gateway, so a closed gate is a 403 here and not a failed call.
    requireGatewayAllowedFor(tenant);
    const guard = enforceGenerativeRouteGuard(request, tenant, { bucket: "text" });
    if (!guard.ok) {
      return guard.response;
    }
    releaseSpend = guard.release;
    const result = await withRunSlot(tenant, () =>
      withGenerativeGuardScope(
        tenant,
        "text",
        () => analyzeDataset(tenant, request.body ?? null, undefined, request.abortSignal),
        { reservedMicros: guard.reservedMicros },
      ),
    );
    return jsonOk(result, 200, undefined, guard.headers);
  } catch (error) {
    return guardErrorOrJson(error);
  } finally {
    releaseSpend?.();
  }
}

/** Same job as POST /api/v1/data, streamed: profiling -> analyzing (one step per SQL query) -> verifying -> saving. */
export async function handlePostDataStream(request: HostRequest): Promise<HostResult> {
  let releaseSpend: (() => void) | undefined;
  try {
    const tenant = await getTenant(request);
    // Every path below reaches the gateway, so a closed gate is a 403 here and not a failed call.
    requireGatewayAllowedFor(tenant);
    const guard = enforceGenerativeRouteGuard(request, tenant, { bucket: "text" });
    if (!guard.ok) {
      return guard.response;
    }
    const spendRelease = guard.release;
    releaseSpend = spendRelease;
    const stream = streamJob(
      async (emit, abortSignal) => {
        try {
          return await withGenerativeGuardScope(
            tenant,
            "text",
            () => analyzeDataset(tenant, request.body ?? null, emit, abortSignal),
            { reservedMicros: guard.reservedMicros },
          );
        } finally {
          spendRelease();
        }
      },
      { abortSignal: request.abortSignal, tenant },
    );
    releaseSpend = undefined;
    return stream;
  } catch (error) {
    return guardErrorOrJson(error);
  } finally {
    releaseSpend?.();
  }
}
