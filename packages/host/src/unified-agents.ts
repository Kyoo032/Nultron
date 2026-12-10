import {
  ApiError,
  canAdminister,
  canBuild,
  clampAgentTools,
  DEFAULT_CHAT_SLUG,
  applyCuration,
  FULL_CHAT_TOOLS,
  getChatModel,
  isAgentModelTier,
  isArchivedVersionConfig,
  isDefaultChatAgent,
  isProductMode,
  MAX_INSTALL_DRAFTS,
  normalizeAgentTier,
  provenanceFromConfig,
  sanitizeProposedAgentDraft,
  templateIdFromConfig,
  UNIFIED_AGENT_CONFIG_KEYS,
  UNIFIED_AGENT_NAME_MAX,
  UNIFIED_AGENT_PROMPT_MAX,
  UNIFIED_AGENT_ROLE_MAX,
  unifiedAgentSlug,
  virtualAgentFor,
  type AgentModelTier,
  type AgentRecord,
  type AgentTemplate,
  type AgentVersionRecord,
  type CreateUnifiedAgentInput,
  type InstallAgentsInput,
  type InstallAgentsResponse,
  type PatchUnifiedAgentInput,
  type ProposedAgentDraft,
  type TenantContext,
  type ToolBindingRecord,
  type UnifiedAgentView,
  type UnifiedAgentsListResponse,
} from "@agentforge/core";
import { db, DrizzleAgentRepository } from "@agentforge/db";
import { getAgentTemplate, listAgentTemplates } from "./agent-templates";
import { emailStore } from "./channels/email/db";
import { agentService } from "./tenant";
import { tenantAllowedModelIds } from "./model-allowlist-store";
import { defaultSelectableModel, listSelectableModels } from "./selectable-models";
import { chooseTierRun } from "./tier-resolve";
import { migrateDeskToUnifiedAgents } from "./unified-agents-migration";
import { isUnifiedAgentShape } from "./virtual-agents";

const repo = new DrizzleAgentRepository(db);
const GENERIC_AGENT_ROLE = "Custom desk agent";
const createLocks = new Map<string, Promise<unknown>>();

export async function withDeskCreateLock<T>(tenant: TenantContext, work: () => Promise<T>): Promise<T> {
  const key = `${tenant.organizationId}:${tenant.workspaceId}`;
  const previous = createLocks.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(work);
  createLocks.set(key, next);
  try {
    return await next;
  } finally {
    if (createLocks.get(key) === next) {
      createLocks.delete(key);
    }
  }
}

export type UnifiedAgentSnapshot = {
  readonly row: AgentRecord;
  readonly version: AgentVersionRecord;
  readonly versions: readonly AgentVersionRecord[];
  readonly bindings: readonly ToolBindingRecord[];
  readonly template: AgentTemplate | null;
  readonly view: UnifiedAgentView;
};

function textOf(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function iso(date: Date): string {
  return date instanceof Date ? date.toISOString() : new Date(date).toISOString();
}

function configString(config: Record<string, unknown>, key: string): string | null {
  const value = config[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function agentVersionsArchived(versions: readonly AgentVersionRecord[]): boolean {
  return versions.some((version) => isArchivedVersionConfig(version.config));
}

function visibleOnDesk(row: AgentRecord, tenant: TenantContext): boolean {
  return row.visibility === "workspace" || row.createdByUserId === tenant.userId;
}

function mutableBy(row: AgentRecord, tenant: TenantContext): boolean {
  return canBuild(tenant.role) && (row.createdByUserId === tenant.userId || canAdminister(tenant.role));
}

function templateFor(row: AgentRecord, version: AgentVersionRecord): AgentTemplate | null {
  const id = templateIdFromConfig(version.config, row.slug);
  return id ? (getAgentTemplate(id) ?? null) : null;
}

function viewOf(
  tenant: TenantContext,
  row: AgentRecord,
  version: AgentVersionRecord,
  bindings: readonly ToolBindingRecord[],
  template: AgentTemplate | null,
): UnifiedAgentView {
  const isDefault = isDefaultChatAgent(row);
  const fallback = virtualAgentFor("chat");
  const templateId = templateIdFromConfig(version.config, row.slug);
  const storedHash = configString(version.config, UNIFIED_AGENT_CONFIG_KEYS.templateHash);
  const enabledKeys = bindings.filter((binding) => binding.enabled).map((binding) => binding.toolKey);
  const toolKeys = isDefault
    ? [...FULL_CHAT_TOOLS]
    : clampAgentTools(enabledKeys, template ?? undefined);
  const role =
    configString(version.config, UNIFIED_AGENT_CONFIG_KEYS.role) ??
    template?.role ??
    (isDefault ? "General assistant" : row.description || GENERIC_AGENT_ROLE);
  const tier = normalizeAgentTier(
    version.config?.[UNIFIED_AGENT_CONFIG_KEYS.tier],
    template?.recommendedModel ?? "daily",
  );
  const canChange = !isDefault && mutableBy(row, tenant);
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    role,
    prompt: version.systemPrompt,
    tier,
    model: version.model,
    toolKeys,
    requiredTools: template?.worker ? [template.worker] : [],
    worker: template?.worker ?? null,
    conversation: template?.conversation ?? fallback.conversation,
    loop: template?.loop ?? fallback.loop,
    skills: template?.skills ?? fallback.skills,
    repairRounds: template?.repairRounds ?? fallback.repairRounds,
    budget: template?.budget ?? { maxSteps: fallback.budget.maxSteps, maxToolCalls: fallback.budget.maxToolCalls },
    templateId,
    templateLabel: template?.label ?? null,
    templateHash: storedHash,
    templateUpdated: Boolean(template && storedHash && storedHash !== template.versionHash),
    mode: template?.mode ?? null,
    provenance: provenanceFromConfig(isDefault, version.config, row.slug),
    isDefault,
    edited: version.config?.[UNIFIED_AGENT_CONFIG_KEYS.edited] === true,
    createdByUserId: row.createdByUserId,
    canEdit: canChange,
    canDelete: canChange,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

async function snapshotOf(
  tenant: TenantContext,
  row: AgentRecord,
): Promise<UnifiedAgentSnapshot | null> {
  if (!row.currentVersionId) {
    return null;
  }
  const versions = await repo.listVersions(tenant.organizationId, row.id);
  if (agentVersionsArchived(versions)) {
    return null;
  }
  const version = versions.find((entry) => entry.id === row.currentVersionId) ?? null;
  if (!version || isArchivedVersionConfig(version.config) || !isUnifiedAgentShape(row, version.config)) {
    return null;
  }
  const bindings = await repo.listBindings(tenant.organizationId, version.id);
  const template = templateFor(row, version);
  return {
    row,
    version,
    versions,
    bindings,
    template,
    view: viewOf(tenant, row, version, bindings, template),
  };
}

/**
 * The live unified agents visible to this person on the desk, default chat first. Migration and the
 * default-row ensure run here so every reader (the API, delegation, compatibility routes) sees the
 * same desk model.
 */
export async function listUnifiedAgentSnapshots(tenant: TenantContext): Promise<UnifiedAgentSnapshot[]> {
  await migrateDeskToUnifiedAgents(tenant);
  await agentService.ensureDefaultChat(tenant);
  const rows = await repo.listAgents(tenant.organizationId, tenant.workspaceId);
  const visible = rows.filter((row) => visibleOnDesk(row, tenant));
  const snapshots: UnifiedAgentSnapshot[] = [];
  for (const row of visible) {
    const snapshot = await snapshotOf(tenant, row);
    if (snapshot) {
      snapshots.push(snapshot);
    }
  }
  return snapshots.sort((left, right) => {
    const defaultOrder = Number(isDefaultChatAgent(right.row)) - Number(isDefaultChatAgent(left.row));
    if (defaultOrder !== 0) {
      return defaultOrder;
    }
    const time = left.row.createdAt.getTime() - right.row.createdAt.getTime();
    return time !== 0 ? time : left.row.id.localeCompare(right.row.id);
  });
}

export async function listUnifiedAgents(tenant: TenantContext): Promise<UnifiedAgentsListResponse> {
  const snapshots = await listUnifiedAgentSnapshots(tenant);
  return {
    agents: snapshots.map((snapshot) => snapshot.view),
    templates: listAgentTemplates(),
    toolCeiling: FULL_CHAT_TOOLS,
  };
}

export async function resolveUnifiedAgentSnapshot(
  tenant: TenantContext,
  idOrSlug: string,
): Promise<UnifiedAgentSnapshot | null> {
  const wanted = idOrSlug.trim().toLowerCase();
  if (!wanted) {
    return null;
  }
  const snapshots = await listUnifiedAgentSnapshots(tenant);
  return (
    snapshots.find((snapshot) => snapshot.row.id === idOrSlug) ??
    snapshots.find((snapshot) => snapshot.row.slug.toLowerCase() === wanted) ??
    null
  );
}

export async function getUnifiedAgent(
  tenant: TenantContext,
  idOrSlug: string,
): Promise<{ agent: UnifiedAgentView; template: AgentTemplate | null }> {
  const snapshot = await resolveUnifiedAgentSnapshot(tenant, idOrSlug);
  if (!snapshot) {
    throw new ApiError("not_found", "Agent not found", 404);
  }
  return { agent: snapshot.view, template: snapshot.template };
}

/**
 * The catalog an agent revision is validated against, matching the one `create` selects from.
 * A desk whose catalog is empty still gets the built-in fallback `modelForTier` would name, so a
 * rename or reset does not fail with `unknown_model`. An active allowlist that permits no chat model
 * is a policy, not a missing list: nothing is added outside it.
 */
function revisionModelCatalog(tenant: TenantContext): ReturnType<typeof listSelectableModels> {
  const catalog = listSelectableModels(tenant);
  if (catalog.length > 0 || tenantAllowedModelIds(tenant)) {
    return catalog;
  }
  const fallback = getChatModel(defaultSelectableModel(catalog, tenant));
  return fallback ? applyCuration([fallback]) : catalog;
}

function modelForTier(tenant: TenantContext, tier: AgentModelTier): string {
  const catalog = listSelectableModels(tenant);
  try {
    const resolved = chooseTierRun({ tier: tier === "fastest" ? "daily" : tier }, "text", catalog, tenant);
    if (resolved) {
      return resolved.model;
    }
  } catch {
    // A preferred tier with no live candidate must not make an otherwise valid agent impossible to save.
  }
  return defaultSelectableModel(catalog, tenant);
}

async function uniqueDeskSlug(tenant: TenantContext, name: string): Promise<string> {
  const rows = await repo.listAgents(tenant.organizationId, tenant.workspaceId);
  const taken = new Set(rows.map((row) => row.slug.toLowerCase()));
  const base = unifiedAgentSlug(name);
  let slug = base;
  for (let suffix = 2; taken.has(slug.toLowerCase()); suffix += 1) {
    slug = `${base}-${suffix}`;
    if (suffix > 99) {
      throw new ApiError("invalid_request", "No free slug left for this agent name", 400);
    }
  }
  return slug;
}

function requireBuilder(tenant: TenantContext): void {
  if (!canBuild(tenant.role)) {
    throw new ApiError("forbidden", "Builder role required", 403);
  }
}

function assertMutable(snapshot: UnifiedAgentSnapshot, tenant: TenantContext): void {
  requireBuilder(tenant);
  if (isDefaultChatAgent(snapshot.row)) {
    throw new ApiError("default_agent_soul", "Default chat agent cannot be edited or deleted", 400);
  }
  if (!mutableBy(snapshot.row, tenant)) {
    throw new ApiError("forbidden", "Only the creator can edit this agent", 403);
  }
}

function validTierOrThrow(value: unknown): asserts value is AgentModelTier | undefined {
  if (value !== undefined && !isAgentModelTier(value)) {
    throw new ApiError("invalid_request", "Unknown agent model tier", 400);
  }
}

function sameTools(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((key, index) => key === right[index]);
}

export async function createUnifiedAgent(tenant: TenantContext, input: CreateUnifiedAgentInput): Promise<UnifiedAgentView> {
  requireBuilder(tenant);
  validTierOrThrow(input.tier);
  const template = input.templateId ? getAgentTemplate(input.templateId) : undefined;
  if (input.templateId && !template) {
    throw new ApiError("invalid_request", "Unknown agent template", 400);
  }
  const name = textOf(input.name ?? template?.label, UNIFIED_AGENT_NAME_MAX);
  const prompt = textOf(input.prompt ?? template?.prompt, UNIFIED_AGENT_PROMPT_MAX);
  if (!name || !prompt) {
    throw new ApiError("invalid_request", "An agent needs a name and a prompt", 400);
  }
  const role =
    textOf(input.role ?? template?.role, UNIFIED_AGENT_ROLE_MAX) || template?.role || GENERIC_AGENT_ROLE;
  const tier = normalizeAgentTier(input.tier, template?.recommendedModel ?? "daily");
  const toolKeys = clampAgentTools(input.toolKeys, template ?? undefined);
  const templateTools = template ? clampAgentTools(undefined, template) : [];
  const edited = Boolean(
    template &&
      (prompt !== template.prompt ||
        role !== template.role ||
        tier !== template.recommendedModel ||
        !sameTools(toolKeys, templateTools)),
  );
  return withDeskCreateLock(tenant, async () => {
    const slug = await uniqueDeskSlug(tenant, name);
    const catalog = revisionModelCatalog(tenant);
    const created = await agentService.create(
      tenant,
      {
        name,
        slug,
        description: textOf(input.description, 240) || role,
        systemPrompt: prompt,
        model: modelForTier(tenant, tier),
        inputModalities: ["text", "image", "video"],
        productModes: ["chat"],
        visibility: "workspace",
        config: {
          ...(template
            ? {
                [UNIFIED_AGENT_CONFIG_KEYS.template]: template.id,
                [UNIFIED_AGENT_CONFIG_KEYS.templateHash]: template.versionHash,
              }
            : {}),
          [UNIFIED_AGENT_CONFIG_KEYS.role]: role,
          [UNIFIED_AGENT_CONFIG_KEYS.tier]: tier,
          [UNIFIED_AGENT_CONFIG_KEYS.edited]: edited,
        },
      },
      catalog,
    );
    await agentService.publish(tenant, created.agent.id, created.version.id);
    for (const toolKey of toolKeys) {
      await agentService.bindTool(tenant, created.agent.id, created.version.id, toolKey);
    }
    return (await getUnifiedAgent(tenant, created.agent.id)).agent;
  });
}

function assertPatchInput(input: PatchUnifiedAgentInput): void {
  validTierOrThrow(input.tier);
  if (input.name !== undefined && !textOf(input.name, UNIFIED_AGENT_NAME_MAX)) {
    throw new ApiError("invalid_request", "An agent name cannot be empty", 400);
  }
  if (input.role !== undefined && !textOf(input.role, UNIFIED_AGENT_ROLE_MAX)) {
    throw new ApiError("invalid_request", "An agent role cannot be empty", 400);
  }
  if (input.prompt !== undefined && !textOf(input.prompt, UNIFIED_AGENT_PROMPT_MAX)) {
    throw new ApiError("invalid_request", "An agent prompt cannot be empty", 400);
  }
  if (input.toolKeys !== undefined && !Array.isArray(input.toolKeys)) {
    throw new ApiError("invalid_request", "toolKeys must be an array of tool keys", 400);
  }
  if (input.resetToTemplate === true && input.acknowledgeTemplateUpdate === true) {
    throw new ApiError("invalid_request", "Choose resetToTemplate or acknowledgeTemplateUpdate, not both", 400);
  }
}

export async function patchUnifiedAgent(
  tenant: TenantContext,
  agentId: string,
  input: PatchUnifiedAgentInput,
): Promise<UnifiedAgentView> {
  assertPatchInput(input);
  const snapshot = await resolveUnifiedAgentSnapshot(tenant, agentId);
  if (!snapshot) {
    throw new ApiError("not_found", "Agent not found", 404);
  }
  assertMutable(snapshot, tenant);
  const { row, version, template } = snapshot;

  if (input.resetToTemplate === true) {
    if (!template) {
      throw new ApiError("invalid_request", "This agent has no template to reset to", 400);
    }
    await agentService.createRevision(
      tenant,
      row.id,
      {
        systemPrompt: template.prompt,
        model: modelForTier(tenant, template.recommendedModel),
        toolKeys: clampAgentTools(undefined, template),
        config: {
          [UNIFIED_AGENT_CONFIG_KEYS.template]: template.id,
          [UNIFIED_AGENT_CONFIG_KEYS.templateHash]: template.versionHash,
          [UNIFIED_AGENT_CONFIG_KEYS.role]: template.role,
          [UNIFIED_AGENT_CONFIG_KEYS.tier]: template.recommendedModel,
          [UNIFIED_AGENT_CONFIG_KEYS.edited]: false,
        },
      },
      revisionModelCatalog(tenant),
    );
    await repo.updateAgent(tenant.organizationId, row.id, {
      name: template.label,
      description: template.role,
      updatedAt: new Date(),
    });
    return (await getUnifiedAgent(tenant, row.id)).agent;
  }

  if (input.acknowledgeTemplateUpdate === true) {
    if (!template) {
      throw new ApiError("invalid_request", "This agent has no template update to acknowledge", 400);
    }
    await repo.updateVersion(tenant.organizationId, version.id, {
      config: { ...version.config, [UNIFIED_AGENT_CONFIG_KEYS.templateHash]: template.versionHash },
    });
    await repo.updateAgent(tenant.organizationId, row.id, { updatedAt: new Date() });
    return (await getUnifiedAgent(tenant, row.id)).agent;
  }

  const wantsRevision =
    input.role !== undefined || input.prompt !== undefined || input.tier !== undefined || input.toolKeys !== undefined;
  if (wantsRevision) {
    const role = textOf(input.role, UNIFIED_AGENT_ROLE_MAX) || configString(version.config, UNIFIED_AGENT_CONFIG_KEYS.role) || template?.role || row.description || GENERIC_AGENT_ROLE;
    const tier = normalizeAgentTier(
      input.tier ?? version.config?.[UNIFIED_AGENT_CONFIG_KEYS.tier],
      template?.recommendedModel ?? "daily",
    );
    // Validate against the desk's selectable catalog, as create does: a tier can resolve to a
    // gateway-discovered model the built-in catalog does not list.
    await agentService.createRevision(
      tenant,
      row.id,
      {
        ...(input.prompt !== undefined ? { systemPrompt: textOf(input.prompt, UNIFIED_AGENT_PROMPT_MAX) } : {}),
        ...(input.tier !== undefined ? { model: modelForTier(tenant, tier) } : {}),
        ...(input.toolKeys !== undefined ? { toolKeys: clampAgentTools(input.toolKeys, template ?? undefined) } : {}),
        config: {
          [UNIFIED_AGENT_CONFIG_KEYS.role]: role,
          [UNIFIED_AGENT_CONFIG_KEYS.tier]: tier,
          [UNIFIED_AGENT_CONFIG_KEYS.edited]: true,
        },
      },
      revisionModelCatalog(tenant),
    );
  }

  const name = input.name !== undefined ? textOf(input.name, UNIFIED_AGENT_NAME_MAX) : undefined;
  const roleForDescription =
    input.role !== undefined ? textOf(input.role, UNIFIED_AGENT_ROLE_MAX) : undefined;
  if (name !== undefined || roleForDescription !== undefined) {
    await repo.updateAgent(tenant.organizationId, row.id, {
      ...(name !== undefined ? { name } : {}),
      ...(roleForDescription !== undefined ? { description: roleForDescription } : {}),
      updatedAt: new Date(),
    });
  } else if (wantsRevision) {
    await repo.updateAgent(tenant.organizationId, row.id, { updatedAt: new Date() });
  }
  return (await getUnifiedAgent(tenant, row.id)).agent;
}

export async function deleteUnifiedAgent(tenant: TenantContext, agentId: string): Promise<void> {
  const snapshot = await resolveUnifiedAgentSnapshot(tenant, agentId);
  if (!snapshot) {
    throw new ApiError("not_found", "Agent not found", 404);
  }
  assertMutable(snapshot, tenant);
  // An archived agent cannot run, so a mailbox still pointing at it would acknowledge mail and never reply.
  const mailboxes = emailStore()
    .listChannels(tenant.workspaceId)
    .filter((channel) => channel.agentId === snapshot.row.id);
  if (mailboxes.length > 0) {
    throw new ApiError(
      "agent_has_channels",
      "This agent still answers an email channel. Remove that channel on the Channels page first.",
      409,
    );
  }
  for (const version of snapshot.versions) {
    const hasTeamBot = Object.hasOwn(version.config ?? {}, UNIFIED_AGENT_CONFIG_KEYS.teamBot);
    await repo.updateVersion(tenant.organizationId, version.id, {
      config: {
        ...version.config,
        ...(hasTeamBot ? { [UNIFIED_AGENT_CONFIG_KEYS.teamBot]: false } : {}),
        [UNIFIED_AGENT_CONFIG_KEYS.archived]: true,
      },
    });
  }
  await repo.updateAgent(tenant.organizationId, snapshot.row.id, { updatedAt: new Date() });
}

function skipReason(error: unknown): string {
  return error instanceof ApiError ? error.code : "create_failed";
}

export async function installUnifiedAgents(tenant: TenantContext, input: InstallAgentsInput): Promise<InstallAgentsResponse> {
  requireBuilder(tenant);
  if (!Array.isArray(input.drafts)) {
    throw new ApiError("invalid_request", "drafts must be an array", 400);
  }
  const catalog = listAgentTemplates();
  const created: UnifiedAgentView[] = [];
  const skipped: Array<{ id: string; reason: string }> = [];
  for (const [index, raw] of input.drafts.entries()) {
    const fallbackId =
      raw && typeof raw === "object" && typeof (raw as { id?: unknown }).id === "string"
        ? ((raw as { id: string }).id || `draft-${index + 1}`)
        : `draft-${index + 1}`;
    if (index >= MAX_INSTALL_DRAFTS) {
      skipped.push({ id: fallbackId, reason: "install_draft_cap" });
      continue;
    }
    const draft = sanitizeProposedAgentDraft(raw, catalog);
    if (!draft) {
      skipped.push({ id: fallbackId, reason: "invalid_draft" });
      continue;
    }
    try {
      const agent = await createUnifiedAgent(
        tenant,
        draft.templateId
          ? {
              templateId: draft.templateId,
              name: draft.name,
              prompt: draft.prompt,
              role: draft.role,
              tier: draft.tier,
              toolKeys: draft.suggestedToolKeys,
            }
          : {
              name: draft.name,
              prompt: draft.prompt,
              role: draft.role,
              tier: draft.tier,
              toolKeys: draft.suggestedToolKeys,
            },
      );
      created.push(agent);
    } catch (error) {
      skipped.push({ id: draft.id, reason: skipReason(error) });
    }
  }
  return { created, skipped };
}

/** The draft shape accepted by install after the boundary sanitizer has run. */
export function sanitizeInstallDraft(value: unknown): ProposedAgentDraft | null {
  return sanitizeProposedAgentDraft(value, listAgentTemplates());
}

export function templateMode(template: AgentTemplate | null): string | null {
  return template?.mode && isProductMode(template.mode) ? template.mode : null;
}

export const DEFAULT_UNIFIED_AGENT_SLUG = DEFAULT_CHAT_SLUG;
