import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { DELEGATE_EXCLUDED_TOOLS, delegateToolKeys } from "./delegation";
import { BUILTIN_AGENT_TEMPLATES, clampAgentTools } from "./templates";
import { unifiedAgentSlug } from "./unified-agent";
import { FULL_CHAT_TOOLS } from "./virtual-agents";

const CEILING = new Set<string>(FULL_CHAT_TOOLS);
const HOSTILE_TOOL_KEYS = [
  "run_sql",
  "music_generate",
  "shell_exec",
  "admin_override",
  "__proto__",
  "constructor",
  "",
  " ",
];

const toolKeyArb = fc.oneof(
  fc.constantFrom(...FULL_CHAT_TOOLS),
  fc.constantFrom(...HOSTILE_TOOL_KEYS),
  fc.string({ maxLength: 32 }),
);

const templateArb = fc.oneof(
  fc.constant(undefined),
  fc.constantFrom(...BUILTIN_AGENT_TEMPLATES),
);

describe("unified agent tool ceiling and slug properties", () => {
  it("clampAgentTools never widens beyond FULL_CHAT_TOOLS, deduplicates, preserves required workers, and is idempotent", () => {
    fc.assert(
      fc.property(fc.array(toolKeyArb, { maxLength: 40 }), templateArb, (requested, template) => {
        const clamped = clampAgentTools(requested, template);
        expect(clamped.every((key) => CEILING.has(key))).toBe(true);
        expect(new Set(clamped).size).toBe(clamped.length);
        if (template?.worker) {
          expect(clamped).toContain(template.worker);
        }
        expect(clampAgentTools(clamped, template)).toEqual(clamped);
      }),
    );
  });

  it("delegateToolKeys after clampAgentTools never re-admits delegate, paid media, or non-ceiling tools", () => {
    fc.assert(
      fc.property(fc.array(toolKeyArb, { maxLength: 40 }), templateArb, (requested, template) => {
        const delegated = delegateToolKeys({ tools: clampAgentTools(requested, template) });
        expect(delegated.every((key) => CEILING.has(key))).toBe(true);
        for (const excluded of DELEGATE_EXCLUDED_TOOLS) {
          expect(delegated).not.toContain(excluded);
        }
        if (template?.worker) {
          expect(delegated).toContain(template.worker);
        }
      }),
    );
  });

  it("unifiedAgentSlug always returns a bounded safe slug and never collides with quick-chat or va-*", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 120 }), (rawName) => {
        const slug = unifiedAgentSlug(rawName);
        expect(slug.length).toBeGreaterThan(0);
        expect(slug.length).toBeLessThanOrEqual(44);
        expect(slug).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
        expect(slug).not.toBe("quick-chat");
        expect(slug).not.toBe("va");
        expect(slug.startsWith("va-")).toBe(false);
      }),
    );
  });
});
