import { describe, expect, it } from "vitest";
import { FULL_CHAT_TOOLS, computeTemplateVersionHash } from "@agentforge/core";
import { MARKETING_PACK_ID, marketingTemplates } from "./templates";

describe("marketing templates", () => {
  it("offers one campaign starter without replacing a built-in specialist", () => {
    expect(marketingTemplates).toHaveLength(1);
    const template = marketingTemplates[0];
    expect(template?.id).toBe("pack-marketing");
    expect(template?.label).toBe("Marketing Campaign Starter");
    expect(template?.mode).toBeUndefined();
    expect(template?.source).toBe(MARKETING_PACK_ID);
    expect(template?.recommendedModel).toBe("daily");
  });

  it("keeps visual and writing tools inside the full chat ceiling", () => {
    const template = marketingTemplates[0];
    expect(new Set(template?.suggestedToolKeys).size).toBe(template?.suggestedToolKeys.length);
    for (const tool of template?.suggestedToolKeys ?? []) {
      expect(FULL_CHAT_TOOLS).toContain(tool);
    }
    expect(template?.suggestedToolKeys).toContain("image_generate");
    expect(template?.suggestedToolKeys).toContain("video_generate");
    expect(template?.suggestedToolKeys).toContain("build_deck");
  });

  it("carries full guidance and a matching deterministic version hash", () => {
    const template = marketingTemplates[0];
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
    const blob = JSON.stringify(marketingTemplates);
    expect(blob).not.toMatch(/Harbor State/i);
    expect(blob).not.toMatch(/\bstudent\b/i);
    expect(blob).not.toMatch(/\bcourse\b/i);
  });
});
