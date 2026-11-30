import { financeBriefSchema } from "@agentforge/core/artifacts";
import { ApiError } from "@agentforge/core";
import type { HostRequest, HostResult } from "../types";
import { jsonError, jsonOk } from "../errors";
import { requireGatewayAllowedFor } from "../gateway-gate";
import { getTenant } from "../tenant";
import { buildFinanceDocx } from "../finance-docx";
import { generateFinanceBrief, regenerateFinanceSection } from "../finance-generate";
import { requireFinanceTask } from "../finance-task";
import { financeTaskParser } from "../finance-tasks/parsers";
import { streamJob } from "../job-stream";
import { assertRequestWithin } from "../request-limits";
import { withRunSlot } from "../run-limits";

function runBody(request: HostRequest): unknown {
  const body = request.body ?? null;
  assertRequestWithin(body, "Request body");
  return body;
}

export async function handlePostFinance(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    // Every path below reaches the gateway, so a closed gate is a 403 here and not a failed call.
    requireGatewayAllowedFor(tenant);
    // `task` is validated before anything reaches the gateway: a task that ships
    // later is a 400 here, not a half-run pipeline.
    const body = runBody(request);
    return await withRunSlot(tenant, async () => {
      requireFinanceTask(body);
      return jsonOk(await generateFinanceBrief(tenant, body, undefined, request.abortSignal));
    });
  } catch (error) {
    return jsonError(error);
  }
}

/** computing -> drafting -> verifying -> saving, as job.* SSE events. */
export async function handlePostFinanceStream(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    // Every path below reaches the gateway, so a closed gate is a 403 here and not a failed call.
    requireGatewayAllowedFor(tenant);
    const body = runBody(request);
    requireFinanceTask(body);
    return streamJob((emit, abortSignal) => generateFinanceBrief(tenant, body, emit, abortSignal), {
      abortSignal: request.abortSignal,
      tenant,
    });
  } catch (error) {
    return jsonError(error);
  }
}

/**
 * Free text → the confirmed input its task asks for. No metrics are computed here.
 *
 * The task picks the parser, so a task worker adds `finance-tasks/parse-<task>.ts` instead of
 * editing a switch here; a task without one still gets the brief's line-item read.
 */
export async function handlePostFinanceParse(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    // Every path below reaches the gateway, so a closed gate is a 403 here and not a failed call.
    requireGatewayAllowedFor(tenant);
    const body = runBody(request);
    return await withRunSlot(tenant, async () => {
      const task = requireFinanceTask(body);
      return jsonOk(await financeTaskParser(task)(tenant, body, request.abortSignal));
    });
  } catch (error) {
    return jsonError(error);
  }
}

export async function handlePostFinanceRegen(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    // Every path below reaches the gateway, so a closed gate is a 403 here and not a failed call.
    requireGatewayAllowedFor(tenant);
    const body = runBody(request);
    return await withRunSlot(tenant, async () => {
      requireFinanceTask(body);
      return jsonOk(await regenerateFinanceSection(tenant, body, request.abortSignal));
    });
  } catch (error) {
    return jsonError(error);
  }
}

/**
 * The original Word export.
 *
 * Deliberately NOT behind `requireGatewayAllowed()`: no path below reaches the gateway, and a
 * closed gate must never stop the owner getting their own figures out of their own machine.
 */
export async function handlePostFinanceDocx(request: HostRequest): Promise<HostResult> {
  try {
    const subject = (request.body as { brief?: unknown } | null)?.brief ?? request.body;
    assertRequestWithin(subject, "brief");
    const parsed = financeBriefSchema.safeParse(subject);
    if (!parsed.success) {
      throw new ApiError("invalid_request", "brief is missing or malformed", 400);
    }
    const { buffer, filename } = await buildFinanceDocx(parsed.data);
    return {
      type: "bytes",
      status: 200,
      bytes: new Uint8Array(buffer),
      contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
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
