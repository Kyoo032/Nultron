import { PRODUCT_MODE_IDS, productModeLabel, type ProductMode } from "./product-modes";
import { MODE_HARNESS_SPECS } from "../harness/specs";
import type { HarnessSkill } from "../harness/mode-skills";
import type { HarnessLoop } from "../harness/spec";
import {
  FULL_CHAT_TOOLS,
  SPECIALTIES,
  virtualAgentFor,
  type ModeAgentId,
  type VirtualAgentConversation,
} from "./virtual-agents";

export type AgentModelTier = "fastest" | "daily" | "reasoning";

export type AgentTemplateGuidance = {
  readonly whatItIsFor: string;
  readonly whenToPick: string;
  readonly sampleAsks: readonly string[];
};

export type AgentTemplate = {
  readonly id: string;
  readonly label: string;
  readonly role: string;
  readonly prompt: string;
  readonly suggestedToolKeys: readonly string[];
  readonly worker?: string;
  readonly recommendedModel: AgentModelTier;
  readonly mode?: ProductMode;
  readonly source: string;
  readonly versionHash: string;
  readonly conversation: VirtualAgentConversation;
  readonly loop: HarnessLoop;
  readonly skills: readonly HarnessSkill[];
  readonly repairRounds: number;
  readonly budget: { readonly maxSteps: number; readonly maxToolCalls: number };
  readonly guidance: AgentTemplateGuidance;
};

export function computeTemplateVersionHash(input: {
  role: string;
  prompt: string;
  suggestedToolKeys: readonly string[];
  worker?: string;
}): string {
  const payload = JSON.stringify({
    role: input.role,
    prompt: input.prompt,
    suggestedToolKeys: [...input.suggestedToolKeys],
    worker: input.worker ?? null,
  });
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let index = 0; index < payload.length; index += 1) {
    hash ^= BigInt(payload.charCodeAt(index));
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, "0");
}

const TEMPLATE_ROLES: Readonly<Record<ModeAgentId, string>> = {
  documents: "Document writer",
  research: "Research analyst",
  finance: "Finance analyst",
  data: "Data analyst",
  market: "Market watcher",
  legal: "Contract reader",
  meeting: "Meeting summarizer",
  images: "Image designer",
  videos: "Video planner",
  music: "Music writer",
  edit: "Edit planner",
  presentations: "Deck builder",
  education: "Learning materials writer",
};

const TEMPLATE_GUIDANCE: Readonly<Record<ModeAgentId, AgentTemplateGuidance>> = {
  documents: {
    whatItIsFor: "Writing complete briefs, reports, letters, proposals, and polished Markdown documents.",
    whenToPick: "Pick it when the deliverable is a written document rather than a quick answer or a source review.",
    sampleAsks: [
      "Draft a two-page project proposal from these notes.",
      "Rewrite this letter so it is direct and professional.",
      "Turn the attached outline into a clean report and save it as a file.",
    ],
  },
  research: {
    whatItIsFor: "Sourced research reports, briefings, comparisons, and dossiers built from current web sources.",
    whenToPick: "Pick it when the answer needs sources checked across the web rather than a quick fact lookup.",
    sampleAsks: [
      "Research three competitors and cite the source for every claim.",
      "Write a briefing on the current state of small-business inventory software.",
      "Check what changed in this market over the last month.",
    ],
  },
  finance: {
    whatItIsFor: "Budgets, ratios, cash-flow readings, invoice checks, and financial write-ups with figures computed in code.",
    whenToPick: "Pick it when attached numbers or financial facts must be calculated exactly and explained without invented figures.",
    sampleAsks: [
      "Review this cash-flow spreadsheet and tell me which month runs short.",
      "Calculate the gross margin in the attached invoice data.",
      "Draft a budget note from these figures and flag every missing input.",
    ],
  },
  data: {
    whatItIsFor: "Tables, spreadsheets, CSV files, and operational datasets analyzed with code instead of guesses.",
    whenToPick: "Pick it when the answer depends on querying, joining, grouping, or checking rows in a file.",
    sampleAsks: [
      "Analyze this CSV and show the five largest changes month over month.",
      "Find duplicate rows in the attached table.",
      "Summarize this dataset and save the cleaned result.",
    ],
  },
  market: {
    whatItIsFor: "Market prices, competitor movement, industry news, and dated snapshots of fast-changing public information.",
    whenToPick: "Pick it when freshness matters and every figure needs a time, source, and plain uncertainty note.",
    sampleAsks: [
      "Check current prices for these three materials and cite each source.",
      "Summarize competitor announcements from this week.",
      "Track what moved in our industry today and separate fact from interpretation.",
    ],
  },
  legal: {
    whatItIsFor: "Contract reading, clause comparison, issue spotting, and plain-language summaries of legal documents.",
    whenToPick: "Pick it when the exact wording of an agreement matters and the answer must quote the clause it relies on.",
    sampleAsks: [
      "Read this agreement and list the termination clauses with quotes.",
      "Compare these two contracts and flag every obligation that changed.",
      "Summarize the risks in this terms document without calling it legal advice.",
    ],
  },
  meeting: {
    whatItIsFor: "Transcripts and notes turned into minutes, decisions, action items, owners, and dates.",
    whenToPick: "Pick it after a call or meeting when names and commitments must be preserved exactly.",
    sampleAsks: [
      "Turn this transcript into minutes with decisions and action owners.",
      "Extract every deadline from these meeting notes.",
      "Write a follow-up message that lists what each person agreed to do.",
    ],
  },
  images: {
    whatItIsFor: "Pictures, illustrations, logos, visual concepts, and detailed image-generation briefs.",
    whenToPick: "Pick it when the owner wants a visual asset or needs help making the visual brief precise.",
    sampleAsks: [
      "Create a clean product illustration on a white background.",
      "Write three visual directions for a launch graphic.",
      "Make an image of a compact home office at sunrise.",
    ],
  },
  videos: {
    whatItIsFor: "Short clips, shot concepts, motion tests, and precise video-generation prompts.",
    whenToPick: "Pick it when the deliverable is a brief moving shot rather than a full edit plan.",
    sampleAsks: [
      "Generate a six-second clip of steam rising from a coffee cup.",
      "Write a shot brief for a product reveal video.",
      "Make a calm looping clip for a website header.",
    ],
  },
  music: {
    whatItIsFor: "Lyrics, song structures, style references, jingles, and music briefs ready for a music tool or studio.",
    whenToPick: "Pick it when the work is words, structure, or direction for music rather than audio mixing.",
    sampleAsks: [
      "Write a thirty-second upbeat jingle about weekend deliveries.",
      "Draft verse and chorus lyrics for a reflective acoustic song.",
      "Create a music style brief for a quiet product film.",
    ],
  },
  edit: {
    whatItIsFor: "Video editing plans, cut lists, caption structures, shot ordering, and revision notes.",
    whenToPick: "Pick it when raw footage or a rough timeline needs a concrete editing plan.",
    sampleAsks: [
      "Plan a thirty-second cut from these five clips.",
      "Write captions and shot timing for this product demo.",
      "Review this edit outline and remove the slow section.",
    ],
  },
  presentations: {
    whatItIsFor: "Slide decks, pitch narratives, speaker notes, and concise presentation outlines.",
    whenToPick: "Pick it when the owner needs a deck with one claim per slide, not a long document pasted onto slides.",
    sampleAsks: [
      "Build a ten-slide investor update from these notes.",
      "Turn this report into a five-slide briefing deck.",
      "Write speaker notes for a product demo presentation.",
    ],
  },
  education: {
    whatItIsFor: "Lesson plans, quizzes, study guides, explanations, and practice material matched to a named level.",
    whenToPick: "Pick it when the deliverable teaches a topic or checks understanding with clear answers.",
    sampleAsks: [
      "Build a twenty-minute fractions quiz with an answer key.",
      "Make a beginner study guide for reading balance sheets.",
      "Explain photosynthesis as a one-page practice handout.",
    ],
  },
};

const REASONING_TEMPLATE_MODES: readonly ModeAgentId[] = ["research", "finance", "legal", "data"];

function builtInTemplate(mode: ModeAgentId): AgentTemplate {
  const agent = virtualAgentFor(mode);
  const spec = MODE_HARNESS_SPECS[mode];
  const role = TEMPLATE_ROLES[mode];
  const suggestedToolKeys = [...FULL_CHAT_TOOLS];
  const worker = SPECIALTIES[mode].worker;
  return {
    id: mode,
    label: productModeLabel(mode),
    role,
    prompt: agent.prompt,
    suggestedToolKeys,
    ...(worker ? { worker } : {}),
    recommendedModel: REASONING_TEMPLATE_MODES.includes(mode) ? "reasoning" : "daily",
    mode,
    source: "builtin",
    versionHash: computeTemplateVersionHash({ role, prompt: agent.prompt, suggestedToolKeys, ...(worker ? { worker } : {}) }),
    conversation: agent.conversation,
    loop: spec.loop,
    skills: spec.skills,
    repairRounds: spec.repairRounds,
    budget: { maxSteps: agent.budget.maxSteps, maxToolCalls: agent.budget.maxToolCalls },
    guidance: TEMPLATE_GUIDANCE[mode],
  };
}

export const BUILTIN_AGENT_TEMPLATES: readonly AgentTemplate[] = Object.freeze(
  PRODUCT_MODE_IDS.filter((mode): mode is ModeAgentId => mode !== "chat").map(builtInTemplate),
);

export function composeAgentTemplateCatalog(...extra: readonly (readonly AgentTemplate[])[]): readonly AgentTemplate[] {
  const seen = new Set<string>();
  const catalog: AgentTemplate[] = [];
  for (const template of [...BUILTIN_AGENT_TEMPLATES, ...extra.flat()]) {
    if (seen.has(template.id)) {
      continue;
    }
    seen.add(template.id);
    catalog.push(template);
  }
  return catalog;
}

export function findAgentTemplate(catalog: readonly AgentTemplate[], id: string): AgentTemplate | undefined {
  return catalog.find((template) => template.id === id);
}

export function clampAgentTools(
  requested: readonly string[] | undefined,
  template?: Pick<AgentTemplate, "suggestedToolKeys" | "worker">,
): string[] {
  const asked = new Set(requested ?? template?.suggestedToolKeys ?? FULL_CHAT_TOOLS);
  if (template?.worker && FULL_CHAT_TOOLS.includes(template.worker)) {
    asked.add(template.worker);
  }
  return FULL_CHAT_TOOLS.filter((key) => asked.has(key));
}
