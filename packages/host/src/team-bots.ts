import {
  ApiError,
  canAdminister,
  canBuild,
  FULL_CHAT_TOOLS,
  productModeLabel,
  TEAM_BOT_CONFIG_KEY,
  TEAM_BOT_ROLE_KEY,
  TEAM_BOT_SLUG_PREFIX,
  teamBotSlug,
  sanitizeTeamBotProposal,
  UNIFIED_AGENT_CONFIG_KEYS,
  type AgentRecord,
  type AgentTemplate,
  type AgentVersionRecord,
  type ProductMode,
  type TeamBotProposal,
  type TeamBotView,
  type TeamRoster,
  type TenantContext,
  type ToolBindingRecord,
  type UnifiedAgentView,
  type UnifiedDelegationAgent,
} from "@agentforge/core";
import { db, DrizzleAgentRepository } from "@agentforge/db";
import { agentService } from "./tenant";
import { defaultSelectableModel, listSelectableModels } from "./selectable-models";
import {
  createUnifiedAgent,
  deleteUnifiedAgent,
  listUnifiedAgentSnapshots,
  withDeskCreateLock,
  type UnifiedAgentSnapshot,
} from "./unified-agents";

/**
 * Delegation targets in the unified model: every live non-default agent on the desk. The `tb-`
 * compatibility helpers below still create and tombstone those rows, but there is no separate bot
 * type at ask time.
 */

const repo = new DrizzleAgentRepository(db);

export type DelegationTarget = {
  readonly kind: "agent";
  readonly agent: UnifiedAgentView;
  readonly row: AgentRecord;
  readonly version: AgentVersionRecord;
  readonly bindings: readonly ToolBindingRecord[];
  readonly template: AgentTemplate | null;
};

export type UnifiedDelegationRoster = {
  readonly agents: readonly UnifiedDelegationAgent[];
};

function targetOf(snapshot: UnifiedAgentSnapshot): DelegationTarget {
  return {
    kind: "agent",
    agent: snapshot.view,
    row: snapshot.row,
    version: snapshot.version,
    bindings: snapshot.bindings,
    template: snapshot.template,
  };
}

function nonDefault(snapshots: readonly UnifiedAgentSnapshot[]): UnifiedAgentSnapshot[] {
  return snapshots.filter((snapshot) => !snapshot.view.isDefault);
}

function byDeterministicNameOrder(tenant: TenantContext) {
  return (left: UnifiedAgentSnapshot, right: UnifiedAgentSnapshot) => {
    const owned = Number(right.row.createdByUserId === tenant.userId) - Number(left.row.createdByUserId === tenant.userId);
    if (owned !== 0) {
      return owned;
    }
    const time = left.row.createdAt.getTime() - right.row.createdAt.getTime();
    return time !== 0 ? time : left.row.id.localeCompare(right.row.id);
  };
}

/** Resolves a delegate handle: exact slug, then exact name, then mode/template shorthand (all case-insensitive). */
export async function resolveDelegatable(tenant: TenantContext, handleOrName: string): Promise<DelegationTarget | null> {
  const asked = handleOrName.trim().toLowerCase();
  if (!asked) {
    return null;
  }
  const candidates = nonDefault(await listUnifiedAgentSnapshots(tenant));
  const bySlug = candidates.find((snapshot) => snapshot.row.slug.toLowerCase() === asked);
  if (bySlug) {
    return targetOf(bySlug);
  }
  const byName = [...candidates]
    .sort(byDeterministicNameOrder(tenant))
    .find((snapshot) => snapshot.row.name.trim().toLowerCase() === asked);
  if (byName) {
    return targetOf(byName);
  }
  const byTemplate = [...candidates]
    .sort(byDeterministicNameOrder(tenant))
    .find((snapshot) => {
      const templateId = snapshot.view.templateId?.toLowerCase();
      return templateId === asked || snapshot.template?.mode === asked || snapshot.template?.id.toLowerCase() === asked;
    });
  return byTemplate ? targetOf(byTemplate) : null;
}

/** The unified roster `delegate` may ask. */
export async function delegationRoster(tenant: TenantContext): Promise<UnifiedDelegationRoster> {
  const agents = nonDefault(await listUnifiedAgentSnapshots(tenant)).map((snapshot) => ({
    id: snapshot.row.id,
    slug: snapshot.row.slug,
    name: snapshot.row.name,
    role: snapshot.view.role,
    templateId: snapshot.view.templateId,
  }));
  return { agents };
}

function projectionMode(snapshot: UnifiedAgentSnapshot): ProductMode | null {
  return snapshot.view.mode ?? snapshot.template?.mode ?? null;
}

/** Legacy `/api/v1/team` projection: built-in modes in catalog order, every other non-default agent as a bot. */
export async function legacyTeamRoster(tenant: TenantContext): Promise<TeamRoster> {
  const snapshots = nonDefault(await listUnifiedAgentSnapshots(tenant));
  const modes = snapshots.flatMap((snapshot) => {
    const mode = projectionMode(snapshot);
    return mode && mode !== "chat" ? [mode] : [];
  });
  const bots = snapshots
    .filter((snapshot) => !projectionMode(snapshot))
    .map((snapshot) => ({
      id: snapshot.row.id,
      slug: snapshot.row.slug,
      name: snapshot.row.name,
      role: snapshot.view.role,
      description: snapshot.row.description,
    }));
  return { modes: [...new Set(modes)], bots };
}

/** One flat prompt sentence. A legacy `{ modes, bots }` argument is accepted for compatibility. */
export function delegationTargetsLine(roster: UnifiedDelegationRoster | TeamRoster): string {
  const agents =
    "agents" in roster
      ? roster.agents.map((agent) => `${agent.name} (${agent.role})`)
      : [
          ...roster.modes.map((mode) => productModeLabel(mode)),
          ...roster.bots.map((bot) => `${bot.name} (${bot.role})`),
        ];
  return agents.length > 0 ? `Agents you may delegate to: ${agents.join(", ")}.` : "";
}

function teamBotRole(version: AgentVersionRecord): string {
  const role = version.config?.[TEAM_BOT_ROLE_KEY];
  return typeof role === "string" ? role : "";
}

/** Compatibility read for the retired team API: live `tb-` rows only. */
export async function listTeamBots(tenant: TenantContext): Promise<TeamBotView[]> {
  return nonDefault(await listUnifiedAgentSnapshots(tenant))
    .filter((snapshot) => snapshot.row.slug.startsWith(TEAM_BOT_SLUG_PREFIX))
    .map((snapshot) => ({
      id: snapshot.row.id,
      slug: snapshot.row.slug,
      name: snapshot.row.name,
      role: teamBotRole(snapshot.version) || snapshot.view.role,
      description: snapshot.row.description,
    }));
}

/** Hires one compatibility team bot as an ordinary unified agent row with a `tb-` handle. */
export async function createTeamBot(tenant: TenantContext, proposal: TeamBotProposal): Promise<TeamBotView> {
  const parsed = sanitizeTeamBotProposal(proposal);
  if (!parsed) {
    throw new ApiError("invalid_request", "A team bot needs a name and a prompt", 400);
  }
  const catalog = listSelectableModels(tenant);
  const model = defaultSelectableModel(catalog, tenant);
  return withDeskCreateLock(tenant, async () => {
    const taken = new Set((await repo.listAgents(tenant.organizationId, tenant.workspaceId)).map((row) => row.slug));
    const base = teamBotSlug(parsed.name);
    let slug = `${TEAM_BOT_SLUG_PREFIX}${base}`;
    for (let suffix = 2; taken.has(slug); suffix += 1) {
      slug = `${TEAM_BOT_SLUG_PREFIX}${base}-${suffix}`;
      if (suffix > 99) {
        throw new ApiError("invalid_request", "No free slug left for this bot name", 400);
      }
    }
    const created = await agentService.create(
      tenant,
      {
        name: parsed.name,
        description: parsed.role,
        systemPrompt: parsed.prompt,
        model,
        inputModalities: ["text", "image"],
        productModes: ["chat"],
        visibility: "workspace",
        config: {
          [TEAM_BOT_CONFIG_KEY]: true,
          [TEAM_BOT_ROLE_KEY]: parsed.role,
          [UNIFIED_AGENT_CONFIG_KEYS.tier]: "daily",
          [UNIFIED_AGENT_CONFIG_KEYS.edited]: false,
        },
      },
      catalog,
    );
    await agentService.publish(tenant, created.agent.id, created.version.id);
    for (const toolKey of FULL_CHAT_TOOLS) {
      await agentService.bindTool(tenant, created.agent.id, created.version.id, toolKey);
    }
    await repo.updateAgent(tenant.organizationId, created.agent.id, { slug, updatedAt: new Date() });
    return { id: created.agent.id, slug, name: parsed.name, role: parsed.role, description: parsed.role };
  });
}

/** Compatibility release: tombstones the unified row and every version while keeping its threads. */
export async function releaseTeamBot(tenant: TenantContext, slugOrName: string): Promise<boolean> {
  if (!canBuild(tenant.role)) {
    throw new ApiError("forbidden", "Builder role required", 403);
  }
  const wanted = slugOrName.trim().toLowerCase();
  const found = (await listUnifiedAgentSnapshots(tenant)).find(
    (snapshot) =>
      snapshot.row.slug.startsWith(TEAM_BOT_SLUG_PREFIX) &&
      (snapshot.row.slug.toLowerCase() === wanted || snapshot.row.name.toLowerCase() === wanted),
  );
  if (!found) {
    return false;
  }
  if (found.row.createdByUserId !== tenant.userId && !canAdminister(tenant.role)) {
    throw new ApiError("forbidden", "Only the creator can edit this agent", 403);
  }
  await deleteUnifiedAgent(tenant, found.row.id);
  return true;
}

const pendingModeHires = new Map<string, Promise<void>>();

/** Used by compatibility hire routes: create one live template copy when none exists. */
export async function ensureTemplateAgentForMode(tenant: TenantContext, mode: ProductMode): Promise<void> {
  if (mode === "chat") {
    return;
  }
  const key = `${tenant.organizationId}:${tenant.workspaceId}:${mode}`;
  const previous = pendingModeHires.get(key) ?? Promise.resolve();
  const work = previous.catch(() => undefined).then(async () => {
    const existing = nonDefault(await listUnifiedAgentSnapshots(tenant)).find(
      (snapshot) => projectionMode(snapshot) === mode,
    );
    if (!existing) {
      await createUnifiedAgent(tenant, { templateId: mode });
    }
  });
  pendingModeHires.set(key, work);
  try {
    await work;
  } finally {
    if (pendingModeHires.get(key) === work) {
      pendingModeHires.delete(key);
    }
  }
}

/** Compatibility release for one built-in mode: tombstone its live template copy. */
export async function deleteTeamModeAgent(tenant: TenantContext, mode: ProductMode): Promise<boolean> {
  const found = nonDefault(await listUnifiedAgentSnapshots(tenant)).find(
    (snapshot) => projectionMode(snapshot) === mode,
  );
  if (!found) {
    return false;
  }
  await deleteUnifiedAgent(tenant, found.row.id);
  return true;
}
