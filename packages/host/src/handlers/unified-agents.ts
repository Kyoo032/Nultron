import {
  ApiError,
  canBuild,
  UNIFIED_AGENT_NAME_MAX,
  UNIFIED_AGENT_PROMPT_MAX,
  UNIFIED_AGENT_ROLE_MAX,
  type CreateUnifiedAgentInput,
  type InstallAgentsInput,
  type PatchUnifiedAgentInput,
} from "@agentforge/core";
import type { HostRequest, HostResult } from "../types";
import { jsonError, jsonOk } from "../errors";
import { getTenant } from "../tenant";
import { requireGatewayAllowedFor } from "../gateway-gate";
import { withRunSlot } from "../run-limits";
import { enforceGenerativeRouteGuard, withGenerativeGuardScope } from "../spend-guard";
import {
  createUnifiedAgent,
  deleteUnifiedAgent,
  getUnifiedAgent,
  installUnifiedAgents,
  listUnifiedAgents,
  patchUnifiedAgent,
} from "../unified-agents";
import { proposeUnifiedAgents } from "../team-propose";

function body(request: HostRequest): Record<string, unknown> {
  return request.body && typeof request.body === "object" && !Array.isArray(request.body)
    ? (request.body as Record<string, unknown>)
    : {};
}

function optionalText(record: Record<string, unknown>, key: string, max: number): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value.trim().slice(0, max) : undefined;
}

function optionalStringArray(record: Record<string, unknown>, key: string): string[] | undefined {
  const value = record[key];
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : undefined;
}

function createInput(request: HostRequest): CreateUnifiedAgentInput {
  const record = body(request);
  const common = {
    name: optionalText(record, "name", UNIFIED_AGENT_NAME_MAX),
    role: optionalText(record, "role", UNIFIED_AGENT_ROLE_MAX),
    prompt: optionalText(record, "prompt", UNIFIED_AGENT_PROMPT_MAX),
    description: optionalText(record, "description", 240),
    tier: record.tier as never,
    toolKeys: optionalStringArray(record, "toolKeys"),
  };
  return (typeof record.templateId === "string" && record.templateId.trim()
    ? { ...common, templateId: record.templateId.trim() }
    : common) as CreateUnifiedAgentInput;
}

function patchInput(request: HostRequest): PatchUnifiedAgentInput {
  const record = body(request);
  return {
    name: optionalText(record, "name", UNIFIED_AGENT_NAME_MAX),
    role: optionalText(record, "role", UNIFIED_AGENT_ROLE_MAX),
    prompt: optionalText(record, "prompt", UNIFIED_AGENT_PROMPT_MAX),
    tier: record.tier as never,
    toolKeys: optionalStringArray(record, "toolKeys"),
    resetToTemplate: record.resetToTemplate === true,
    acknowledgeTemplateUpdate: record.acknowledgeTemplateUpdate === true,
  } as PatchUnifiedAgentInput;
}

export async function handleListUnifiedAgents(request: HostRequest): Promise<HostResult> {
  try {
    return jsonOk(await listUnifiedAgents(await getTenant(request)));
  } catch (error) {
    return jsonError(error);
  }
}

export async function handleGetUnifiedAgent(request: HostRequest): Promise<HostResult> {
  try {
    return jsonOk(await getUnifiedAgent(await getTenant(request), request.params.agentId ?? ""));
  } catch (error) {
    return jsonError(error);
  }
}

export async function handleCreateUnifiedAgent(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    return jsonOk({ agent: await createUnifiedAgent(tenant, createInput(request)) }, 201);
  } catch (error) {
    return jsonError(error);
  }
}

export async function handlePatchUnifiedAgent(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    return jsonOk({ agent: await patchUnifiedAgent(tenant, request.params.agentId ?? "", patchInput(request)) });
  } catch (error) {
    return jsonError(error);
  }
}

export async function handleDeleteUnifiedAgent(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    await deleteUnifiedAgent(tenant, request.params.agentId ?? "");
    return jsonOk({ ok: true });
  } catch (error) {
    return jsonError(error);
  }
}

const BRIEF_MAX = 2_000;

/**
 * Agent drafting is a real model call. Validate builder authorization and the brief before
 * consuming SEC-05 RPM quota or an SR-138 run slot; nested admission inside the service dedupes
 * against this scope.
 */
export async function handleProposeUnifiedAgents(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    if (!canBuild(tenant.role)) {
      throw new ApiError("forbidden", "Builder role required", 403);
    }
    const rawBrief = body(request).brief;
    const brief = typeof rawBrief === "string" ? rawBrief.trim() : "";
    if (!brief || brief.length > BRIEF_MAX) {
      throw new ApiError("invalid_request", "A brief of 1 to 2000 characters is required", 400);
    }
    requireGatewayAllowedFor(tenant);
    const guard = enforceGenerativeRouteGuard(request, tenant, { bucket: "text" });
    if (!guard.ok) {
      return guard.response;
    }
    try {
      return await withRunSlot(tenant, async () =>
        jsonOk(
          await withGenerativeGuardScope(tenant, "text", () => proposeUnifiedAgents(tenant, brief), {
            reservedMicros: guard.reservedMicros,
          }),
        ),
      );
    } finally {
      guard.release();
    }
  } catch (error) {
    return jsonError(error);
  }
}

export async function handleInstallUnifiedAgents(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    const input = { drafts: Array.isArray(body(request).drafts) ? body(request).drafts : [] } as InstallAgentsInput;
    return jsonOk(await installUnifiedAgents(tenant, input));
  } catch (error) {
    return jsonError(error);
  }
}
