import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { PRODUCT_MODE_IDS } from "./product-modes";
import { MODE_HARNESS_SPECS } from "../harness/specs";
import {
  BUILTIN_AGENT_TEMPLATES,
  clampAgentTools,
  composeAgentTemplateCatalog,
  computeTemplateVersionHash,
  findAgentTemplate,
} from "./templates";
import { FULL_CHAT_TOOLS, SPECIALTIES, virtualAgentFor } from "./virtual-agents";

describe("built-in agent templates", () => {
  it("derives one template for each non-chat specialist mode in product catalog order", () => {
    const modes = PRODUCT_MODE_IDS.filter((mode) => mode !== "chat");
    expect(BUILTIN_AGENT_TEMPLATES).toHaveLength(13);
    expect(BUILTIN_AGENT_TEMPLATES.map((template) => template.id)).toEqual(modes);
    expect(BUILTIN_AGENT_TEMPLATES.map((template) => template.mode)).toEqual(modes);
  });

  it("carries the virtual agent prompt, harness metadata, full chat ceiling, and worker from the specialty", () => {
    for (const template of BUILTIN_AGENT_TEMPLATES) {
      const mode = template.mode;
      expect(mode).toBeDefined();
      if (!mode || mode === "chat") {
        continue;
      }
      const agent = virtualAgentFor(mode);
      const spec = MODE_HARNESS_SPECS[mode];
      expect(template.prompt, template.id).toBe(agent.prompt);
      expect(template.suggestedToolKeys, template.id).toEqual([...FULL_CHAT_TOOLS]);
      expect(template.worker, template.id).toBe(SPECIALTIES[mode].worker);
      expect(template.conversation, template.id).toBe(agent.conversation);
      expect(template.loop, template.id).toBe(spec.loop);
      expect(template.skills, template.id).toBe(spec.skills);
      expect(template.repairRounds, template.id).toBe(spec.repairRounds);
      expect(template.budget, template.id).toEqual({
        maxSteps: agent.budget.maxSteps,
        maxToolCalls: agent.budget.maxToolCalls,
      });
      expect(template.source, template.id).toBe("builtin");
    }
  });

  it("uses reasoning only for research, finance, legal, and data", () => {
    for (const template of BUILTIN_AGENT_TEMPLATES) {
      const reasoning = ["research", "finance", "legal", "data"].includes(template.id);
      expect(template.recommendedModel, template.id).toBe(reasoning ? "reasoning" : "daily");
    }
  });

  it("gives every template concrete guidance with sample asks and no industry-specific nouns in core", () => {
    for (const template of BUILTIN_AGENT_TEMPLATES) {
      expect(template.guidance.whatItIsFor.length, template.id).toBeGreaterThan(20);
      expect(template.guidance.whenToPick.length, template.id).toBeGreaterThan(20);
      expect(template.guidance.sampleAsks.length, template.id).toBeGreaterThanOrEqual(2);
      for (const ask of template.guidance.sampleAsks) {
        expect(ask.length, `${template.id} sample`).toBeGreaterThan(20);
      }
    }
    const blob = JSON.stringify(BUILTIN_AGENT_TEMPLATES);
    expect(blob).not.toMatch(/\bstudent\b/i);
    expect(blob).not.toMatch(/\bcourse\b/i);
    expect(blob).not.toMatch(/\bcampus\b/i);
  });

  it("stores the hash of the template role, prompt, tools, and worker", () => {
    for (const template of BUILTIN_AGENT_TEMPLATES) {
      expect(template.versionHash, template.id).toBe(
        computeTemplateVersionHash({
          role: template.role,
          prompt: template.prompt,
          suggestedToolKeys: template.suggestedToolKeys,
          ...(template.worker ? { worker: template.worker } : {}),
        }),
      );
      expect(template.versionHash, template.id).toMatch(/^[0-9a-f]{16}$/);
    }
  });
});

describe("computeTemplateVersionHash", () => {
  it("is deterministic and changes when any versioned field changes", () => {
    const input = { role: "Research analyst", prompt: "Research carefully.", suggestedToolKeys: ["web_search"] };
    const hash = computeTemplateVersionHash(input);
    expect(computeTemplateVersionHash(input)).toBe(hash);
    expect(computeTemplateVersionHash({ ...input, role: "Writer" })).not.toBe(hash);
    expect(computeTemplateVersionHash({ ...input, prompt: "Research differently." })).not.toBe(hash);
    expect(computeTemplateVersionHash({ ...input, suggestedToolKeys: ["web_fetch"] })).not.toBe(hash);
    expect(computeTemplateVersionHash({ ...input, worker: "research_dossier" })).not.toBe(hash);
  });
});

describe("template catalog composition", () => {
  it("puts built-ins first and keeps the first template for a duplicate id", () => {
    const research = BUILTIN_AGENT_TEMPLATES.find((template) => template.id === "research");
    expect(research).toBeDefined();
    if (!research) {
      return;
    }
    const custom = { ...research, id: "pack-custom", label: "Custom" };
    const duplicate = { ...research, label: "Duplicate research" };
    const catalog = composeAgentTemplateCatalog([duplicate, custom]);
    expect(catalog.filter((template) => template.id === "research")).toHaveLength(1);
    expect(findAgentTemplate(catalog, "research")?.label).toBe(research.label);
    expect(findAgentTemplate(catalog, "pack-custom")?.label).toBe("Custom");
    expect(catalog[0]?.id).toBe(BUILTIN_AGENT_TEMPLATES[0]?.id);
  });

  it("finds only the exact template id", () => {
    const catalog = composeAgentTemplateCatalog();
    expect(findAgentTemplate(catalog, "research")?.id).toBe("research");
    expect(findAgentTemplate(catalog, "researcher")).toBeUndefined();
    expect(findAgentTemplate(catalog, "")).toBeUndefined();
  });
});

describe("clampAgentTools", () => {
  it("defaults to the full chat ceiling without a template and never returns duplicates", () => {
    expect(clampAgentTools(undefined)).toEqual([...FULL_CHAT_TOOLS]);
    expect(clampAgentTools(["write_file", "write_file", "not_a_tool"])).toEqual(["write_file"]);
  });

  it("uses template suggestions when requested tools are omitted", () => {
    const template = { suggestedToolKeys: ["write_file", "not_a_tool", "web_search"] };
    expect(clampAgentTools(undefined, template)).toEqual(["web_search", "write_file"]);
  });

  it("always preserves a valid template worker even when the request removes it", () => {
    const template = { suggestedToolKeys: ["web_search"], worker: "research_dossier" };
    expect(clampAgentTools(["calculator"], template)).toEqual(["calculator", "research_dossier"]);
    expect(clampAgentTools([], template)).toEqual(["research_dossier"]);
  });

  it("drops a template worker outside the host ceiling instead of widening", () => {
    const template = { suggestedToolKeys: ["web_search"], worker: "outside_worker" };
    expect(clampAgentTools(undefined, template)).toEqual(["web_search"]);
  });

  it("never widens beyond FULL_CHAT_TOOLS and always preserves valid worker tools", () => {
    const workers = ["research_dossier", "finance_task", "outside_worker"] as const;
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom(...FULL_CHAT_TOOLS, "not_a_tool", "", "course_catalog.search"), { maxLength: 32 }),
        fc.constantFrom(...workers),
        fc.boolean(),
        (requested, worker, workerInRequest) => {
          const template = { suggestedToolKeys: ["web_search", worker], worker };
          const asked = workerInRequest ? [...requested, worker] : requested;
          const result = clampAgentTools(asked, template);
          expect(new Set(result).size).toBe(result.length);
          for (const key of result) {
            expect(FULL_CHAT_TOOLS).toContain(key);
          }
          if (FULL_CHAT_TOOLS.includes(worker)) {
            expect(result).toContain(worker);
          } else {
            expect(result).not.toContain(worker);
          }
          for (const key of result) {
            if (key !== worker) {
              expect(asked).toContain(key);
            }
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});
