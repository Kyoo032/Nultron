import { describe, expect, it } from "vitest";
import { BUILTIN_AGENT_TEMPLATES, composeAgentTemplateCatalog, findAgentTemplate } from "./templates";
import {
  AGENT_TOOL_GROUPS,
  MAX_INSTALL_DRAFTS,
  UNIFIED_AGENT_CONFIG_KEYS,
  UNIFIED_AGENT_NAME_MAX,
  UNIFIED_AGENT_PROMPT_MAX,
  UNIFIED_AGENT_ROLE_MAX,
  buildUnifiedAgentClosing,
  isAgentModelTier,
  isArchivedVersionConfig,
  normalizeAgentTier,
  proposeAgentsDeterministic,
  provenanceFromConfig,
  sanitizeProposedAgentDraft,
  templateIdFromConfig,
  unifiedAgentSlug,
} from "./unified-agent";
import { FULL_CHAT_TOOLS } from "./virtual-agents";

const catalog = composeAgentTemplateCatalog();

describe("agent tool groups", () => {
  it("covers every FULL_CHAT_TOOLS key exactly once with no missing or duplicate tools", () => {
    const grouped = AGENT_TOOL_GROUPS.flatMap((group) => group.tools);
    expect(grouped).toHaveLength(FULL_CHAT_TOOLS.length);
    expect(new Set(grouped).size).toBe(FULL_CHAT_TOOLS.length);
    expect([...grouped].sort()).toEqual([...FULL_CHAT_TOOLS].sort());
  });
});

describe("model tier guards", () => {
  it("accepts only the three wire tiers", () => {
    expect(isAgentModelTier("fastest")).toBe(true);
    expect(isAgentModelTier("daily")).toBe(true);
    expect(isAgentModelTier("reasoning")).toBe(true);
    expect(isAgentModelTier("cheap")).toBe(false);
    expect(isAgentModelTier(undefined)).toBe(false);
  });

  it("normalizes unknown values to the caller's fallback", () => {
    expect(normalizeAgentTier("reasoning")).toBe("reasoning");
    expect(normalizeAgentTier("bogus")).toBe("daily");
    expect(normalizeAgentTier(null, "fastest")).toBe("fastest");
  });
});

describe("version config interpretation", () => {
  it("treats archived rows and released legacy rows as archived", () => {
    expect(isArchivedVersionConfig({ archived: true })).toBe(true);
    expect(isArchivedVersionConfig({ teamBot: false })).toBe(true);
    expect(isArchivedVersionConfig({ archived: false, teamBot: true })).toBe(false);
    expect(isArchivedVersionConfig(undefined)).toBe(false);
    expect(isArchivedVersionConfig(null)).toBe(false);
  });

  it("reads an explicit template id before falling back to a legacy virtual-agent slug", () => {
    expect(templateIdFromConfig({ template: "pack-legal" }, "va-research")).toBe("pack-legal");
    expect(templateIdFromConfig({}, "va-research")).toBe("research");
    expect(templateIdFromConfig(undefined, "va-legal")).toBe("legal");
    expect(templateIdFromConfig({}, "quick-chat")).toBeNull();
    expect(templateIdFromConfig({}, "va-chat")).toBeNull();
    expect(templateIdFromConfig({}, "custom-agent")).toBeNull();
    expect(templateIdFromConfig({ template: "  " }, "va-finance")).toBe("finance");
  });

  it("derives default, template, and custom provenance", () => {
    expect(provenanceFromConfig(true, { template: "research" }, "quick-chat")).toBe("default");
    expect(provenanceFromConfig(false, { template: "pack-legal" }, "x")).toBe("template:pack-legal");
    expect(provenanceFromConfig(false, {}, "va-research")).toBe("template:research");
    expect(provenanceFromConfig(false, {}, "analyst")).toBe("custom");
  });

  it("exposes the frozen config keys the host and migrations share", () => {
    expect(UNIFIED_AGENT_CONFIG_KEYS).toEqual({
      template: "template",
      templateHash: "templateHash",
      role: "role",
      tier: "tier",
      archived: "archived",
      edited: "edited",
      virtualAgent: "virtualAgent",
      teamBot: "teamBot",
    });
  });
});

describe("unifiedAgentSlug", () => {
  it("makes clean URL-safe slugs", () => {
    expect(unifiedAgentSlug("Tide Analyst")).toBe("tide-analyst");
    expect(unifiedAgentSlug("  Harbor & Co.  ")).toBe("harbor-co");
    expect(unifiedAgentSlug("Finance_Bot!!")).toBe("finance-bot");
    expect(unifiedAgentSlug("!!!")).toBe("agent");
  });

  it("never returns the default slug or a virtual-agent-prefixed slug", () => {
    expect(unifiedAgentSlug("quick-chat")).toBe("custom-quick-chat");
    expect(unifiedAgentSlug("va-research")).toBe("custom-va-research");
    for (const name of ["quick-chat", "va-research", "va-", "Quick Chat"]) {
      const slug = unifiedAgentSlug(name);
      expect(slug).not.toBe("quick-chat");
      expect(slug.startsWith("va-")).toBe(false);
    }
  });

  it("caps the slug at 44 characters without a trailing dash", () => {
    const slug = unifiedAgentSlug(`va-${"x".repeat(80)}`);
    expect(slug.length).toBeLessThanOrEqual(44);
    expect(slug.endsWith("-")).toBe(false);
  });
});

describe("buildUnifiedAgentClosing", () => {
  it("gives the agent's stored name the last word over the desk Soul block", () => {
    const closing = buildUnifiedAgentClosing("Tide Analyst");
    expect(closing).toContain("you are Tide Analyst");
    expect(closing).toContain("Soul block");
    expect(closing).toContain("not you");
  });

  it("collapses whitespace in the stored name", () => {
    expect(buildUnifiedAgentClosing("Tide\nAnalyst")).toContain("you are Tide Analyst");
  });
});

describe("sanitizeProposedAgentDraft", () => {
  it("trims and clamps a valid template-backed draft while preserving the template worker", () => {
    const draft = sanitizeProposedAgentDraft(
      {
        id: "  draft-1  ",
        name: "  Research Lead  ",
        role: "  Checks sources  ",
        rationale: "  The brief needs sourced research.  ",
        prompt: "  Research the question and cite sources.  ",
        templateId: "research",
        suggestedToolKeys: ["research_dossier", "write_file", "not_a_tool"],
        tier: "fastest",
      },
      catalog,
    );
    expect(draft).toEqual({
      id: "draft-1",
      name: "Research Lead",
      role: "Checks sources",
      rationale: "The brief needs sourced research.",
      prompt: "Research the question and cite sources.",
      templateId: "research",
      suggestedToolKeys: ["write_file", "research_dossier"],
      tier: "fastest",
    });
  });

  it("fills an id, role, rationale, template tools, and template tier where safe", () => {
    const draft = sanitizeProposedAgentDraft(
      { name: "Researcher", prompt: "Research carefully.", templateId: "research" },
      catalog,
    );
    const research = findAgentTemplate(catalog, "research");
    expect(draft?.id).toBe("draft-researcher");
    expect(draft?.role).toBe(research?.role);
    expect(draft?.rationale).toBe(research?.guidance.whatItIsFor);
    expect(draft?.suggestedToolKeys).toEqual([...FULL_CHAT_TOOLS]);
    expect(draft?.tier).toBe("reasoning");
  });

  it("caps user-controlled strings", () => {
    const draft = sanitizeProposedAgentDraft(
      {
        name: "n".repeat(100),
        role: "r".repeat(200),
        prompt: "p".repeat(9000),
        rationale: "x".repeat(800),
      },
      catalog,
    );
    expect(draft?.name).toHaveLength(UNIFIED_AGENT_NAME_MAX);
    expect(draft?.role).toHaveLength(UNIFIED_AGENT_ROLE_MAX);
    expect(draft?.prompt).toHaveLength(UNIFIED_AGENT_PROMPT_MAX);
    expect(draft?.rationale).toHaveLength(500);
  });

  it("rejects non-objects, missing essentials, and unknown template ids", () => {
    expect(sanitizeProposedAgentDraft(null, catalog)).toBeNull();
    expect(sanitizeProposedAgentDraft([], catalog)).toBeNull();
    expect(sanitizeProposedAgentDraft({ name: "x" }, catalog)).toBeNull();
    expect(sanitizeProposedAgentDraft({ prompt: "x" }, catalog)).toBeNull();
    expect(sanitizeProposedAgentDraft({ name: "x", prompt: "p", templateId: "missing" }, catalog)).toBeNull();
  });
});

describe("proposeAgentsDeterministic", () => {
  it("is deterministic and returns installable drafts inside the install cap", () => {
    const brief = "Need market research, invoices, and a slide deck for next week's board meeting.";
    const first = proposeAgentsDeterministic(brief, catalog);
    const second = proposeAgentsDeterministic(brief, catalog);
    expect(first).toEqual(second);
    expect(first.drafts.length).toBeLessThanOrEqual(MAX_INSTALL_DRAFTS);
    expect(first.summary).toContain("Matched");
    const templateIds = first.drafts.map((draft) => draft.templateId).filter(Boolean);
    expect(templateIds).toContain("presentations");
    expect(templateIds).toContain("research");
    expect(templateIds).toContain("finance");
    expect(templateIds).toContain("market");
    for (const draft of first.drafts) {
      expect(draft.id.length).toBeGreaterThan(0);
      expect(draft.name.length).toBeLessThanOrEqual(UNIFIED_AGENT_NAME_MAX);
      expect(draft.role.length).toBeLessThanOrEqual(UNIFIED_AGENT_ROLE_MAX);
      expect(draft.rationale.length).toBeGreaterThan(0);
      expect(draft.prompt.length).toBeLessThanOrEqual(UNIFIED_AGENT_PROMPT_MAX);
      for (const tool of draft.suggestedToolKeys) {
        expect(FULL_CHAT_TOOLS).toContain(tool);
      }
      expect(isAgentModelTier(draft.tier)).toBe(true);
    }
  });

  it("falls back to research and documents when no keyword matches", () => {
    const response = proposeAgentsDeterministic("The quick brown fox jumps over the lazy dog.", catalog);
    const templateIds = response.drafts.map((draft) => draft.templateId).filter(Boolean);
    expect(templateIds).toEqual(["research", "documents"]);
    expect(response.drafts.length).toBe(5);
  });

  it("keeps worker-backed template drafts within the ceiling and with their worker", () => {
    const response = proposeAgentsDeterministic("research this market", catalog);
    const research = response.drafts.find((draft) => draft.templateId === "research");
    expect(research?.suggestedToolKeys).toContain("research_dossier");
    for (const tool of research?.suggestedToolKeys ?? []) {
      expect(FULL_CHAT_TOOLS).toContain(tool);
    }
  });

  it("does not depend on the built-in catalog object identity", () => {
    expect(BUILTIN_AGENT_TEMPLATES.length).toBeGreaterThan(0);
    const copy = BUILTIN_AGENT_TEMPLATES.map((template) => ({ ...template }));
    expect(proposeAgentsDeterministic("a legal contract", copy).drafts.some((draft) => draft.templateId === "legal")).toBe(
      true,
    );
  });
});
