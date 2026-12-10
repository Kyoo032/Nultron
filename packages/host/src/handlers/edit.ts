import path from "node:path";
import { and, eq } from "drizzle-orm";
import {
  ApiError,
  isServerMode,
  modeMessage,
  ratioOf,
  resolvedGatewayBaseUrl,
  shapeOfRatio,
  videoCapabilities,
  type TenantContext,
} from "@agentforge/core";
import { db, editUnplaced, media } from "@agentforge/db";
import { loadPricingCatalog } from "../account-usage";
import { jsonError, jsonOk } from "../errors";
import { requireGatewayAllowedFor } from "../gateway-gate";
import type { Release } from "../concurrency";
import { admitRun, guardRunStream } from "../run-limits";
import { assertRequestWithin } from "../request-limits";
import { listImageModels, listVideoModels } from "../selectable-models";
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
import { getTenant } from "../tenant";
import { rangedFileResult } from "../file-bytes";
import { mediaRelativePath } from "../media-root";
import { materializeTenantObject, putTenantObject, removeTenantObject } from "../tenant-storage";
import { isInside, realPathOrNull } from "../tenant-paths";
import type { HostRequest, HostResult } from "../types";
import { getEditDoctorAsync, withoutBinaryPath } from "../edit/doctor";
import { createEditProject, getEditProjectBundle, listEditProjects, mapJob, mapUnplaced } from "../edit/projects";
import { appendOps, foldProject } from "../edit/ops";
import { keepCard, undoCard } from "../edit/undo";
import {
  cancelEditJob,
  enqueueEditJob,
  getEditJob,
  interruptRunningJobsOnBoot,
  isGenerateJobKind,
  parseEditJobKind,
} from "../edit/jobs";
import { ensureGenerateSubmitWired } from "../edit/wire-generate";
import { resolveEditGenerationParams, startGenerateJob } from "../edit/start-generate";
import { runEditAgent } from "../edit/agent-run";
import { encodeEditSse, subscribeProjectEvents } from "../edit/events";
import { reviewGateOpen } from "../edit/review";
import { foldEditMetrics } from "../edit/metrics";
import { renderParityFrame } from "../edit/parity";
import { probe } from "../edit/ffmpeg/recipes";
import { assertExistingInput, editAllowlist, editScratchRoot } from "../edit/ffmpeg/paths";
import { importedClipDurationFrames, STILL_IMAGE_SECONDS } from "../edit/import-duration";
import { unusableProbeReason } from "../edit/probe-usable";
import { log } from "../log";
import { localeForRun } from "../run-context";

export const EDIT_UPLOAD_MAX = 500 * 1024 * 1024;

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const VIDEO_TYPES = new Set(["video/mp4", "video/webm", "video/quicktime"]);
const AUDIO_TYPES = new Set(["audio/mpeg", "audio/wav", "audio/aac", "audio/mp4"]);

function transportOf(request: HostRequest): string {
  return (request.headers["x-agentforge-transport"] ?? "").toLowerCase();
}

function asRecord(body: unknown): Record<string, unknown> {
  return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}

function kindFromMime(mime: string): "image" | "video" | "audio" | null {
  if (IMAGE_TYPES.has(mime)) {
    return "image";
  }
  if (VIDEO_TYPES.has(mime)) {
    return "video";
  }
  if (AUDIO_TYPES.has(mime)) {
    return "audio";
  }
  return null;
}

function extFor(mime: string): string {
  if (mime === "video/quicktime") {
    return "mov";
  }
  if (mime === "audio/mpeg") {
    return "mp3";
  }
  if (mime === "audio/wav") {
    return "wav";
  }
  if (mime === "audio/aac") {
    return "aac";
  }
  return mime.split("/")[1] ?? "bin";
}

async function saveEditFile(
  tenant: TenantContext,
  bytes: Uint8Array,
  mime: string,
  filename: string,
): Promise<{ id: string; kind: "image" | "video" | "audio"; storagePath: string; url: string; sizeBytes: number }> {
  assertEditUpload(mime, bytes.byteLength);
  const kind = kindFromMime(mime)!;
  const id = crypto.randomUUID();
  const relative = mediaRelativePath(tenant.tenantId, [tenant.organizationId], `${id}.${extFor(mime)}`);
  // Through the object store, like every other media writer: it is what applies the tenant's
  // ceiling (a 500 MB Edit import is the largest single write the product takes), moves the
  // counter, and puts the bytes where `GET /api/v1/media/:id/file` will look for them. Writing the
  // media root directly left this route unmetered, and under the COS backend it left the file on a
  // disk the reader never consults, so an import answered 201 and then 404'd on playback.
  await putTenantObject(tenant.tenantId, relative, bytes, mime);
  const url = `/api/v1/media/${id}/file`;
  await db.insert(media).values({
    id,
    organizationId: tenant.organizationId,
    userId: tenant.userId,
    kind,
    mime,
    sizeBytes: bytes.byteLength,
    storagePath: relative,
    url,
  });
  void filename;
  return { id, kind, storagePath: relative, url, sizeBytes: bytes.byteLength };
}

export async function handleGetEditDoctor(request?: HostRequest): Promise<HostResult> {
  const recheck = request?.query.recheck === "1" || request?.query.recheck === "true";
  // Hosted: the speech-to-text model it names comes from the caller's own catalogue, so the session's
  // company goes along (the cache is a company's, SR-163; the partner alone names no catalogue). A desk
  // has one catalogue and is not asked who it is, exactly as before.
  const scope =
    isServerMode() && request?.session
      ? { tenantId: request.session.tenantId, organizationId: request.session.orgId }
      : undefined;
  const report = await getEditDoctorAsync({ recheck, ...(scope ? { scope } : {}) });
  // Hosted: the binary's absolute path is the operator's filesystem, not the tenant's business.
  return jsonOk(isServerMode() ? withoutBinaryPath(report) : report);
}

export async function handleGetEditProjects(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    return jsonOk({ items: await listEditProjects(tenant) });
  } catch (error) {
    return jsonError(error);
  }
}

export async function handlePostEditProjects(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    const body = asRecord(request.body);
    const project = await createEditProject(tenant, {
      name: typeof body.name === "string" ? body.name : undefined,
      aspect: typeof body.aspect === "string" ? body.aspect : undefined,
      fps: typeof body.fps === "number" ? body.fps : undefined,
      starterId: typeof body.starterId === "string" ? body.starterId : undefined,
    });
    return jsonOk(project, 201);
  } catch (error) {
    return jsonError(error);
  }
}

export async function handleGetEditProject(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    return jsonOk(await getEditProjectBundle(tenant, request.params.projectId));
  } catch (error) {
    return jsonError(error);
  }
}

export async function handlePostEditOps(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    assertRequestWithin(request.body, "Edit ops");
    await foldProject(request.params.projectId, tenant.workspaceId);
    const body = asRecord(request.body);
    const ops = Array.isArray(body.ops) ? body.ops : [];
    const result = await appendOps(
      request.params.projectId,
      ops.map((op) => {
        const row = asRecord(op);
        return {
          type: String(row.type),
          payload: row.payload,
          cardId: typeof row.cardId === "string" ? row.cardId : undefined,
          undoOf: typeof row.undoOf === "string" ? row.undoOf : undefined,
        };
      }),
      {
        actor: "owner",
        workspaceId: tenant.workspaceId,
        parent: typeof body.parent === "string" ? body.parent : null,
        clock: typeof body.clock === "number" ? body.clock : undefined,
      },
    );
    return jsonOk({ applied: result.applied, seq: result.seq });
  } catch (error) {
    return jsonError(error);
  }
}

export async function handlePostEditUndo(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    // Scope first: without it another desk's project id is enough to rewind this one.
    await foldProject(request.params.projectId, tenant.workspaceId);
    const body = asRecord(request.body);
    const cardId = typeof body.cardId === "string" ? body.cardId : "";
    if (!cardId) {
      return jsonOk({ error: { code: "invalid_request", message: "cardId is required" } }, 400);
    }
    return jsonOk(await undoCard(request.params.projectId, cardId, tenant.workspaceId));
  } catch (error) {
    return jsonError(error);
  }
}

export async function handlePostEditKeep(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    await foldProject(request.params.projectId, tenant.workspaceId);
    return jsonOk(await keepCard(request.params.projectId, request.params.cardId, tenant.workspaceId));
  } catch (error) {
    return jsonError(error);
  }
}

/** Reason code and message for a file path the hosted service will not read. */
export const LOCAL_PATH_DISABLED_CODE = "local_path_disabled";
export const LOCAL_PATH_DISABLED_MESSAGE =
  "Importing by file path is not available on the hosted service, because the path would be a " +
  "path on the server rather than on your machine. Upload the file instead.";

/**
 * Undo an import that was charged for and then failed: the object, the counter and the row.
 *
 * Through `removeTenantObject` rather than the filesystem, because that is what moves the tenant's
 * storage counter back — a `unlink` would leave the tenant paying for bytes that no longer exist.
 * The `media` row goes too: `saveEditFile` inserts it before the asset is built, so a failure after
 * that point leaves a row whose `storagePath` points at nothing and whose `GET /media/:id/file`
 * would 404.
 *
 * Every step swallows its own failure. This runs on an error path and its job is to leave the
 * tenant no worse off; throwing here would replace the real refusal with a cleanup error.
 */
async function discardImportedObject(tenantId: string, storagePath: string, mediaId: string): Promise<void> {
  try {
    await removeTenantObject(tenantId, storagePath);
  } catch (error) {
    log.warn("edit_import_object_not_refunded", { detail: error instanceof Error ? error.message : "unknown" });
  }
  try {
    await db.delete(media).where(eq(media.id, mediaId));
  } catch (error) {
    log.warn("edit_import_row_not_removed", { detail: error instanceof Error ? error.message : "unknown" });
  }
}

export async function handlePostEditImport(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    const projectId = request.params.projectId;
    const doc = await foldProject(projectId, tenant.workspaceId);
    const body = asRecord(request.body);
    let bytes: Uint8Array | undefined;
    let mime = "application/octet-stream";
    let filename = "upload.bin";
    if (typeof body.sourcePath === "string") {
      /*
       * Phase 8 — a path is a desktop idea, and the hosted server refuses it by name.
       *
       * The transport check below has kept this branch off HTTP since it was written, and it is
       * still the rule for the desktop and webdev. What it does not do is SAY anything: a hosted
       * tenant who sends a path gets `invalid_request`, the same answer a typo gets, and the
       * refusal reads as an accident of plumbing rather than as policy. It is policy — reading a
       * caller-named path off the server's own filesystem is the whole of what a hosted deployment
       * must never do — so in server mode it gets its own code, checked first, and a capability
       * flag (`localPaths`) that tells the renderer not to offer the picker at all.
       *
       * Belt and braces on purpose. `nativeFilePicker` hides the button, `localPaths` says why,
       * this refuses the route, and the transport check refuses it again for anything that is not
       * the packaged shell. A hidden button is a courtesy; the refusal is the control.
       */
      if (isServerMode()) {
        return jsonOk(
          {
            error: {
              code: LOCAL_PATH_DISABLED_CODE,
              message: LOCAL_PATH_DISABLED_MESSAGE,
            },
          },
          403,
        );
      }
      if (transportOf(request) !== "ipc") {
        return jsonOk({ error: { code: "invalid_request", message: "sourcePath is only valid over IPC" } }, 400);
      }
      const { readFile } = await import("node:fs/promises");
      const buf = await readFile(body.sourcePath);
      bytes = new Uint8Array(buf);
      filename = path.basename(body.sourcePath);
      const ext = path.extname(filename).toLowerCase();
      mime =
        ext === ".mp4"
          ? "video/mp4"
          : ext === ".webm"
            ? "video/webm"
            : ext === ".mov"
              ? "video/quicktime"
              : ext === ".png"
                ? "image/png"
                : ext === ".jpg" || ext === ".jpeg"
                  ? "image/jpeg"
                  : ext === ".mp3"
                    ? "audio/mpeg"
                    : ext === ".wav"
                      ? "audio/wav"
                      : ext === ".aac"
                        ? "audio/aac"
                        : ext === ".m4a"
                          ? "audio/mp4"
                          : "application/octet-stream";
    } else {
      const file = request.files?.find((item) => item.field === "file") ?? request.files?.[0];
      if (!file) {
        return jsonOk(
          { error: { code: "invalid_request", message: modeMessage("editFileRequired", localeForRun()) } },
          400,
        );
      }
      bytes = file.bytes;
      mime = file.mime;
      filename = file.filename;
    }
    // THE CHARGE. `putTenantObject` inside `saveEditFile` moves the tenant's storage counter and
    // writes the object; from this line on, every exit that is not a 201 owes a refund.
    const saved = await saveEditFile(tenant, bytes, mime, filename);
    try {
      // ffprobe takes a path, so the object is materialized: under the file backend that is the
      // object itself, under COS a cached copy in the tenant's own cache root.
      const abs = await materializeTenantObject(tenant.tenantId, saved.storagePath);
      let probed: Awaited<ReturnType<typeof probe>>;
      try {
        probed = await probe(abs, { tenantId: tenant.tenantId, projectId });
      } catch (error) {
        // A playlist or concat script is refused by name (`probe` in `edit/ffmpeg/recipes.ts`, SR-135): keep that
        // sentence rather than the generic "could not read" one. The refund path below is the same.
        if (error instanceof ApiError && error.code === "unsupported_media") {
          throw error;
        }
        throw new ApiError("unsupported_media", modeMessage("editMediaUnreadable", localeForRun()), 400);
      }
      /*
       * SR-27. ffprobe exits 0 on a file it could not really read — a broken PNG comes back as a
       * video stream with `width: 0, height: 0` — and the zeros used to travel all the way to
       * `assetSchema`, whose `positive()` refusal surfaced as `invalid_op` from `appendOps`, in the
       * OUTER catch, outside this block. The tenant was charged for an import that could never
       * succeed and the object was orphaned. An unusable probe is unsupported media, said here.
       */
      const unusable = unusableProbeReason(saved.kind, probed);
      if (unusable) {
        log.warn("edit_import_unusable_probe", { kind: saved.kind, reason: unusable });
        throw new ApiError("unsupported_media", modeMessage("editMediaUnreadable", localeForRun()), 400);
      }
      const assetId = crypto.randomUUID();
      const clipId = crypto.randomUUID();
      const durationFrames = importedClipDurationFrames({
        kind: saved.kind,
        probedSeconds: probed.durationSeconds,
        probedFps: probed.fps,
        projectFps: doc.fps,
      });
      const trackId = saved.kind === "audio" ? "a1" : "v1";
      const applied = await appendOps(
        projectId,
        [
          {
            type: "add_asset",
            payload: {
              asset: {
                id: assetId,
                mediaId: saved.id,
                kind: saved.kind,
                storagePath: saved.storagePath,
                durationFrames,
                width: probed.width,
                height: probed.height,
                fps: probed.fps,
                hasAudio: probed.hasAudio,
                probe: { codec: probed.codec, sampleRate: probed.sampleRate },
              },
            },
          },
          {
            type: "add_clip",
            payload: {
              clip: {
                id: clipId,
                trackId,
                timelineStartFrame: 0,
                durationFrames,
                source: { assetId, inFrame: 0 },
                status: "ready",
              },
            },
          },
        ],
        { actor: "owner", workspaceId: tenant.workspaceId },
      );
      return jsonOk({ asset: applied.doc.assets[assetId], op: applied.applied[0], clipId }, 201);
    } catch (error) {
      // THE REFUND, for every failure after the charge and not only for the probe's. Whatever
      // threw — a validation refusal, a database write, a bug — the tenant is not left paying for
      // an object no project references.
      await discardImportedObject(tenant.tenantId, saved.storagePath, saved.id);
      throw error;
    }
  } catch (error) {
    return jsonError(error);
  }
}

export async function handlePostEditAgent(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    // Every path below reaches the gateway, so a closed gate is a 403 here and not a failed call.
    requireGatewayAllowedFor(tenant);
    const guard = enforceGenerativeRouteGuard(request, tenant, { bucket: "text" });
    if (!guard.ok) {
      return guard.response;
    }
    // One slot for the agent's whole turn (SR-138), given back when its stream ends however it ends.
    let releaseRun: Release;
    try {
      releaseRun = admitRun(tenant);
    } catch (error) {
      guard.release();
      throw error;
    }
    const releaseAll: Release = () => {
      guard.release();
      releaseRun();
    };
    try {
      const body = asRecord(request.body);
      const text = typeof body.text === "string" ? body.text : "";
      const events = await withGenerativeGuardScope(
        tenant,
        "text",
        () =>
          runEditAgent({
            tenant,
            projectId: request.params.projectId,
            text,
            abortSignal: request.abortSignal,
          }),
        { reservedMicros: guard.reservedMicros },
      );
      return { type: "stream", status: 200, events: guardRunStream(releaseAll, events) };
    } catch (error) {
      releaseAll();
      throw error;
    }
  } catch (error) {
    return spendGuardErrorResult(error) ?? jsonError(error);
  }
}

export async function handleGetEditEvents(request: HostRequest): Promise<HostResult> {
  const projectId = request.params.projectId;
  try {
    // The stream carries every op on the project, so the desk check belongs before the first frame.
    const tenant = await getTenant(request);
    await foldProject(projectId, tenant.workspaceId);
  } catch (error) {
    return jsonError(error);
  }
  const abort = request.abortSignal;
  const events = (async function* () {
    const queue: string[] = [];
    let notify: (() => void) | null = null;
    const unsub = subscribeProjectEvents(projectId, (event) => {
      queue.push(encodeEditSse(event));
      notify?.();
    });
    try {
      yield encodeEditSse({ type: "hello", projectId });
      while (!abort?.aborted) {
        if (queue.length > 0) {
          yield queue.shift() as string;
          continue;
        }
        await new Promise<void>((resolve) => {
          notify = resolve;
          abort?.addEventListener("abort", () => resolve(), { once: true });
        });
      }
    } finally {
      unsub();
    }
  })();
  return { type: "stream", status: 200, events };
}

export const GENERATE_JOBS_ROUTE_MESSAGE =
  "Generate jobs are started with POST /api/v1/edit/projects/:projectId/generate, not queued by hand.";
export const RENDER_JOBS_ROUTE_MESSAGE =
  "Exports are started with POST /api/v1/edit/projects/:projectId/export, which checks the review first.";

export async function handlePostEditJobs(request: HostRequest): Promise<HostResult> {
  // A slot an `asr` job is still holding for the request; handed to the job once it is queued.
  let held: Release | undefined;
  try {
    const tenant = await getTenant(request);
    // Desk check first: another desk's project id is a 404 whatever the body says.
    await foldProject(request.params.projectId, tenant.workspaceId);
    const body = asRecord(request.body);
    const kind = parseEditJobKind(body.kind);
    // A generate job goes through `/generate`, which gates it, routes the model, prices it and
    // draws its placeholder clips. Queued raw here it did none of that and ran as whatever tenant
    // its body named.
    if (isGenerateJobKind(kind)) {
      return jsonOk({ error: { code: "invalid_request", message: GENERATE_JOBS_ROUTE_MESSAGE } }, 400);
    }
    // `render` is the export. `/export` refuses it while an agent's edits are unreviewed and allows
    // only its two presets; queued raw here it skipped both. The renderer and the agent's export
    // tool never queue it here, so the export keeps one door.
    if (kind === "render") {
      return jsonOk({ error: { code: "invalid_request", message: RENDER_JOBS_ROUTE_MESSAGE } }, 400);
    }
    // `asr` is the one kind left that reaches the gateway (the transcription call), so it is gated
    // here exactly as `/agent`, which queues it for the transcribe tool, is.
    let rateHeaders: Record<string, string> | undefined;
    if (kind === "asr") {
      requireGatewayAllowedFor(tenant);
      const guard = enforceGenerativeRouteGuard(request, tenant, { bucket: "text" });
      if (!guard.ok) {
        return guard.response;
      }
      rateHeaders = guard.headers;
      held = guard.release;
      // The transcription outlives this request, so the slot is held until the job is over (SR-138).
      const runSlot = admitRun(tenant);
      const spendRelease = guard.release;
      held = () => {
        spendRelease();
        runSlot();
      };
    }
    const job = await enqueueEditJob(request.params.projectId, {
      kind,
      request: body.request,
      targetClipIds: Array.isArray(body.targetClipIds) ? body.targetClipIds.map(String) : [],
      cardId: typeof body.cardId === "string" ? body.cardId : undefined,
      requestedBy: tenant.userId,
      onSettled: held,
    });
    held = undefined;
    return jsonOk(mapJob(job), 201, undefined, rateHeaders);
  } catch (error) {
    return spendGuardErrorResult(error) ?? jsonError(error);
  } finally {
    held?.();
  }
}

export async function handleGetEditJob(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    await foldProject(request.params.projectId, tenant.workspaceId);
    return jsonOk(mapJob(await getEditJob(request.params.jobId, request.params.projectId)));
  } catch (error) {
    return jsonError(error);
  }
}

export async function handlePostEditJobCancel(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    await foldProject(request.params.projectId, tenant.workspaceId);
    await getEditJob(request.params.jobId, request.params.projectId);
    return jsonOk(mapJob(await cancelEditJob(request.params.jobId, request.params.projectId)));
  } catch (error) {
    return jsonError(error);
  }
}

export async function handlePostEditExport(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    const doc = await foldProject(request.params.projectId, tenant.workspaceId);
    if (!reviewGateOpen(doc.review)) {
      return jsonOk({ error: { code: "review_required", message: "Review the timeline before export" } }, 400);
    }
    const body = asRecord(request.body);
    const preset = body.preset === "h264-720p" ? "h264-720p" : "h264-1080p";
    const job = await enqueueEditJob(request.params.projectId, {
      kind: "render",
      request: { preset },
      targetClipIds: [],
    });
    return jsonOk(mapJob(job), 202);
  } catch (error) {
    return jsonError(error);
  }
}

function serverOwnedRenderOutput(file: string, tenantId: string, projectId: string): string | null {
  const scope = { tenantId, projectId };
  try {
    const real = assertExistingInput(file, editAllowlist(scope));
    const scratch = editScratchRoot(scope);
    const realScratch = realPathOrNull(scratch) ?? path.resolve(scratch);
    return isInside(realScratch, real) ? real : null;
  } catch {
    return null;
  }
}

export async function handleGetEditExportFile(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    await foldProject(request.params.projectId, tenant.workspaceId);
    const job = await getEditJob(request.params.jobId, request.params.projectId);
    const file = job.outputAssetIdsJson?.[0];
    if (!file || job.status !== "succeeded" || job.kind !== "render") {
      return jsonOk({ error: { code: "not_found", message: "Export is not ready" } }, 404);
    }
    const output = serverOwnedRenderOutput(file, tenant.tenantId, request.params.projectId);
    if (!output) {
      return jsonOk({ error: { code: "not_found", message: "Export is not ready" } }, 404);
    }
    // Ranged, so a video element can seek; the mime and the name follow the file the job wrote.
    return await rangedFileResult(output, request.headers.range, `export${path.extname(output) || ".mp4"}`);
  } catch (error) {
    return jsonError(error);
  }
}

export async function handlePostEditUnplacedPlace(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    const projectId = request.params.projectId;
    const doc = await foldProject(projectId, tenant.workspaceId);
    const body = asRecord(request.body);
    const rows = await db
      .select()
      .from(editUnplaced)
      .where(and(eq(editUnplaced.id, request.params.itemId), eq(editUnplaced.projectId, projectId)))
      .limit(1);
    const item = rows[0];
    if (!item) {
      return jsonOk({ error: { code: "not_found", message: "Unplaced item not found" } }, 404);
    }
    const clipId = crypto.randomUUID();
    const placedAsset = doc.assets[item.assetId];
    const durationFrames = placedAsset?.durationFrames ?? Math.max(1, Math.round(doc.fps * STILL_IMAGE_SECONDS));
    const applied = await appendOps(
      projectId,
      [
        {
          type: "add_clip",
          payload: {
            clip: {
              id: clipId,
              trackId: typeof body.trackId === "string" ? body.trackId : "v1",
              timelineStartFrame: typeof body.timelineStartFrame === "number" ? body.timelineStartFrame : 0,
              durationFrames,
              source: { assetId: item.assetId, inFrame: 0 },
              status: "ready",
            },
          },
        },
      ],
      { actor: "owner", workspaceId: tenant.workspaceId },
    );
    await db
      .update(editUnplaced)
      .set({ placedClipId: clipId })
      .where(and(eq(editUnplaced.id, item.id), eq(editUnplaced.projectId, projectId)));
    return jsonOk({ applied: applied.applied, item: { ...mapUnplaced(item), placedClipId: clipId } });
  } catch (error) {
    return jsonError(error);
  }
}

export async function handlePostEditUnplacedDiscard(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    const projectId = request.params.projectId;
    // Scope first, exactly as ...Place does: edit_unplaced carries only project_id, so without this
    // the item id alone would soft-delete and read back another desk's row.
    await foldProject(projectId, tenant.workspaceId);
    const rows = await db
      .update(editUnplaced)
      .set({ discardedAt: new Date() })
      .where(and(eq(editUnplaced.id, request.params.itemId), eq(editUnplaced.projectId, projectId)))
      .returning();
    if (!rows[0]) {
      return jsonOk({ error: { code: "not_found", message: "Unplaced item not found" } }, 404);
    }
    return jsonOk(mapUnplaced(rows[0]));
  } catch (error) {
    return jsonError(error);
  }
}

export async function handlePostEditParity(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    const body = asRecord(request.body);
    const frame = typeof body.frame === "number" ? body.frame : 0;
    const result = await renderParityFrame(request.params.projectId, frame, tenant);
    return jsonOk({
      frame: result.frame,
      width: result.width,
      height: result.height,
      contentType: result.contentType,
      pngBase64: Buffer.from(result.bytes).toString("base64"),
      titleBox: result.titleBox,
    });
  } catch (error) {
    return jsonError(error);
  }
}

export async function handleGetEditMetrics(request: HostRequest): Promise<HostResult> {
  try {
    // Every line carries project, run, card and job ids, so a caller reads back only its own
    // tenant's and organization's (`foldEditMetrics`), never the whole install's.
    const tenant = await getTenant(request);
    const range = request.query.range === "day" || request.query.range === "month" ? request.query.range : "week";
    return jsonOk(foldEditMetrics(tenant, range));
  } catch (error) {
    return jsonError(error);
  }
}

export async function handlePostEditGenerate(request: HostRequest): Promise<HostResult> {
  // The slot & spend reservation this request holds until the job it queues owns them.
  let held: Release | undefined;
  try {
    const tenant = await getTenant(request);
    // Every path below reaches the gateway, so a closed gate is a 403 here and not a failed call.
    requireGatewayAllowedFor(tenant);
    // Concurrency cap runs before body validation and rate/spend checks so capped tenants get 429 too_many_runs (SR-138).
    const runSlot = admitRun(tenant);
    held = runSlot;
    const rate = checkGenerativeRateLimit(tenant, "media");
    if (!rate.allowed) {
      return spendGuardResponse(rate.error);
    }
    const projectId = request.params.projectId;
    const doc = await foldProject(projectId, tenant.workspaceId);
    const body = asRecord(request.body);
    const kind = body.kind === "image" || body.kind === "generate_image" ? "generate_image" : "generate_video";
    const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
    if (!prompt) {
      return jsonOk({ error: { code: "invalid_request", message: "prompt is required" } }, 400);
    }
    const imageUrl = typeof body.imageUrl === "string" ? body.imageUrl : undefined;
    const imageAssetId = typeof body.imageAssetId === "string" ? body.imageAssetId : undefined;
    const model = typeof body.model === "string" ? body.model : undefined;
    const tier = body.tier === "draft" || body.tier === "standard" || body.tier === "cinematic" ? body.tier : "standard";
    const rawAspect = typeof body.aspect === "string" ? body.aspect : undefined;
    const rawCount = typeof body.count === "number" ? body.count : undefined;
    const rawSeconds = typeof body.seconds === "number" ? body.seconds : undefined;
    const rawResolution = typeof body.resolution === "string" ? body.resolution : undefined;
    const requireImageToVideo = kind === "generate_video" && Boolean(imageUrl || imageAssetId);

    // Resolve model, count, aspect, snapped seconds, and settled resolution once via the shared
    // helper before spend-guard pricing/confirmation/reservation, then pass that exact resolution
    // into `startGenerateJob` so tier routing can never override the priced/confirmed model.
    const resolved = resolveEditGenerationParams(
      tenant,
      doc,
      {
        kind,
        tier,
        model,
        aspect: rawAspect,
        count: rawCount,
        seconds: rawSeconds,
        resolution: rawResolution,
      },
      requireImageToVideo,
    );
    if (requireImageToVideo && !videoCapabilities(resolved.model).imageToVideo) {
      return jsonOk(
        { error: { code: "video_still_unsupported", message: "This model does not accept a still image" } },
        400,
      );
    }

    // SEC-05: estimate media job cost, enforce >$1 confirmation gate and daily/monthly spend quota.
    const offeredImages = listImageModels(tenant);
    const offeredVideos = listVideoModels(tenant);
    const mediaKind = kind === "generate_image" ? "image" : "video";
    let estimatedUsd: number | null = null;
    let cheaperAlternative: ReturnType<typeof findCheaperMediaAlternative> = null;
    if (mediaKind === "image") {
      const baseURL = resolvedGatewayBaseUrl();
      const pricingCatalog = await loadPricingCatalog(baseURL);
      const rawQuality = typeof body.quality === "string" ? body.quality.trim().toLowerCase() : undefined;
      const quality: "low" | "medium" | "high" | undefined =
        rawQuality === "low" || rawQuality === "medium" || rawQuality === "high" ? rawQuality : undefined;
      const aspect = shapeOfRatio(ratioOf(resolved.aspect) ?? 16 / 9);
      const estimateInput = {
        kind: "image" as const,
        model: resolved.model,
        count: resolved.count,
        aspect,
        quality,
        catalog: pricingCatalog,
        baseURL,
      };
      estimatedUsd = estimateStudioJobCostUsd(estimateInput);
      cheaperAlternative =
        estimatedUsd !== null ? findCheaperMediaAlternative(estimateInput, estimatedUsd, offeredImages) : null;
    } else {
      const estimateInput = {
        kind: "video" as const,
        model: resolved.model,
        seconds: resolved.seconds ?? 5,
        resolution: resolved.resolution,
      };
      estimatedUsd = estimateStudioJobCostUsd(estimateInput);
      cheaperAlternative =
        estimatedUsd !== null ? findCheaperMediaAlternative(estimateInput, estimatedUsd, offeredVideos) : null;
    }
    const confirm = requireHighCostConfirmation({
      tenant,
      model: resolved.model,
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
    // The generation outlives this request, so both reservations stay held until the job is over (SR-138, SEC-05).
    const spendRelease = spend.release;
    let released = false;
    const releaseHeld = (): void => {
      if (released) {
        return;
      }
      released = true;
      spendRelease();
      runSlot();
    };
    held = releaseHeld;

    const placeAt =
      body.placeAt && typeof body.placeAt === "object"
        ? {
            trackId: String((body.placeAt as { trackId?: unknown }).trackId ?? "v1"),
            timelineStartFrame:
              typeof (body.placeAt as { timelineStartFrame?: unknown }).timelineStartFrame === "number"
                ? (body.placeAt as { timelineStartFrame: number }).timelineStartFrame
                : 0,
          }
        : undefined;
    const result = await startGenerateJob(
      tenant,
      projectId,
      {
        kind,
        prompt,
        aspect: resolved.aspect,
        tier: body.tier === "draft" || body.tier === "standard" || body.tier === "cinematic" ? body.tier : undefined,
        model: resolved.model,
        seconds: resolved.seconds,
        resolution: resolved.resolution,
        audio: typeof body.audio === "boolean" ? body.audio : undefined,
        quality: typeof body.quality === "string" ? body.quality : undefined,
        imageResolution: typeof body.imageResolution === "string" ? body.imageResolution : undefined,
        outputFormat: typeof body.outputFormat === "string" ? body.outputFormat : undefined,
        imageUrl,
        imageAssetId,
        count: resolved.count,
        placeAt,
        toolKey: kind,
      },
      {
        runId: "owner",
        onSettled: releaseHeld,
        // Ownership transfers to `enqueueEditJob`'s `onSettled` callback at the exact moment this
        // request's job row is enqueued, never via a project-wide table diff that can race another request.
        onEnqueued: () => {
          held = undefined;
        },
        resolved,
      },
    );
    held = undefined;
    return jsonOk(result, 201, undefined, rate.headers);
  } catch (error) {
    return spendGuardErrorResult(error) ?? jsonError(error);
  } finally {
    held?.();
  }
}

export async function handleBootEditJobs(): Promise<void> {
  ensureGenerateSubmitWired();
  await interruptRunningJobsOnBoot();
}

export function assertEditUpload(mime: string, size: number): void {
  if (size > EDIT_UPLOAD_MAX) {
    throw new ApiError("invalid_request", "File exceeds 500 MB", 400);
  }
  if (!kindFromMime(mime)) {
    throw new ApiError("unsupported_content_type", "Unsupported media type", 400);
  }
}
