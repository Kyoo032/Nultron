import { ApiError, isAppLocale, parseAppLocale, reportAuditEvent, type AppLocale } from "@agentforge/core";
import { TRANSCRIPT_MAX_CHARS, meetingTranscriptSchema } from "@agentforge/core/meeting";
import type { HostRequest, HostResult } from "../types";
import { jsonError, jsonOk } from "../errors";
import { requireGatewayAllowedFor } from "../gateway-gate";
import { readModelPinned } from "../job-regen";
import { streamJob } from "../job-stream";
import { readMeetingRequest } from "../meeting/request";
import { generateMinutes, runMeeting, saveTranscript, transcribeMeeting } from "../meeting/run";
import { meetingStore, requireMeeting } from "../meeting/store";
import { resolveMeetingAsr } from "../meeting/transcribe";
import { usesBundledFfmpeg } from "../edit/ffmpeg-setup";
import { ffmpegAvailable } from "../meeting/audio";
import { localeForRun } from "../run-context";
import { enforceGenerativeRouteGuard, spendGuardErrorResult, withGenerativeGuardScope } from "../spend-guard";
import { getTenant } from "../tenant";

function body(request: HostRequest): Record<string, unknown> {
  const value = request.body;
  if (value === undefined || value === null) {
    return {};
  }
  if (typeof value !== "object") {
    throw new ApiError("invalid_request", "Request body must be a JSON object", 400);
  }
  return value as Record<string, unknown>;
}

function readLocale(value: unknown, fallback: AppLocale): AppLocale {
  return isAppLocale(value) ? value : fallback;
}

function readOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export async function handleGetMeetings(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    return jsonOk({
      items: meetingStore().list(tenant),
      // What this desk can actually do right now, so the studio can say "paste the transcript"
      // before the owner uploads 25 MB and finds out. `ffmpegBundled` says the ffmpeg in question is the
      // packaged app's own, so the studio words a failure as "reinstall" and not as "install ffmpeg".
      capability: { ...resolveMeetingAsr(tenant), ffmpeg: ffmpegAvailable(), ffmpegBundled: usesBundledFfmpeg() },
    });
  } catch (error) {
    return jsonError(error);
  }
}

export async function handlePostMeetings(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    const input = body(request);
    const title = readOptionalString(input.title);
    if (!title) {
      throw new ApiError("invalid_request", "title is required", 400);
    }
    const meeting = meetingStore().create(tenant, {
      title,
      locale: readLocale(input.locale, parseAppLocale(localeForRun())),
    });
    return jsonOk(meeting, 201);
  } catch (error) {
    return jsonError(error);
  }
}

export async function handleGetMeeting(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    return jsonOk(requireMeeting(tenant, request.params.meetingId ?? ""));
  } catch (error) {
    return jsonError(error);
  }
}

export async function handleDeleteMeeting(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    const meetingId = request.params.meetingId ?? "";
    const removed = meetingStore().remove(tenant, meetingId);
    if (!removed) {
      throw new ApiError("not_found", "Meeting not found", 404);
    }
    reportAuditEvent({
      tenantId: tenant.tenantId,
      orgId: tenant.organizationId,
      event: "resource.delete",
      actorKind: "user",
      actorId: request.session?.userId ?? tenant.userId ?? null,
      targetKind: "meeting",
      targetId: meetingId,
      outcome: "ok",
    });
    return jsonOk({ ok: true });
  } catch (error) {
    return jsonError(error);
  }
}

/**
 * The recording itself. Deliberately not behind the gateway gate: an owner with no key can still
 * upload and keep a recording, exactly as Legal lets a matter be assembled before a run.
 */
export async function handlePostMeetingRecording(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    const file = request.files?.find((item) => item.field === "file") ?? request.files?.[0];
    if (!file) {
      throw new ApiError("invalid_content_part", "file is required", 400);
    }
    const meeting = meetingStore().addRecording(tenant, request.params.meetingId ?? "", {
      filename: file.filename,
      mime: file.mime,
      bytes: file.bytes,
    });
    return jsonOk(meeting, 201);
  } catch (error) {
    return jsonError(error);
  }
}

/** A transcript the owner already has. No gateway involved, so no gate. */
export async function handlePostMeetingTranscript(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    const meetingId = request.params.meetingId ?? "";
    const input = body(request);
    const text = typeof input.text === "string" ? input.text.trim() : "";
    if (!text) {
      throw new ApiError("invalid_request", "text is required", 400);
    }
    if (text.length > TRANSCRIPT_MAX_CHARS) {
      throw new ApiError("invalid_request", `A transcript is capped at ${TRANSCRIPT_MAX_CHARS} characters`, 413);
    }
    const transcript = meetingTranscriptSchema.parse({
      text,
      segments: [],
      language: readOptionalString(input.language) ?? "",
      source: "pasted",
      model: "",
    });
    return jsonOk(saveTranscript(tenant, meetingId, transcript));
  } catch (error) {
    return jsonError(error);
  }
}

export async function handlePostMeetingTranscribe(request: HostRequest): Promise<HostResult> {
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
    const meetingId = request.params.meetingId ?? "";
    const language = readOptionalString(body(request).language);
    const stream = streamJob(
      async (emit, abortSignal) => {
        try {
          return await withGenerativeGuardScope(
            tenant,
            "text",
            () => transcribeMeeting(tenant, meetingId, { emit, abortSignal, language }),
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
    return spendGuardErrorResult(error) ?? jsonError(error);
  } finally {
    releaseSpend?.();
  }
}

export async function handlePostMeetingMinutes(request: HostRequest): Promise<HostResult> {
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
    const meetingId = request.params.meetingId ?? "";
    const input = body(request);
    const model = readOptionalString(input.model);
    const modelExplicit = readModelPinned(input);
    const translate = input.translate !== false;
    // What the owner asked for steers the minutes only. A bad one is a plain 400, before the stream starts.
    const prompt = readMeetingRequest(input, tenant);
    const stream = streamJob(
      async (emit, abortSignal) => {
        try {
          return await withGenerativeGuardScope(
            tenant,
            "text",
            () => generateMinutes(tenant, meetingId, { emit, abortSignal, model, modelExplicit, translate, prompt }),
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
    return spendGuardErrorResult(error) ?? jsonError(error);
  } finally {
    releaseSpend?.();
  }
}

/** Upload to minutes in one stream: what the studio's single button calls. */
export async function handlePostMeetingRunStream(request: HostRequest): Promise<HostResult> {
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
    const meetingId = request.params.meetingId ?? "";
    const input = body(request);
    const model = readOptionalString(input.model);
    const modelExplicit = readModelPinned(input);
    const translate = input.translate !== false;
    const prompt = readMeetingRequest(input, tenant);
    const stream = streamJob(
      async (emit, abortSignal) => {
        try {
          return await withGenerativeGuardScope(
            tenant,
            "text",
            () => runMeeting(tenant, meetingId, { emit, abortSignal, model, modelExplicit, translate, prompt }),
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
    return spendGuardErrorResult(error) ?? jsonError(error);
  } finally {
    releaseSpend?.();
  }
}
