import {
  BUILTIN_AGENT_TEMPLATES,
  composeAgentTemplateCatalog,
  findAgentTemplate,
  type AgentTemplate,
} from "@agentforge/core";
import { legalTemplates } from "@agentforge/legal";
import { marketingTemplates } from "@agentforge/marketing";
import { universityTemplates } from "@agentforge/university";

const AGENT_TEMPLATE_CATALOG = composeAgentTemplateCatalog(legalTemplates, marketingTemplates, universityTemplates);

/** Every agent template the host may seed, built-ins first and pack ids deduplicated by core. */
export function listAgentTemplates(): readonly AgentTemplate[] {
  return AGENT_TEMPLATE_CATALOG;
}

export function getAgentTemplate(id: string): AgentTemplate | undefined {
  return findAgentTemplate(AGENT_TEMPLATE_CATALOG, id);
}

export const BUILTIN_TEMPLATE_COUNT = BUILTIN_AGENT_TEMPLATES.length;
