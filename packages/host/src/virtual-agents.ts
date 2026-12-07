import { db, DrizzleAgentRepository, listLocalWorkspaces } from "@agentforge/db";
import {
  DEFAULT_CHAT_MODALITIES,
  DEFAULT_CHAT_MODEL,
  DELEGATE_TOOL_KEY,
  FULL_CHAT_BUDGET,
  FULL_CHAT_TOOLS,
  GENERALIST_EXTRA_TOOLS,
  GENERALIST_WORKER_TOOLS,
  UNIFIED_AGENT_CONFIG_KEYS,
  VIRTUAL_AGENTS,
  buildUnifiedAgentClosing,
  clampAgentTools,
  isAgentModelTier,
  isArchivedVersionConfig,
  isDefaultChatAgent,
  templateIdFromConfig,
  productModeLabel,
  resolveWorkspaceModes,
  virtualAgentBySlug,
  virtualAgentFor,
  virtualAgentsForDesk,
  type AgentRecord,
  type AgentVersionRecord,
  type ProductMode,
  type RunBudget,
  type TenantContext,
  type AgentModelTier,
  type ToolBindingRecord,
  type VirtualAgent,
} from "@agentforge/core";
import { getAgentTemplate } from "./agent-templates";
import { agentService } from "./tenant";
import { migrateDeskToUnifiedAgents } from "./unified-agents-migration";

/**
 * Virtual agents on the host (tester code, `docs/internal/chat-first-plan.md` track B).
 *
 * Every mode agent on a desk owns one agent row there, slug `va-<mode>`, so its threads are
 * its own and the thread list can be asked for by agent. Unified rows run their stored editable
 * prompt; `runPolicyFor` still owns the tool ceiling, the budget and the identity closing, so
 * nothing stored on a desk can widen what an agent may do.
 */

const repo = new DrizzleAgentRepository(db);

/** One ensure at a time per desk, person and agent: two first requests must not insert two rows. */
const pending = new Map<string, Promise<AgentRecord>>();

function rowVisibleTo(row: AgentRecord, tenant: TenantContext): boolean {
  return row.visibility === "workspace" || row.createdByUserId === tenant.userId;
}

async function insertVirtualAgentRow(tenant: TenantContext, agent: VirtualAgent): Promise<AgentRecord> {
  const existing = (await repo.listAgents(tenant.organizationId, tenant.workspaceId)).find(
    (row) => row.slug === agent.slug && rowVisibleTo(row, tenant),
  );
  if (existing) {
    return existing;
  }
  const timestamp = new Date();
  const agentId = crypto.randomUUID();
  const versionId = crypto.randomUUID();
  const row: AgentRecord = {
    id: agentId,
    organizationId: tenant.organizationId,
    workspaceId: tenant.workspaceId,
    name: productModeLabel(agent.id),
    slug: agent.slug,
    description: "",
    visibility: "workspace",
    createdByUserId: tenant.userId,
    currentVersionId: versionId,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  const version: AgentVersionRecord = {
    id: versionId,
    agentId,
    organizationId: tenant.organizationId,
    version: 1,
    // A copy for anyone reading the row. A run takes the prompt from the registry.
    systemPrompt: agent.prompt,
    model: DEFAULT_CHAT_MODEL,
    // What Chat takes. A run reads this from the registry too, so an older row made with less still works.
    inputModalities: [...DEFAULT_CHAT_MODALITIES],
    // `chat`, not the agent's own mode: a job mode reads other agents' `productModes` for its
    // generation defaults, and this row must never be read as one of those.
    productModes: ["chat"],
    config: {
      virtualAgent: agent.id,
      ...(getAgentTemplate(agent.id)
        ? {
            template: agent.id,
            templateHash: getAgentTemplate(agent.id)?.versionHash,
            role: getAgentTemplate(agent.id)?.role,
            tier: getAgentTemplate(agent.id)?.recommendedModel,
            edited: false,
          }
        : {}),
    },
    createdAt: timestamp,
  };
  await repo.insertAgent(row);
  await repo.insertVersion(version);
  for (const toolKey of FULL_CHAT_TOOLS) {
    await repo.insertBinding({
      id: crypto.randomUUID(),
      agentVersionId: versionId,
      organizationId: tenant.organizationId,
      toolKey,
      config: {},
      enabled: true,
    });
  }
  return row;
}

/** The agent row that owns this virtual agent's threads on the tenant's desk, created on first use. */
export async function ensureVirtualAgentRow(tenant: TenantContext, agent: VirtualAgent): Promise<AgentRecord> {
  if (agent.generalist) {
    return (await agentService.ensureDefaultChat(tenant)).agent;
  }
  const key = `${tenant.organizationId}:${tenant.workspaceId}:${tenant.userId}:${agent.slug}`;
  const running = pending.get(key);
  if (running) {
    return running;
  }
  const work = insertVirtualAgentRow(tenant, agent).finally(() => pending.delete(key));
  pending.set(key, work);
  return work;
}

async function deskModes(tenant: TenantContext): Promise<ProductMode[]> {
  const rows = await listLocalWorkspaces(db, tenant.organizationId);
  const desk = rows.find((row) => row.id === tenant.workspaceId);
  // A legacy null mode list means "no explicit hires" for agent rows. Studios still apply their
  // own fallback; the unified migration must never materialize thirteen unrequested agents here.
  if (!Array.isArray(desk?.productModes)) {
    return ["chat"];
  }
  return resolveWorkspaceModes(desk.productModes);
}

/** The agents on the caller's desk: the generalist, then the desk's own modes. What a member may bring into a Workspace. */
export async function virtualAgentsOnDesk(tenant: TenantContext): Promise<readonly VirtualAgent[]> {
  return virtualAgentsForDesk(await deskModes(tenant));
}

export type VirtualAgentView = {
  readonly id: ProductMode;
  readonly generalist: boolean;
  readonly conversation: VirtualAgent["conversation"];
  /** The row that owns its threads. Null only for an agent the desk has not hired. */
  readonly agentId: string | null;
  readonly loop: VirtualAgent["loop"];
  readonly tools: readonly string[];
  readonly budget: { readonly maxSteps: number; readonly maxToolCalls: number };
  readonly repairRounds: number;
  readonly skills: VirtualAgent["skills"];
};

function viewOf(agent: VirtualAgent, agentId: string | null): VirtualAgentView {
  return {
    id: agent.id,
    generalist: agent.generalist,
    conversation: agent.conversation,
    agentId,
    loop: agent.loop,
    tools: agent.tools,
    budget: { maxSteps: agent.budget.maxSteps, maxToolCalls: agent.budget.maxToolCalls },
    repairRounds: agent.repairRounds,
    skills: agent.skills,
  };
}

export type VirtualAgentCatalog = {
  /** On the desk: the generalist, then the desk's own modes. */
  readonly agents: VirtualAgentView[];
  /** Every other agent in the registry, which the desk could hire. No row is made for these. */
  readonly available: VirtualAgentView[];
};

async function modeRowStatus(
  tenant: TenantContext,
  mode: ProductMode,
): Promise<{ live: AgentRecord | null; hasArchived: boolean; hasPrivateOther: boolean }> {
  const rows = await repo.listAgents(tenant.organizationId, tenant.workspaceId);
  let live: AgentRecord | null = null;
  let hasArchived = false;
  let hasPrivateOther = false;
  for (const row of rows) {
    const versions = await repo.listVersions(tenant.organizationId, row.id);
    const matchesSlug = row.slug === `va-${mode}`;
    const matchesTemplate = versions.some(
      (version) => templateIdFromConfig(version.config, row.slug) === mode,
    );
    if (!matchesSlug && !matchesTemplate) {
      continue;
    }
    const isArchived = versions.some((version) => isArchivedVersionConfig(version.config));
    if (isArchived) {
      hasArchived = true;
      continue;
    }
    if (rowVisibleTo(row, tenant)) {
      const candidateRank =
        (row.slug === `va-${mode}` ? 2 : 0) + (row.createdByUserId === tenant.userId ? 1 : 0);
      const liveRank = live
        ? (live.slug === `va-${mode}` ? 2 : 0) + (live.createdByUserId === tenant.userId ? 1 : 0)
        : -1;
      if (!live || candidateRank > liveRank) {
        live = row;
      }
    } else {
      hasPrivateOther = true;
    }
  }
  return { live, hasArchived, hasPrivateOther };
}

/**
 * The desk's agents as the renderer draws them, and the ones it could still hire. No prompt: it is
 * the host's, and the screen has no use for it. Never resurrects a deleted template agent, returns
 * a tombstoned row as live, or exposes another user's private agent ID.
 */
export async function listVirtualAgents(tenant: TenantContext): Promise<VirtualAgentCatalog> {
  await migrateDeskToUnifiedAgents(tenant);
  const onDesk = virtualAgentsForDesk(await deskModes(tenant));
  const agents: VirtualAgentView[] = [];
  const hired = new Set<ProductMode>();
  for (const agent of onDesk) {
    if (agent.generalist) {
      const row = await ensureVirtualAgentRow(tenant, agent);
      agents.push(viewOf(agent, row.id));
      hired.add(agent.id);
      continue;
    }
    const status = await modeRowStatus(tenant, agent.id);
    if (status.live) {
      agents.push(viewOf(agent, status.live.id));
      hired.add(agent.id);
    } else if (!status.hasArchived && !status.hasPrivateOther) {
      const row = await ensureVirtualAgentRow(tenant, agent);
      agents.push(viewOf(agent, row.id));
      hired.add(agent.id);
    }
  }
  const available = VIRTUAL_AGENTS.filter((agent) => !hired.has(agent.id)).map((agent) => viewOf(agent, null));
  return { agents, available };
}

/**
 * The default agent's bindings plus one for each worker it may run from its own chat and for `delegate`
 * (`GENERALIST_EXTRA_TOOLS`). Made here, like a mode agent's, so no desk needs a stored row for a
 * worker and none can be switched off by editing one. A key the desk already binds is left as it is.
 */
export function withGeneralistWorkers(bindings: ToolBindingRecord[]): ToolBindingRecord[] {
  const have = new Set(bindings.map((binding) => binding.toolKey));
  const added: ToolBindingRecord[] = GENERALIST_EXTRA_TOOLS.filter((toolKey) => !have.has(toolKey)).map(
    (toolKey) => ({
      id: `virtual-chat-${toolKey}`,
      agentVersionId: bindings[0]?.agentVersionId ?? "",
      organizationId: bindings[0]?.organizationId ?? "",
      toolKey,
      config: {},
      enabled: true,
    }),
  );
  return added.length === 0 ? bindings : [...bindings, ...added];
}

/**
 * An agent the desk has hired, with the row that owns its threads, or null when the desk has not hired
 * it (or it is the generalist). The asked agent of a delegation has to be one the owner can open from
 * the rail, because the task is kept there as a conversation of its own.
 */
export async function hiredAgentRow(
  tenant: TenantContext,
  mode: ProductMode,
): Promise<{ readonly agent: VirtualAgent; readonly row: AgentRecord } | null> {
  const agent = virtualAgentsForDesk(await deskModes(tenant)).find((entry) => entry.id === mode && !entry.generalist);
  return agent ? { agent, row: await ensureVirtualAgentRow(tenant, agent) } : null;
}

/** The modes of the agents on this desk other than the generalist, in catalog order. */
export async function hiredAgentModes(tenant: TenantContext): Promise<ProductMode[]> {
  return virtualAgentsForDesk(await deskModes(tenant))
    .filter((agent) => !agent.generalist)
    .map((agent) => agent.id);
}

export type VirtualAgentRunPolicy = {
  readonly agent: VirtualAgent;
  readonly systemPrompt: string;
  /** Goes after everything the run appends to the prompt (the Soul block, retrieved knowledge). */
  readonly closingPrompt: string;
  readonly bindings: ToolBindingRecord[];
  readonly budget: RunBudget;
  readonly preferredTier?: AgentModelTier;
  readonly longRunningTools: boolean;
};

/** True when a row belongs to the unified agent model (default chat, template copy, team bot, or unified custom agent). */
export function isUnifiedAgentShape(
  agent: Pick<AgentRecord, "slug">,
  config: Record<string, unknown> | undefined | null,
): boolean {
  if (isDefaultChatAgent(agent)) {
    return true;
  }
  const cfg = config ?? {};
  return (
    typeof cfg[UNIFIED_AGENT_CONFIG_KEYS.template] === "string" ||
    agent.slug.startsWith("va-") ||
    agent.slug.startsWith("tb-") ||
    cfg[UNIFIED_AGENT_CONFIG_KEYS.role] !== undefined ||
    cfg[UNIFIED_AGENT_CONFIG_KEYS.tier] !== undefined ||
    cfg[UNIFIED_AGENT_CONFIG_KEYS.edited] !== undefined ||
    cfg[UNIFIED_AGENT_CONFIG_KEYS.teamBot] !== undefined
  );
}

/**
 * What a run of a unified agent's conversation is allowed, or null for the default chat path and
 * for legacy custom rows outside the unified shape. Effective bindings are clamped back through
 * core's ceiling, so a binding row added by hand narrows but never widens the agent.
 */
export function runPolicyFor(
  published: {
    agent: Pick<AgentRecord, "slug"> & Partial<Pick<AgentRecord, "name">>;
    version: Pick<AgentVersionRecord, "id" | "organizationId"> &
      Partial<Pick<AgentVersionRecord, "systemPrompt" | "config">>;
    bindings?: readonly ToolBindingRecord[];
  },
): VirtualAgentRunPolicy | null {
  const registryAgent = virtualAgentBySlug(published.agent.slug);
  if (registryAgent?.generalist || published.agent.slug === "quick-chat") {
    return null;
  }
  const config = published.version.config ?? {};
  const configuredTemplate = config[UNIFIED_AGENT_CONFIG_KEYS.template];
  if (!isUnifiedAgentShape(published.agent, config)) {
    return null;
  }

  const templateId = templateIdFromConfig(config, published.agent.slug);
  const template = templateId ? (getAgentTemplate(templateId) ?? undefined) : undefined;
  const legacyVirtual = published.agent.slug.startsWith("va-") && typeof configuredTemplate !== "string";
  const legacyUneditedVirtual = published.agent.slug.startsWith("va-") && config[UNIFIED_AGENT_CONFIG_KEYS.edited] !== true;
  const baseAgent = registryAgent && !registryAgent.generalist ? registryAgent : virtualAgentFor(template?.mode ?? "chat");
  const enabledKeys = (published.bindings ?? [])
    .filter((binding) => binding.enabled)
    .map((binding) => binding.toolKey);
  const toolKeys =
    (published.bindings?.length ?? 0) > 0
      ? clampAgentTools(enabledKeys, template)
      : legacyUneditedVirtual
        ? [...FULL_CHAT_TOOLS]
        : clampAgentTools([], template);
  const bindings = toolKeys.map((toolKey) => ({
    id: `unified-${published.agent.slug}-${toolKey}`,
    agentVersionId: published.version.id,
    organizationId: published.version.organizationId,
    toolKey,
    config: {},
    enabled: true,
  }));
  const systemPrompt = legacyVirtual
    ? baseAgent.prompt
    : (published.version.systemPrompt ?? baseAgent.prompt);
  const tierValue = config[UNIFIED_AGENT_CONFIG_KEYS.tier];
  return {
    agent: { ...baseAgent, prompt: systemPrompt },
    systemPrompt,
    closingPrompt: legacyVirtual
      ? baseAgent.closing
      : buildUnifiedAgentClosing(published.agent.name ?? baseAgent.id),
    bindings,
    budget: FULL_CHAT_BUDGET,
    ...(isAgentModelTier(tierValue) ? { preferredTier: tierValue } : {}),
    longRunningTools: toolKeys.some(
      (toolKey) =>
        GENERALIST_WORKER_TOOLS.includes(toolKey) || toolKey === DELEGATE_TOOL_KEY || toolKey === "video_generate",
    ),
  };
}
