import {
  DEFAULT_CHAT_MODALITIES,
  DEFAULT_CHAT_MODEL,
  FULL_CHAT_TOOLS,
  isArchivedVersionConfig,
  isProductMode,
  UNIFIED_AGENT_CONFIG_KEYS,
  VIRTUAL_AGENT_SLUG_PREFIX,
  type AgentRecord,
  type AgentVersionRecord,
  type ProductMode,
  type TenantContext,
} from "@agentforge/core";
import { db, DrizzleAgentRepository, listLocalWorkspaces } from "@agentforge/db";
import { getAgentTemplate } from "./agent-templates";

/**
 * One-time, idempotent promotion of the pre-unified agent rows on a desk.
 *
 * The migration never writes `workspaces.productModes`: studio visibility stays a workspace
 * concern, while agents are rows of their own. It also never creates the thirteen template copies
 * on a legacy `null` desk. An explicit mode list asks for copies; a null list only has the rows it
 * already owns promoted in place.
 */

const repo = new DrizzleAgentRepository(db);
const completed = new Set<string>();
const pendingByDesk = new Map<string, Promise<void>>();

function migrationKey(tenant: TenantContext): string {
  return `${tenant.organizationId}:${tenant.workspaceId}:${tenant.userId}`;
}

function deskKey(tenant: TenantContext): string {
  return `${tenant.organizationId}:${tenant.workspaceId}`;
}

/** Test hook: migration is otherwise memoized for the life of the process. */
export function resetUnifiedAgentMigrationCache(): void {
  completed.clear();
  pendingByDesk.clear();
}

type RowState = {
  readonly row: AgentRecord;
  readonly versions: AgentVersionRecord[];
  readonly published: AgentVersionRecord | null;
};

async function rowState(tenant: TenantContext, row: AgentRecord): Promise<RowState> {
  const versions = await repo.listVersions(tenant.organizationId, row.id);
  const published = row.currentVersionId
    ? (versions.find((version) => version.id === row.currentVersionId) ?? null)
    : null;
  return { row, versions, published };
}

function archived(state: RowState): boolean {
  return state.versions.some((version) => isArchivedVersionConfig(version.config));
}

function configuredTemplate(version: AgentVersionRecord | null): string | null {
  const value = version?.config?.[UNIFIED_AGENT_CONFIG_KEYS.template];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function modeOfVirtualSlug(slug: string): ProductMode | null {
  if (!slug.startsWith(VIRTUAL_AGENT_SLUG_PREFIX)) {
    return null;
  }
  const mode = slug.slice(VIRTUAL_AGENT_SLUG_PREFIX.length);
  return mode !== "chat" && isProductMode(mode) ? mode : null;
}

function rawDeskModes(value: unknown): readonly ProductMode[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  return value.filter((mode): mode is ProductMode => typeof mode === "string" && isProductMode(mode) && mode !== "chat");
}

async function insertTemplateCopy(tenant: TenantContext, mode: ProductMode): Promise<void> {
  const template = getAgentTemplate(mode);
  if (!template) {
    return;
  }
  const timestamp = new Date();
  const agentId = crypto.randomUUID();
  const versionId = crypto.randomUUID();
  const config = {
    [UNIFIED_AGENT_CONFIG_KEYS.template]: template.id,
    [UNIFIED_AGENT_CONFIG_KEYS.templateHash]: template.versionHash,
    [UNIFIED_AGENT_CONFIG_KEYS.role]: template.role,
    [UNIFIED_AGENT_CONFIG_KEYS.tier]: template.recommendedModel,
    [UNIFIED_AGENT_CONFIG_KEYS.edited]: false,
  };
  await repo.insertAgent({
    id: agentId,
    organizationId: tenant.organizationId,
    workspaceId: tenant.workspaceId,
    name: template.label,
    slug: `${VIRTUAL_AGENT_SLUG_PREFIX}${mode}`,
    description: template.role,
    visibility: "workspace",
    createdByUserId: tenant.userId,
    currentVersionId: versionId,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  await repo.insertVersion({
    id: versionId,
    agentId,
    organizationId: tenant.organizationId,
    version: 1,
    systemPrompt: template.prompt,
    model: DEFAULT_CHAT_MODEL,
    inputModalities: [...DEFAULT_CHAT_MODALITIES],
    productModes: ["chat"],
    config,
    createdAt: timestamp,
  });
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
}

async function migrateDesk(tenant: TenantContext): Promise<void> {
  const workspace = (await listLocalWorkspaces(db, tenant.organizationId)).find((row) => row.id === tenant.workspaceId);
  const explicitModes = rawDeskModes(workspace?.productModes);
  const rows = await repo.listAgents(tenant.organizationId, tenant.workspaceId);
  const states = await Promise.all(rows.map((row) => rowState(tenant, row)));

  const modes = new Set<ProductMode>(explicitModes ?? []);
  for (const state of states) {
    const slugMode = modeOfVirtualSlug(state.row.slug);
    if (slugMode) {
      modes.add(slugMode);
      continue;
    }
    for (const version of state.versions) {
      const template = configuredTemplate(version);
      if (template && isProductMode(template) && template !== "chat") {
        modes.add(template);
      }
    }
  }

  for (const mode of modes) {
    const template = getAgentTemplate(mode);
    if (!template) {
      continue;
    }
    const matching = states.filter((state) => {
      if (state.row.slug === `${VIRTUAL_AGENT_SLUG_PREFIX}${mode}`) {
        return true;
      }
      return state.versions.some((version) => configuredTemplate(version) === mode);
    });
    const live = matching.filter((state) => !archived(state) && state.published);
    const allExactRows = matching.filter((state) => state.row.slug === `${VIRTUAL_AGENT_SLUG_PREFIX}${mode}`);
    const exactRows = live.filter((state) => state.row.slug === `${VIRTUAL_AGENT_SLUG_PREFIX}${mode}`);
    const distinctExactOwners = new Set(allExactRows.map((state) => state.row.createdByUserId));

    for (const state of exactRows) {
      const published = state.published;
      if (!published) {
        continue;
      }
      const needsPromotion = !configuredTemplate(published);
      if (needsPromotion) {
        await repo.updateVersion(tenant.organizationId, published.id, {
          config: {
            ...published.config,
            [UNIFIED_AGENT_CONFIG_KEYS.template]: template.id,
            [UNIFIED_AGENT_CONFIG_KEYS.templateHash]: template.versionHash,
            [UNIFIED_AGENT_CONFIG_KEYS.role]: template.role,
            [UNIFIED_AGENT_CONFIG_KEYS.tier]: template.recommendedModel,
            [UNIFIED_AGENT_CONFIG_KEYS.edited]: false,
          },
        });
        if (distinctExactOwners.size === 1 && state.row.visibility !== "workspace") {
          await repo.updateAgent(tenant.organizationId, state.row.id, {
            visibility: "workspace",
            updatedAt: new Date(),
          });
        }
        if (published.config?.[UNIFIED_AGENT_CONFIG_KEYS.edited] !== true) {
          const bindings = await repo.listBindings(tenant.organizationId, published.id);
          if (bindings.length === 0) {
            for (const toolKey of FULL_CHAT_TOOLS) {
              await repo.insertBinding({
                id: crypto.randomUUID(),
                agentVersionId: published.id,
                organizationId: tenant.organizationId,
                toolKey,
                config: {},
                enabled: true,
              });
            }
          }
        }
      }
    }

    if (live.length === 0 && matching.length === 0 && explicitModes?.includes(mode)) {
      await insertTemplateCopy(tenant, mode);
    }
  }

  for (const state of states) {
    if (!state.row.slug.startsWith("tb-")) {
      continue;
    }
    const published = state.published;
    if (!published) {
      continue;
    }
    if (published.config?.[UNIFIED_AGENT_CONFIG_KEYS.teamBot] === true && state.row.visibility === "private") {
      await repo.updateAgent(tenant.organizationId, state.row.id, {
        visibility: "workspace",
        updatedAt: new Date(),
      });
    }
    if (published.config?.[UNIFIED_AGENT_CONFIG_KEYS.teamBot] === false) {
      for (const version of state.versions) {
        if (version.config?.[UNIFIED_AGENT_CONFIG_KEYS.archived] === true) {
          continue;
        }
        await repo.updateVersion(tenant.organizationId, version.id, {
          config: { ...version.config, [UNIFIED_AGENT_CONFIG_KEYS.archived]: true },
        });
      }
    }
  }
}

/**
 * Migrates one desk once per process. The work is shared per desk so two members entering together
 * cannot insert duplicate workspace-visible template rows; the completion memo keeps the contract's
 * per-tenant key shape.
 */
export async function migrateDeskToUnifiedAgents(tenant: TenantContext): Promise<void> {
  const key = migrationKey(tenant);
  if (completed.has(key)) {
    return;
  }
  const desk = deskKey(tenant);
  let work = pendingByDesk.get(desk);
  if (!work) {
    work = migrateDesk(tenant).finally(() => pendingByDesk.delete(desk));
    pendingByDesk.set(desk, work);
  }
  await work;
  completed.add(key);
}
