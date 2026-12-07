import {
  ApiError,
  canAdminister,
  canBuild,
  isProductMode,
  isServerMode,
  MAX_TEAM_BOTS,
  sanitizeTeamBotProposal,
  teamBotSlug,
  TEAM_BOT_SLUG_PREFIX,
  requireProductModes,
  resolveWorkspaceModes,
  type ProductMode,
  type TenantContext,
} from "@agentforge/core";
import { validateProductModes } from "@agentforge/core/product-modes";
import { sql } from "@agentforge/db";
import type { HostRequest, HostResult } from "../types";
import { jsonError, jsonOk } from "../errors";
import { requireGatewayAllowedFor } from "../gateway-gate";
import { withRunSlot } from "../run-limits";
import { enforceGenerativeRouteGuard, withGenerativeGuardScope } from "../spend-guard";
import { getTenant } from "../tenant";
import {
  createTeamBot,
  deleteTeamModeAgent,
  ensureTemplateAgentForMode,
  legacyTeamRoster,
  listTeamBots,
  releaseTeamBot,
} from "../team-bots";
import { proposeTeam } from "../team-propose";

/**
 * Compatibility team routes. The response keeps the retired `{ modes, bots }` shape, but both are
 * projections of unified desk agents: hiring a mode copies its template, and releasing one tombstones
 * that copy. `workspaces.productModes` remains only the studio/dashboard activation list.
 */

const BRIEF_MAX = 2_000;

function parseStoredModes(raw: string | null | undefined): unknown {
  if (!raw) {
    return null;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Compatibility team hires still activate studios. Unified agent rows are the roster, but this
 * workspace array remains the studio/dashboard activation list and is updated atomically here.
 */
function mutateDeskModesInTx(
  tenant: Pick<TenantContext, "organizationId" | "workspaceId" | "role">,
  computeNext: (current: ProductMode[]) => ProductMode[],
): void {
  const run = sql.transaction(() => {
    const row = sql
      .prepare("SELECT product_modes FROM workspaces WHERE id = ? AND organization_id = ? LIMIT 1")
      .get(tenant.workspaceId, tenant.organizationId) as { product_modes: string | null } | undefined;
    if (!row) {
      return;
    }
    const current = resolveWorkspaceModes(parseStoredModes(row.product_modes));
    const next = computeNext(current);
    if (next.join(",") === current.join(",")) {
      return;
    }
    if (isServerMode() && !canAdminister(tenant.role)) {
      throw new ApiError("forbidden", "Only an owner or an admin can change this.", 403);
    }
    sql
      .prepare("UPDATE workspaces SET product_modes = ? WHERE id = ? AND organization_id = ?")
      .run(JSON.stringify(next), tenant.workspaceId, tenant.organizationId);
  });
  run.immediate();
}

export async function handleGetTeam(request: HostRequest): Promise<HostResult> {
  try {
    return jsonOk(await legacyTeamRoster(await getTenant(request)));
  } catch (error) {
    return jsonError(error);
  }
}

export async function handlePostTeamPropose(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    if (!canBuild(tenant.role)) {
      throw new ApiError("forbidden", "Builder role required", 403);
    }
    const body = (request.body ?? {}) as { brief?: unknown };
    const brief = typeof body.brief === "string" ? body.brief.trim() : "";
    if (!brief || brief.length > BRIEF_MAX) {
      return jsonOk({ error: { code: "invalid_request", message: "A brief of 1 to 2000 characters is required" } }, 400);
    }
    requireGatewayAllowedFor(tenant);
    const guard = enforceGenerativeRouteGuard(request, tenant, { bucket: "text" });
    if (!guard.ok) {
      return guard.response;
    }
    try {
      return await withRunSlot(tenant, async () =>
        jsonOk(
          await withGenerativeGuardScope(tenant, "text", () => proposeTeam(tenant, brief), {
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

export async function handlePostTeamHire(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    const body = (request.body ?? {}) as { modes?: unknown; bots?: unknown };

    if (body.modes !== undefined) {
      const checked = validateProductModes(body.modes);
      if (!checked.ok) {
        throw new ApiError("invalid_request", `Unknown product mode(s): ${checked.invalid.join(", ")}`, 400);
      }
      if (checked.modes.length > 0 && isServerMode() && !canAdminister(tenant.role)) {
        throw new ApiError("forbidden", "Only an owner or an admin can change this.", 403);
      }
      for (const mode of checked.modes) {
        await ensureTemplateAgentForMode(tenant, mode);
      }
      if (checked.modes.length > 0) {
        mutateDeskModesInTx(tenant, (current) => requireProductModes([...current, ...checked.modes]));
      }
    }

    const proposals = Array.isArray(body.bots) ? body.bots : [];
    const parsed = proposals
      .map((proposal) => sanitizeTeamBotProposal(proposal))
      .filter((proposal) => proposal !== null);
    if (parsed.length > 0) {
      const existing = await listTeamBots(tenant);
      const takenSlugs = new Set(existing.map((bot) => bot.slug));
      const remaining = Math.max(0, MAX_TEAM_BOTS - existing.length);
      let hired = 0;
      for (const proposal of parsed) {
        if (hired >= remaining) {
          break;
        }
        if (takenSlugs.has(`${TEAM_BOT_SLUG_PREFIX}${teamBotSlug(proposal.name)}`)) {
          continue;
        }
        const bot = await createTeamBot(tenant, proposal);
        takenSlugs.add(bot.slug);
        hired += 1;
      }
    }

    return jsonOk(await legacyTeamRoster(tenant));
  } catch (error) {
    return jsonError(error);
  }
}

export async function handlePostTeamRelease(request: HostRequest): Promise<HostResult> {
  try {
    const tenant = await getTenant(request);
    const body = (request.body ?? {}) as { mode?: unknown; bot?: unknown };
    const mode = typeof body.mode === "string" ? body.mode.trim() : "";
    const bot = typeof body.bot === "string" ? body.bot.trim() : "";

    if (mode) {
      if (isServerMode() && !canAdminister(tenant.role)) {
        throw new ApiError("forbidden", "Only an owner or an admin can change this.", 403);
      }
      if (!isProductMode(mode)) {
        throw new ApiError("invalid_request", "Unknown mode", 400);
      }
      if (mode === "chat") {
        throw new ApiError("invalid_request", "The generalist agent cannot be released", 400);
      }
      if (!(await deleteTeamModeAgent(tenant, mode))) {
        throw new ApiError("not_found", "No live agent for that mode", 404);
      }
      mutateDeskModesInTx(tenant, (current) => current.filter((entry) => entry !== mode));
    } else if (bot) {
      const released = await releaseTeamBot(tenant, bot);
      if (!released) {
        throw new ApiError("not_found", "No live team bot by that name", 404);
      }
    } else {
      throw new ApiError("invalid_request", "Name a mode or a bot to release", 400);
    }

    return jsonOk(await legacyTeamRoster(tenant));
  } catch (error) {
    return jsonError(error);
  }
}
