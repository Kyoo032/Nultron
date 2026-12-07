import {
  ApiError,
  createRuntime,
  FULL_CHAT_TOOLS,
  isProductMode,
  proposeAgentsDeterministic,
  sanitizeProposedAgentDraft,
  sanitizeTeamBotProposal,
  UNIFIED_AGENT_NAME_MAX,
  UNIFIED_AGENT_PROMPT_MAX,
  UNIFIED_AGENT_ROLE_MAX,
  type AgentTemplate,
  type AgentVersionRecord,
  type ProposedAgentDraft,
  type ProposeAgentsResponse,
  type TeamBotProposal,
  type TeamProposal,
  type TenantContext,
} from "@agentforge/core";
import { DEFAULT_MODEL_TIER } from "@agentforge/core/tiers";
import { listAgentTemplates } from "./agent-templates";
import { requireGatewayAllowedFor } from "./gateway-gate";
import { loadSettings } from "./settings-store";
import { listSelectableModels, toolMediaModels } from "./selectable-models";
import { chooseTierRun } from "./tier-resolve";
import { localeForRun } from "./run-context";
import { admitInternalGenerativeCall } from "./spend-guard";
import { recordChatRunUsage } from "./usage-record";

/**
 * Model-drafted unified agents, with a deterministic offline floor. The route edge owns the run
 * slot and outer SEC-05 guard; this module still admits the internal generative call so the
 * compatibility `/team/propose` path and direct callers cannot bypass RPM or spend quota.
 */

const PROPOSE_TIMEOUT_MS = 45_000;
const PROPOSE_MAX_DRAFTS = 5;
const BRIEF_MAX = 2_000;
const SUMMARY_MAX = 500;

function templateLine(template: AgentTemplate): string {
  const tools = template.suggestedToolKeys.length === FULL_CHAT_TOOLS.length ? "full chat tool set" : template.suggestedToolKeys.join(", ");
  return `${template.id} — ${template.label}: ${template.role}. Use for: ${template.guidance.whatItIsFor} Pick when: ${template.guidance.whenToPick} Tools: ${tools}${template.worker ? `; required worker ${template.worker}` : ""}`;
}

export function unifiedAgentsProposePrompt(catalog: readonly AgentTemplate[]): string {
  return [
    "You staff a one-person company's desk with agents. Read the owner's brief and propose the smallest useful set of agents.",
    "",
    "Templates you may reuse (templateId — label: role):",
    catalog.map(templateLine).join("\n"),
    "",
    "Answer with JSON only, no prose and no code fence:",
    '{"summary":"one sentence","drafts":[{"id":"draft-1","name":"Analyst","role":"one line","rationale":"one line","prompt":"system prompt","templateId":"research","suggestedToolKeys":["web_search"],"tier":"daily"}]}',
    "",
    `Rules: drafts is 1 to ${PROPOSE_MAX_DRAFTS} entries. rationale is one line. name is at most ${UNIFIED_AGENT_NAME_MAX} characters, role at most ${UNIFIED_AGENT_ROLE_MAX}, prompt at most ${UNIFIED_AGENT_PROMPT_MAX}. tier is fastest, daily or reasoning. templateId is optional and must be one of the listed ids when present. suggestedToolKeys may only use these host tools: ${FULL_CHAT_TOOLS.join(", ")}. Keep a template's required worker tool when you use that template. Prefer a template when it already owns the specialty; draft custom agents only for work no template covers.`,
  ].join("\n");
}

function extractJson(text: string): unknown {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) {
    return null;
  }
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

function parseProposal(text: string, catalog: readonly AgentTemplate[]): ProposeAgentsResponse | null {
  const value = extractJson(text);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const legacyDrafts: unknown[] = [];
  if (!Array.isArray(record.drafts)) {
    // The retired team proposal schema (`modes` + `bots`) is still a valid model answer for the
    // compatibility wrapper: turn each entry into the equivalent unified draft before sanitizing.
    for (const mode of Array.isArray(record.modes) ? record.modes : []) {
      const template = typeof mode === "string" ? catalog.find((entry) => entry.id === mode) : undefined;
      if (template) {
        legacyDrafts.push({
          id: `mode-${template.id}`,
          name: template.label,
          role: template.role,
          rationale: template.guidance.whenToPick,
          prompt: template.prompt,
          templateId: template.id,
          suggestedToolKeys: template.suggestedToolKeys,
          tier: template.recommendedModel,
        });
      }
    }
    for (const bot of Array.isArray(record.bots) ? record.bots : []) {
      const parsed = sanitizeTeamBotProposal(bot);
      if (parsed) {
        legacyDrafts.push({
          id: `bot-${parsed.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "custom"}`,
          name: parsed.name,
          role: parsed.role,
          rationale: `Custom agent for ${parsed.role}.`,
          prompt: parsed.prompt,
          suggestedToolKeys: FULL_CHAT_TOOLS,
          tier: "daily",
        });
      }
    }
  }
  const drafts = (Array.isArray(record.drafts) ? record.drafts : legacyDrafts)
    .map((draft) => sanitizeProposedAgentDraft(draft, catalog))
    .filter((draft): draft is ProposedAgentDraft => draft !== null)
    .slice(0, PROPOSE_MAX_DRAFTS);
  if (drafts.length === 0) {
    return null;
  }
  const summary =
    typeof record.summary === "string" && record.summary.trim()
      ? record.summary.trim().slice(0, SUMMARY_MAX)
      : `Drafted ${drafts.length} agent${drafts.length === 1 ? "" : "s"} from the brief.`;
  return { drafts, summary, source: "model" };
}

function proposalVersion(tenant: TenantContext, model: string, prompt: string): AgentVersionRecord {
  return {
    id: `agents-propose-${crypto.randomUUID()}`,
    agentId: "agents-propose",
    organizationId: tenant.organizationId,
    version: 1,
    systemPrompt: prompt,
    model,
    inputModalities: ["text"],
    productModes: ["chat"],
    config: {},
    createdAt: new Date(),
  };
}

function checkedBrief(brief: string): string {
  const text = brief.trim();
  if (!text || text.length > BRIEF_MAX) {
    throw new ApiError("invalid_request", "A brief of 1 to 2000 characters is required", 400);
  }
  return text;
}

/**
 * Proposes unified agent drafts from a brief. Gateway/plan/RPM/spend refusals propagate; a model
 * timeout, model failure or malformed answer falls back to the deterministic catalog matcher.
 */
export async function proposeUnifiedAgents(tenant: TenantContext, brief: string): Promise<ProposeAgentsResponse> {
  const text = checkedBrief(brief);
  const settings = loadSettings(tenant);
  requireGatewayAllowedFor(tenant);
  const releaseSpend = admitInternalGenerativeCall(tenant, { bucket: "text" });
  const catalog = listAgentTemplates();
  const fallback = () => proposeAgentsDeterministic(text, catalog);
  try {
    const models = listSelectableModels(tenant);
    const tier = chooseTierRun({ tier: DEFAULT_MODEL_TIER }, "text", models, tenant);
    if (!tier) {
      return fallback();
    }
    const runId = `team-propose-${crypto.randomUUID()}`;
    let answer = "";
    let usageRecorded = false;
    await createRuntime(settings, toolMediaModels(tenant)).execute({
      tenant,
      runId,
      modality: "text",
      version: proposalVersion(tenant, tier.model, unifiedAgentsProposePrompt(catalog)),
      bindings: [],
      history: [{ role: "user", parts: [{ type: "text", text }] }],
      thinking: false,
      locale: localeForRun(),
      signal: AbortSignal.timeout(PROPOSE_TIMEOUT_MS),
      budget: { maxSteps: 1, maxToolCalls: 0 },
      onEvent: (event) => {
        if (event.type === "assistant.delta") {
          answer += event.text;
        } else if (event.type === "run.completed" && !usageRecorded) {
          usageRecorded = true;
          try {
            recordChatRunUsage(tenant, runId, true, (event.usage as Record<string, unknown> | undefined) ?? null);
          } catch {
            // The usage ledger never turns a completed proposal into a failure.
          }
        }
      },
    });
    return parseProposal(answer, catalog) ?? fallback();
  } catch {
    return fallback();
  } finally {
    releaseSpend();
  }
}

/**
 * Compatibility wrapper for the retired team screen: template-backed built-in drafts project to
 * modes, while custom drafts project to bot proposals. The unified API is the source of truth.
 */
export async function proposeTeam(tenant: TenantContext, brief: string): Promise<TeamProposal> {
  const response = await proposeUnifiedAgents(tenant, brief);
  const modes = response.drafts.flatMap((draft) => {
    const template = draft.templateId ? listAgentTemplates().find((entry) => entry.id === draft.templateId) : undefined;
    return template?.mode && isProductMode(template.mode) && template.mode !== "chat" ? [template.mode] : [];
  });
  const bots: TeamBotProposal[] = response.drafts
    .filter((draft) => !draft.templateId)
    .slice(0, 3)
    .map((draft) => ({ name: draft.name, role: draft.role, prompt: draft.prompt }));
  return { brief: brief.trim(), modes: [...new Set(modes)].slice(0, 5), bots };
}
