import { ApiError } from "@agentforge/core";
import { marketBriefingSchema } from "@agentforge/core/artifacts";
import { jsonError, jsonOk } from "../errors";
import { requireGatewayAllowedFor } from "../gateway-gate";
import { streamJob } from "../job-stream";
import { withRunSlot } from "../run-limits";
import { buildMarketBoard } from "../market-board";
import { assertBriefingHasNoAdvice } from "../market-briefing-build";
import { buildMarketBriefingDocx } from "../market-docx";
import { generateMarketBriefing, regenerateBriefingSection } from "../market-generate";
import { BRIEFING_LIMITS, assertRequestWithin } from "../request-limits";
import { enforceGenerativeRouteGuard, spendGuardErrorResult, withGenerativeGuardScope } from "../spend-guard";
import { getTenant } from "../tenant";
import type { HostRequest, HostResult } from "../types";

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

/** `POST /api/v1/market/board` — body: { tickers }; result: MarketBoard. Needs no gateway key. */
export async function handlePostMarketBoard(request: HostRequest): Promise<HostResult> {
  try {
    return jsonOk(await buildMarketBoard(request.body ?? null, {}, request.abortSignal));
  } catch (error) {
    return jsonError(error);
  }
}

/** `POST /api/v1/market` — body: MarketWatchRequest; result: MarketWatchResult. */
export async function handlePostMarket(request: HostRequest): Promise<HostResult> {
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
    return jsonOk(
      await withRunSlot(tenant, () =>
        withGenerativeGuardScope(tenant, "text", () => generateMarketBriefing(tenant, request.body ?? null), {
          reservedMicros: guard.reservedMicros,
        }),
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

/** resolving -> quotes -> technicals -> charts -> news -> macro -> drafting -> verifying -> saving, as job.* SSE events. */
export async function handlePostMarketStream(request: HostRequest): Promise<HostResult> {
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
            () => generateMarketBriefing(tenant, request.body ?? null, emit, abortSignal),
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

/** `POST /api/v1/market/regenerate` — body: { briefing, section, instruction?, model? }; result: { section, guard }. */
export async function handlePostMarketRegen(request: HostRequest): Promise<HostResult> {
  let releaseSpend: (() => void) | undefined;
  try {
    const tenant = await getTenant(request);
    assertRequestWithin(request.body, "Request body", BRIEFING_LIMITS);
    // Every path below reaches the gateway, so a closed gate is a 403 here and not a failed call.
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
          () => regenerateBriefingSection(tenant, request.body ?? null),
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

/** `POST /api/v1/market/docx` — body: { briefing } (or the briefing itself); result: the .docx bytes. */
export async function handlePostMarketDocx(request: HostRequest): Promise<HostResult> {
  try {
    const subject = (request.body as { briefing?: unknown } | null)?.briefing ?? request.body;
    assertRequestWithin(subject, "briefing", BRIEFING_LIMITS);
    const parsed = marketBriefingSchema.safeParse(subject);
    if (!parsed.success) {
      throw new ApiError("invalid_request", "briefing is missing or malformed", 400);
    }
    // The briefing comes from the client: it must pass the advice guard again before anything is rendered.
    assertBriefingHasNoAdvice(parsed.data.sections);
    const { buffer, filename } = await buildMarketBriefingDocx(parsed.data);
    return {
      type: "bytes",
      status: 200,
      bytes: new Uint8Array(buffer),
      contentType: DOCX_MIME,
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
