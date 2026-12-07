import type { HarnessSkill } from "../harness/mode-skills";
import type { HarnessLoop } from "../harness/spec";
import { DEFAULT_CHAT_SLUG } from "./default-chat";
import { isProductMode, type ProductMode } from "./product-modes";
import { VIRTUAL_AGENT_SLUG_PREFIX, type VirtualAgentConversation } from "./virtual-agents";
import {
  clampAgentTools,
  findAgentTemplate,
  type AgentModelTier,
  type AgentTemplate,
} from "./templates";

export const UNIFIED_AGENT_CONFIG_KEYS = {
  template: "template",
  templateHash: "templateHash",
  role: "role",
  tier: "tier",
  archived: "archived",
  edited: "edited",
  virtualAgent: "virtualAgent",
  teamBot: "teamBot",
} as const;

export type AgentProvenance = "default" | "custom" | `template:${string}`;

export type UnifiedAgentView = {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly role: string;
  readonly prompt: string;
  readonly tier: AgentModelTier;
  readonly model: string;
  readonly toolKeys: readonly string[];
  readonly requiredTools: readonly string[];
  readonly worker: string | null;
  readonly conversation: VirtualAgentConversation;
  readonly loop: HarnessLoop;
  readonly skills: readonly HarnessSkill[];
  readonly repairRounds: number;
  readonly budget: { readonly maxSteps: number; readonly maxToolCalls: number };
  readonly templateId: string | null;
  readonly templateLabel: string | null;
  readonly templateHash: string | null;
  readonly templateUpdated: boolean;
  readonly mode: ProductMode | null;
  readonly provenance: AgentProvenance;
  readonly isDefault: boolean;
  readonly edited: boolean;
  readonly createdByUserId: string;
  readonly canEdit: boolean;
  readonly canDelete: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
};

export type UnifiedAgentsListResponse = {
  readonly agents: readonly UnifiedAgentView[];
  readonly templates: readonly AgentTemplate[];
  readonly toolCeiling: readonly string[];
};

export type CreateUnifiedAgentInput = {
  readonly description?: string;
  readonly role?: string;
  readonly tier?: AgentModelTier;
  readonly toolKeys?: readonly string[];
} & (
  | { readonly templateId: string; readonly name?: string; readonly prompt?: string }
  | { readonly templateId?: undefined; readonly name: string; readonly prompt: string }
);

export type PatchUnifiedAgentInput = {
  readonly name?: string;
  readonly role?: string;
  readonly prompt?: string;
  readonly tier?: AgentModelTier;
  readonly toolKeys?: readonly string[];
  readonly resetToTemplate?: boolean;
  readonly acknowledgeTemplateUpdate?: boolean;
};

export type ProposedAgentDraft = {
  readonly id: string;
  readonly name: string;
  readonly role: string;
  readonly rationale: string;
  readonly prompt: string;
  readonly templateId?: string;
  readonly suggestedToolKeys: readonly string[];
  readonly tier: AgentModelTier;
};

export type ProposeAgentsResponse = {
  readonly drafts: readonly ProposedAgentDraft[];
  readonly summary: string;
  readonly source: "model" | "fallback";
};

export type InstallAgentsInput = {
  readonly drafts: readonly ProposedAgentDraft[];
};

export type InstallAgentSkip = {
  readonly id: string;
  readonly reason: string;
};

export type InstallAgentsResponse = {
  readonly created: readonly UnifiedAgentView[];
  readonly skipped: readonly InstallAgentSkip[];
};

export type UnifiedDelegationAgent = {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly role: string;
  readonly templateId: string | null;
};

export type AgentToolGroupId = "search" | "files" | "knowledge" | "media" | "workers" | "delegation" | "connectors";

export const AGENT_TOOL_GROUPS: ReadonlyArray<{ readonly id: AgentToolGroupId; readonly tools: readonly string[] }> =
  Object.freeze([
    Object.freeze({ id: "search" as const, tools: Object.freeze(["web_search", "web_fetch", "past_sessions"]) }),
    Object.freeze({
      id: "files" as const,
      tools: Object.freeze(["list_files", "read_file", "write_file", "edit_file", "search_files", "delete_file"]),
    }),
    Object.freeze({ id: "knowledge" as const, tools: Object.freeze(["knowledge_search", "query_data_source"]) }),
    Object.freeze({ id: "media" as const, tools: Object.freeze(["image_generate", "video_generate", "build_deck"]) }),
    Object.freeze({
      id: "workers" as const,
      tools: Object.freeze(["calculator", "datetime", "run_code", "self_check", "research_dossier", "finance_task"]),
    }),
    Object.freeze({ id: "delegation" as const, tools: Object.freeze(["delegate"]) }),
    Object.freeze({ id: "connectors" as const, tools: Object.freeze(["mcp_list_sources", "mcp_fetch"]) }),
  ]);

export const UNIFIED_AGENT_NAME_MAX = 60;
export const UNIFIED_AGENT_ROLE_MAX = 120;
export const UNIFIED_AGENT_PROMPT_MAX = 8_000;
export const MAX_INSTALL_DRAFTS = 8;

const UNIFIED_AGENT_ID_MAX = 80;
const UNIFIED_AGENT_RATIONALE_MAX = 500;

export function isAgentModelTier(value: unknown): value is AgentModelTier {
  return value === "fastest" || value === "daily" || value === "reasoning";
}

export function normalizeAgentTier(value: unknown, fallback: AgentModelTier = "daily"): AgentModelTier {
  return isAgentModelTier(value) ? value : fallback;
}

export function isArchivedVersionConfig(config: Record<string, unknown> | undefined | null): boolean {
  return config?.[UNIFIED_AGENT_CONFIG_KEYS.archived] === true || config?.[UNIFIED_AGENT_CONFIG_KEYS.teamBot] === false;
}

export function templateIdFromConfig(config: Record<string, unknown> | undefined | null, slug?: string): string | null {
  const configured = config?.[UNIFIED_AGENT_CONFIG_KEYS.template];
  if (typeof configured === "string" && configured.trim().length > 0) {
    return configured.trim();
  }
  if (!slug?.startsWith(VIRTUAL_AGENT_SLUG_PREFIX)) {
    return null;
  }
  const mode = slug.slice(VIRTUAL_AGENT_SLUG_PREFIX.length);
  return mode !== "chat" && isProductMode(mode) ? mode : null;
}

export function provenanceFromConfig(
  isDefault: boolean,
  config: Record<string, unknown> | undefined | null,
  slug?: string,
): AgentProvenance {
  if (isDefault) {
    return "default";
  }
  const templateId = templateIdFromConfig(config, slug);
  return templateId ? `template:${templateId}` : "custom";
}

function trimmedSlug(slug: string): string {
  return slug.replace(/^-+|-+$/g, "").slice(0, 44).replace(/-+$/g, "");
}

export function unifiedAgentSlug(name: string): string {
  const normalized = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-");
  const base = trimmedSlug(normalized) || "agent";
  if (base !== DEFAULT_CHAT_SLUG && base !== "va" && !base.startsWith(VIRTUAL_AGENT_SLUG_PREFIX)) {
    return base;
  }
  return trimmedSlug(`custom-${base}`) || "custom-agent";
}

export function buildUnifiedAgentClosing(name: string): string {
  const displayName = name.replace(/\s+/g, " ").trim() || "this agent";
  return `\n\nWho is speaking: in this chat you are ${displayName}. A name given in the Soul block above is the desk's default assistant, not you. When asked who you are, say you are ${displayName}, and that you can also do everything else the owner asks here.`;
}

function cleanBoundedString(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function cleanToolInput(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.filter((tool): tool is string => typeof tool === "string");
}

export function sanitizeProposedAgentDraft(
  value: unknown,
  catalog: readonly AgentTemplate[],
): ProposedAgentDraft | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const name = cleanBoundedString(record.name, UNIFIED_AGENT_NAME_MAX);
  const prompt = cleanBoundedString(record.prompt, UNIFIED_AGENT_PROMPT_MAX);
  if (!name || !prompt) {
    return null;
  }
  const templateId = cleanBoundedString(record.templateId, 120);
  const template = templateId ? findAgentTemplate(catalog, templateId) : undefined;
  if (templateId && !template) {
    return null;
  }
  const role =
    cleanBoundedString(record.role, UNIFIED_AGENT_ROLE_MAX) || template?.role || "Custom desk agent";
  const rationale =
    cleanBoundedString(record.rationale, UNIFIED_AGENT_RATIONALE_MAX) ||
    template?.guidance.whatItIsFor.slice(0, UNIFIED_AGENT_RATIONALE_MAX) ||
    "Drafted from the owner's brief as a custom desk agent.";
  const id = cleanBoundedString(record.id, UNIFIED_AGENT_ID_MAX) || `draft-${unifiedAgentSlug(name)}`.slice(0, UNIFIED_AGENT_ID_MAX);
  return {
    id,
    name,
    role,
    rationale,
    prompt,
    ...(template ? { templateId: template.id } : {}),
    suggestedToolKeys: clampAgentTools(cleanToolInput(record.suggestedToolKeys), template),
    tier: normalizeAgentTier(record.tier, template?.recommendedModel ?? "daily"),
  };
}

const TEMPLATE_KEYWORDS: Readonly<Record<string, readonly string[]>> = {
  research: ["research", "report", "briefing", "study", "investigate", "dossier", "sources"],
  documents: ["document", "memo", "letter", "proposal", "write", "writing", "draft", "brief"],
  finance: ["finance", "budget", "cash", "invoice", "invoices", "accounting", "money", "cost", "revenue", "forecast"],
  data: ["data", "spreadsheet", "csv", "table", "dataset", "statistics", "analyze", "analysis", "chart"],
  market: ["market", "price", "prices", "competitor", "industry", "trend", "stock"],
  legal: ["legal", "contract", "clause", "law", "compliance", "agreement", "terms"],
  meeting: ["meeting", "minutes", "transcript", "agenda", "call notes"],
  images: ["image", "images", "picture", "photo", "illustration", "logo", "artwork"],
  videos: ["video", "videos", "clip", "clips", "film", "footage"],
  music: ["music", "song", "songs", "lyric", "lyrics", "jingle", "soundtrack"],
  edit: ["edit", "editing", "cut", "cuts", "caption", "captions", "timeline"],
  presentations: ["deck", "decks", "slide", "slides", "presentation", "pitch"],
  education: ["teach", "teaching", "lesson", "lessons", "quiz", "study", "training", "tutorial"],
};

const GENERIC_TEMPLATE_WORDS = new Set([
  "about",
  "answer",
  "because",
  "built",
  "clear",
  "every",
  "needs",
  "owner",
  "pick",
  "rather",
  "than",
  "that",
  "their",
  "them",
  "they",
  "this",
  "when",
  "with",
  "work",
]);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function templateKeywords(template: AgentTemplate): readonly string[] {
  const declared = TEMPLATE_KEYWORDS[template.id];
  if (declared) {
    return declared;
  }
  const text = [template.id, template.label, template.role, template.guidance.whatItIsFor, template.guidance.whenToPick]
    .join(" ")
    .toLowerCase();
  return [...new Set(text.match(/[a-z0-9]+/g) ?? [])].filter(
    (word) => word.length >= 4 && !GENERIC_TEMPLATE_WORDS.has(word),
  );
}

function scoreTemplate(brief: string, template: AgentTemplate): number {
  return templateKeywords(template).reduce(
    (score, keyword) => score + (new RegExp(`\\b${escapeRegExp(keyword)}\\b`, "i").test(brief) ? 1 : 0),
    0,
  );
}

function briefDomain(brief: string): string {
  const first = (brief.trim().split(/(?<=[.!?])\s+/)[0] ?? brief.trim()).trim();
  return first.length > 80 ? `${first.slice(0, 79).trimEnd()}…` : first || "the owner's work";
}

const DRAFT_AGENT_ROLES: ReadonlyArray<{ readonly id: string; readonly name: string; readonly role: string; readonly focus: string }> = [
  {
    id: "draft-analyst",
    name: "Analyst",
    role: "Pulls the facts and the open questions out of a brief",
    focus:
      "read the owner's brief and the material it names, then answer with what is known, what is assumed and what is missing, facts first",
  },
  {
    id: "draft-writer",
    name: "Writer",
    role: "Turns findings into clear documents and messages",
    focus:
      "write the finished piece in full, in clean Markdown with headings, in the language the owner writes in, and save it with write_file when asked to keep it",
  },
  {
    id: "draft-checker",
    name: "Checker",
    role: "Reviews work for gaps, errors and missing sources",
    focus:
      "check claims against the sources they cite, say plainly what could not be verified, and never claim a check that did not run",
  },
];

function customDrafts(brief: string): ProposedAgentDraft[] {
  const domain = briefDomain(brief);
  return DRAFT_AGENT_ROLES.map((draft) => ({
    id: draft.id,
    name: draft.name,
    role: draft.role,
    rationale: "The deterministic proposal keeps a general agent for this part of the work when no template owns it.",
    prompt: `You are ${draft.name}, a specialist agent on a one-person company's desk. The company works on: ${domain}. Your job: ${draft.focus}. You cannot see the orchestrator's chat, so a task must carry everything you need; when it does not, make reasonable assumptions and say what you assumed.`,
    suggestedToolKeys: clampAgentTools(undefined),
    tier: "daily",
  }));
}

export function proposeAgentsDeterministic(brief: string, catalog: readonly AgentTemplate[]): ProposeAgentsResponse {
  const text = brief.trim();
  const scored = catalog
    .map((template, index) => ({ template, index, score: scoreTemplate(text, template) }))
    .filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .slice(0, 5)
    .map((entry) => entry.template);
  const fallbackIds = ["research", "documents"];
  const selected =
    scored.length > 0
      ? scored
      : fallbackIds
          .map((id) => findAgentTemplate(catalog, id))
          .filter((template): template is AgentTemplate => template !== undefined);
  const templateDrafts = selected.map((template, index) => ({
    id: `draft-template-${index + 1}`,
    name: template.label.slice(0, UNIFIED_AGENT_NAME_MAX),
    role: template.role.slice(0, UNIFIED_AGENT_ROLE_MAX),
    rationale: `The brief points to ${template.label.toLowerCase()} work; this template already carries that specialty.`,
    prompt: template.prompt.slice(0, UNIFIED_AGENT_PROMPT_MAX),
    templateId: template.id,
    suggestedToolKeys: clampAgentTools(undefined, template),
    tier: template.recommendedModel,
  }));
  const drafts = [...templateDrafts, ...customDrafts(text)].slice(0, MAX_INSTALL_DRAFTS);
  return {
    drafts,
    summary: `Matched ${templateDrafts.length} template${templateDrafts.length === 1 ? "" : "s"} from the brief and drafted ${drafts.length - templateDrafts.length} general agents for analysis, writing, and review.`,
    source: "fallback",
  };
}
