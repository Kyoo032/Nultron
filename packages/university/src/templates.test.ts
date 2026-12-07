import { describe, expect, it } from "vitest";
import { FULL_CHAT_TOOLS, computeTemplateVersionHash } from "@agentforge/core";
import { STUDENTS_PACK_ID, universityTemplates } from "./templates";
import { registerUniversityTools } from "./register";

describe("university templates", () => {
  it("offers one student starter that coexists with the built-in education agent", () => {
    expect(STUDENTS_PACK_ID).toBe("students");
    expect(universityTemplates).toHaveLength(1);
    const template = universityTemplates[0];
    expect(template?.id).toBe("pack-university");
    expect(template?.label).toBe("Student Starter");
    expect(template?.mode).toBe("education");
    expect(template?.source).toBe("university");
    expect(template?.recommendedModel).toBe("daily");
  });

  it("clamps campus-only tool names out of the suggested unified-agent ceiling", () => {
    const template = universityTemplates[0];
    expect(new Set(template?.suggestedToolKeys).size).toBe(template?.suggestedToolKeys.length);
    for (const tool of template?.suggestedToolKeys ?? []) {
      expect(FULL_CHAT_TOOLS).toContain(tool);
    }
    expect(template?.suggestedToolKeys).not.toContain("course_catalog.search");
    expect(template?.suggestedToolKeys).not.toContain("campus_faq.lookup");
    expect(template?.suggestedToolKeys).toContain("web_search");
    expect(template?.suggestedToolKeys).toContain("write_file");
  });

  it("leaves the university tool registration export untouched", () => {
    expect(typeof registerUniversityTools).toBe("function");
  });

  it("carries full guidance and a matching deterministic version hash", () => {
    const template = universityTemplates[0];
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
    const blob = JSON.stringify(universityTemplates);
    expect(blob).not.toMatch(/Harbor State/i);
    expect(blob).not.toMatch(/Course Tutor/i);
  });
});
