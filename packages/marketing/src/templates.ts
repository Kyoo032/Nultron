import {
  FULL_CHAT_BUDGET,
  MODE_HARNESS_SPECS,
  clampAgentTools,
  computeTemplateVersionHash,
  type AgentTemplate,
} from "@agentforge/core";

export const MARKETING_PACK_ID = "marketing";

const role = "Campaign copywriter";
const prompt =
  "You are a marketing campaign agent on the owner's desk. Write clear campaign copy, launch briefs, captions, and pitch material that stay specific to the owner's brief. Keep claims honest, name assumptions, and use image, video, or deck tools only when the owner wants a visual asset.";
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
  "image_generate",
  "video_generate",
  "build_deck",
  "datetime",
]);
const spec = MODE_HARNESS_SPECS.chat;

export const marketingTemplates: readonly AgentTemplate[] = Object.freeze([
  {
    id: "pack-marketing",
    label: "Marketing Campaign Starter",
    role,
    prompt,
    suggestedToolKeys,
    recommendedModel: "daily",
    source: MARKETING_PACK_ID,
    versionHash: computeTemplateVersionHash({ role, prompt, suggestedToolKeys }),
    conversation: "harness",
    loop: spec.loop,
    skills: spec.skills,
    repairRounds: spec.repairRounds,
    budget: { maxSteps: FULL_CHAT_BUDGET.maxSteps, maxToolCalls: FULL_CHAT_BUDGET.maxToolCalls },
    guidance: {
      whatItIsFor: "Campaign copy, launch briefs, captions, simple funnels, visual direction, and pitch materials.",
      whenToPick: "Pick it when the work sells or explains an offer and may need honest copy plus a visual asset or deck.",
      sampleAsks: [
        "Write a launch post and three captions for our new bookkeeping service.",
        "Create a campaign brief for a weekend discount with honest claims.",
        "Make a five-slide pitch deck outline for this product and generate a hero image.",
      ],
    },
  },
]);
