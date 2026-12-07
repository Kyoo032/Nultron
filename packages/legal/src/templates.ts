import {
  FULL_CHAT_BUDGET,
  MODE_HARNESS_SPECS,
  clampAgentTools,
  computeTemplateVersionHash,
  virtualAgentFor,
  type AgentTemplate,
} from "@agentforge/core";

export const LEGAL_PACK_ID = "legal";

const role = "Legal memo drafter";
const prompt =
  "You are a legal research and drafting agent on the owner's desk. Help with memos, letters, contract reading, and issue-spotting. Quote the exact clause or source you rely on, keep what the text says separate from your reading of it, and flag uncertainty plainly. Do not present output as legal advice or as a substitute for a licensed professional; remind the owner to review before anything is sent or signed.";
const suggestedToolKeys = clampAgentTools([
  "web_search",
  "web_fetch",
  "knowledge_search",
  "past_sessions",
  "list_files",
  "read_file",
  "write_file",
  "edit_file",
  "search_files",
  "build_deck",
  "calculator",
  "datetime",
]);
const mode = "legal" as const;
const agent = virtualAgentFor(mode);
const spec = MODE_HARNESS_SPECS[mode];

export const legalTemplates: readonly AgentTemplate[] = Object.freeze([
  {
    id: "pack-legal",
    label: "Legal Memo Starter",
    role,
    prompt,
    suggestedToolKeys,
    recommendedModel: "reasoning",
    mode,
    source: LEGAL_PACK_ID,
    versionHash: computeTemplateVersionHash({ role, prompt, suggestedToolKeys }),
    conversation: agent.conversation,
    loop: spec.loop,
    skills: spec.skills,
    repairRounds: spec.repairRounds,
    budget: { maxSteps: FULL_CHAT_BUDGET.maxSteps, maxToolCalls: FULL_CHAT_BUDGET.maxToolCalls },
    guidance: {
      whatItIsFor: "Drafting legal memos, letters, contract comparisons, clause summaries, and issue-spotting notes.",
      whenToPick: "Pick it when legal wording must be quoted and separated carefully from interpretation or next-step advice.",
      sampleAsks: [
        "Draft a memo on the termination rights in this agreement and quote each clause.",
        "Compare these two contracts and list every obligation that changed.",
        "Write a plain-language summary of this terms sheet with open questions for counsel.",
      ],
    },
  },
]);
