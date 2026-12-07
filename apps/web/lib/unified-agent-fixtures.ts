import type { AgentTemplate, UnifiedAgentView } from "@agentforge/core";

/** Shared row factory for renderer tests: a complete host-shaped unified agent with overrides. */
export function unifiedAgentFixture(over: Partial<UnifiedAgentView> = {}): UnifiedAgentView {
  const slug = over.slug ?? "researcher";
  return {
    id: over.id ?? `agent-${slug}`,
    slug,
    name: over.name ?? "Researcher",
    description: "",
    role: "Research analyst",
    prompt: "Research carefully and cite sources.",
    tier: "daily",
    model: "",
    toolKeys: ["web_search", "research_dossier"],
    requiredTools: [],
    worker: null,
    conversation: "harness",
    loop: "agent",
    skills: [],
    repairRounds: 0,
    budget: { maxSteps: 8, maxToolCalls: 8 },
    templateId: null,
    templateLabel: null,
    templateHash: null,
    templateUpdated: false,
    mode: null,
    provenance: "custom",
    isDefault: false,
    edited: false,
    createdByUserId: "user-1",
    canEdit: true,
    canDelete: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

export function defaultAgentFixture(over: Partial<UnifiedAgentView> = {}): UnifiedAgentView {
  return unifiedAgentFixture({
    id: "agent-quick-chat",
    slug: "quick-chat",
    name: "Nultron",
    role: "General assistant",
    prompt: "Help the owner.",
    toolKeys: [],
    mode: "chat",
    provenance: "default",
    isDefault: true,
    canEdit: false,
    canDelete: false,
    ...over,
  });
}

export function templateFixture(over: Partial<AgentTemplate> = {}): AgentTemplate {
  return {
    id: "research",
    label: "Research",
    role: "Research analyst",
    prompt: "Template prompt",
    suggestedToolKeys: ["web_search", "research_dossier"],
    worker: "research_dossier",
    recommendedModel: "reasoning",
    mode: "research",
    source: "builtin",
    versionHash: "hash-1",
    conversation: "harness",
    loop: "agent",
    skills: [],
    repairRounds: 1,
    budget: { maxSteps: 8, maxToolCalls: 8 },
    guidance: {
      whatItIsFor: "Sourced research reports.",
      whenToPick: "Pick it when sources matter.",
      sampleAsks: ["Research three competitors."],
    },
    ...over,
  };
}
