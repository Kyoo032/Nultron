import { ApiError } from "@agentforge/core";
import { parseOpenSlideDeck, type OpenSlideDeck } from "@agentforge/core/open-slide";
import { ZodError } from "zod";
import { jsonError, jsonOk } from "../errors";
import { streamJob } from "../job-stream";
import { withRunSlot } from "../run-limits";
import { requireGatewayAllowedFor } from "../gateway-gate";
import { listOpenSlideDecks, readOpenSlideDeck, saveOpenSlideDeck } from "../open-slide-decks";
import { generateOpenSlideDeck } from "../open-slide-generate";
import { buildOpenSlidePptx } from "../open-slide-pptx";
import { enforceGenerativeRouteGuard, spendGuardErrorResult, withGenerativeGuardScope } from "../spend-guard";
import { getTenant } from "../tenant";
import type { HostRequest, HostResult } from "../types";

function readDeck(input: unknown): OpenSlideDeck {
  try {
    return parseOpenSlideDeck(input);
  } catch (error) {
    if (error instanceof ZodError) {
      throw new ApiError("invalid_request", "Open Slide deck is not valid", 400);
    }
    throw error;
  }
}

export async function handlePostOpenSlide(request: HostRequest): Promise<HostResult> {
  let releaseSpend: (() => void) | undefined;
  try {
    const tenant = await getTenant(request);
    requireGatewayAllowedFor(tenant);
    const guard = enforceGenerativeRouteGuard(request, tenant, { bucket: "text" });
    if (!guard.ok) {
      return guard.response;
    }
    releaseSpend = guard.release;
    return jsonOk(
      await withRunSlot(tenant, () =>
        withGenerativeGuardScope(
          tenant,
          "text",
          () => generateOpenSlideDeck(tenant, request.body ?? null, undefined, request.abortSignal),
          { reservedMicros: guard.reservedMicros },
        ),
      ),
      200,
      undefined,
      guard.headers,
    );
  } catch (error) {
    return spendGuardErrorResult(error) ?? jsonError(error);
  } finally {
    releaseSpend?.();
  }
}

/** Same deck as POST /api/v1/presentations/open-slide, with job.phase progress. */
export async function handlePostOpenSlideStream(request: HostRequest): Promise<HostResult> {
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
            () => generateOpenSlideDeck(tenant, request.body ?? null, emit, abortSignal),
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

/** The caller already holds the deck. Nothing here reaches the gateway. */
export async function handlePostOpenSlidePptx(request: HostRequest): Promise<HostResult> {
  try {
    const deck = readDeck(request.body ?? null);
    const { buffer, filename } = await buildOpenSlidePptx(deck);
    return {
      type: "bytes",
      status: 200,
      bytes: new Uint8Array(buffer),
      contentType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      filename,
      headers: {
        "Cache-Control": "no-store, no-cache, must-revalidate, private",
        Pragma: "no-cache",
      },
    };
  } catch (error) {
    return jsonError(error);
  }
}

export async function handleGetOpenSlideDecks(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    const id = request.query.id?.trim();
    if (id) {
      const deck = readOpenSlideDeck(tenant.workspaceId, id);
      if (!deck) {
        throw new ApiError("not_found", "Deck not found", 404);
      }
      return jsonOk({ deck });
    }
    return jsonOk({ decks: listOpenSlideDecks(tenant.workspaceId) });
  } catch (error) {
    return jsonError(error);
  }
}

export async function handlePostOpenSlideDeck(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    const body = request.body;
    const record = body && typeof body === "object" ? (body as { id?: unknown; deck?: unknown }) : {};
    const deck = readDeck(record.deck);
    const id = typeof record.id === "string" && record.id.trim() ? record.id.trim() : undefined;
    return jsonOk({ deck: saveOpenSlideDeck(tenant.workspaceId, deck, id) });
  } catch (error) {
    return jsonError(error);
  }
}
