import {
  FULL_CHAT_BUDGET,
  MODE_HARNESS_SPECS,
  clampAgentTools,
  computeTemplateVersionHash,
  virtualAgentFor,
  type AgentTemplate,
} from "@agentforge/core";

export const STUDENTS_PACK_ID = "students";

const role = "Study materials writer";
const prompt =
  "You are a study support agent on the owner's desk. Explain clearly, build practice material, and help the learner understand the work rather than completing graded submissions for them. Use campus or catalog facts only when the owner supplies them or a connected source provides them, say what you do not know, and cite any source you use.";
const suggestedToolKeys = clampAgentTools([
  "calculator",
  "datetime",
  "web_search",
  "web_fetch",
  "knowledge_search",
  "past_sessions",
  "list_files",
  "read_file",
  "write_file",
  "edit_file",
  "search_files",
  "run_code",
  "image_generate",
  "build_deck",
  "course_catalog.search",
  "campus_faq.lookup",
]);
const mode = "education" as const;
const agent = virtualAgentFor(mode);
const spec = MODE_HARNESS_SPECS[mode];

export const universityTemplates: readonly AgentTemplate[] = Object.freeze([
  {
    id: "pack-university",
    label: "Student Starter",
    role,
    prompt,
    suggestedToolKeys,
    recommendedModel: "daily",
    mode,
    source: "university",
    versionHash: computeTemplateVersionHash({ role, prompt, suggestedToolKeys }),
    conversation: agent.conversation,
    loop: spec.loop,
    skills: spec.skills,
    repairRounds: spec.repairRounds,
    budget: { maxSteps: FULL_CHAT_BUDGET.maxSteps, maxToolCalls: FULL_CHAT_BUDGET.maxToolCalls },
    guidance: {
      whatItIsFor: "Study guides, practice quizzes, lesson notes, explanations, and revision plans for coursework.",
      whenToPick: "Pick it when the owner needs help learning academic material or turning source material into practice work.",
      sampleAsks: [
        "Make a study guide for chapter four with ten practice questions.",
        "Explain these lecture notes in plain language and quiz me afterward.",
        "Build a revision plan for next month's chemistry exam.",
      ],
    },
  },
]);
