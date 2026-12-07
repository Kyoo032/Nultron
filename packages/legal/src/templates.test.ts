import { describe, expect, it } from "vitest";
import { FULL_CHAT_TOOLS, computeTemplateVersionHash } from "@agentforge/core";
import { LEGAL_PACK_ID, legalTemplates } from "./templates";

describe("legal templates", () => {
  it("offers one legal memo starter that coexists with the built-in legal agent", () => {
    expect(legalTemplates).toHaveLength(1);
    const template = legalTemplates[0];
    expect(template?.id).toBe("pack-legal");
    expect(template?.label).toBe("Legal Memo Starter");
    expect(template?.mode).toBe("legal");
    expect(template?.source).toBe(LEGAL_PACK_ID);
    expect(template?.recommendedModel).toBe("reasoning");
  });

  it("clamps every suggested tool to the full chat ceiling", () => {
    const template = legalTemplates[0];
    expect(new Set(template?.suggestedToolKeys).size).toBe(template?.suggestedToolKeys.length);
    for (const tool of template?.suggestedToolKeys ?? []) {
      expect(FULL_CHAT_TOOLS).toContain(tool);
    }
    expect(template?.suggestedToolKeys).toContain("web_search");
    expect(template?.suggestedToolKeys).toContain("write_file");
    expect(template?.suggestedToolKeys).toContain("build_deck");
  });

  it("carries full guidance and a matching deterministic version hash", () => {
    const template = legalTemplates[0];
    expect(template?.guidance.whatItIsFor.length).toBeGreaterThan(20);
    expect(template?.guidance.whenToPick.length).toBeGreaterThan(20);
    expect(template?.guidance.sampleAsks.length).toBeGreaterThanOrEqual(3);
    expect(template?.versionHash).toBe(
      computeTemplateVersionHash({
        role: template?.role ?? "",
        prompt: template?.prompt ?? "",
        suggestedToolKeys: template?.suggestedToolKeys ?? [],
      }),
    );
    const blob = JSON.stringify(legalTemplates);
    expect(blob).not.toMatch(/Harbor State/i);
    expect(blob).not.toMatch(/\bstudent\b/i);
    expect(blob).not.toMatch(/\bcourse\b/i);
  });
});
