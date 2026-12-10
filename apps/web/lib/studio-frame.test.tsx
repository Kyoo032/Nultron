import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BudgetPairingTable } from "@/components/finance-steps/budget/pairing-table";
import { StudioAlert, StudioDisclosure, StudioFrame } from "@/components/studio-frame";

const webRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (...parts: string[]) => readFileSync(join(webRoot, ...parts), "utf8").replace(/\r\n/g, "\n");
const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");

const STUDIO_FILES = [
  "research-studio.tsx",
  "documents-studio.tsx",
  "finance-studio-view.tsx",
  "data-studio.tsx",
  "market-studio.tsx",
  "legal-studio.tsx",
  "meeting-studio.tsx",
  "images-studio.tsx",
  "videos-studio.tsx",
  "music-studio.tsx",
  "edit-studio.tsx",
  "presentations-studio.tsx",
  "education-studio.tsx",
] as const;

const BANNED_NAMED =
  /\b(violet|darkviolet|blueviolet|purple|rebeccapurple|mediumpurple|indigo|magenta|fuchsia|darkmagenta|orchid|darkorchid|mediumorchid|plum|thistle|lavender|lavenderblush|pink|hotpink|deeppink|lightpink|mediumvioletred|palevioletred)\b/i;

describe("v3 StudioFrame and shared studio.css", () => {
  it("retires legacy studio-minimal.css and dashboard-page.css", () => {
    expect(existsSync(join(webRoot, "components", "studio.css"))).toBe(true);
    expect(existsSync(join(webRoot, "components", "studio-minimal.css"))).toBe(false);
    expect(existsSync(join(webRoot, "components", "dashboard-page.css"))).toBe(false);
    const dashboard = read("components", "dashboard-page.tsx");
    expect(dashboard).toContain('import "@/components/studio.css"');
    expect(dashboard).not.toContain("dashboard-page.css");
  });

  it.each(STUDIO_FILES)("migrates %s onto StudioFrame with no legacy studio-minimal.css import", (file) => {
    const source = read("components", file);
    expect(source).toContain('from "@/components/studio-frame"');
    expect(source).toContain("<StudioFrame");
    expect(source).not.toContain("studio-minimal.css");
  });

  it.each([
    ["components/studio.css", ["components", "studio.css"]],
    ["components/voice/voice-view.css", ["components", "voice", "voice-view.css"]],
  ] as const)("%s uses token-only motion, v3 type floor, reduced-motion, and zero banned hues", (_label, path) => {
    const css = stripComments(read(...path));
    expect(css).not.toMatch(BANNED_NAMED);
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");

    // No literal durations or easings on transitions/animations.
    const motionOffenders: string[] = [];
    for (const match of css.matchAll(
      /\b(transition(?:-duration|-delay|-timing-function)?|animation(?:-duration|-delay|-timing-function)?)\s*:\s*([^;]+);/g,
    )) {
      const value = match[2].replace(/var\(\s*--[\w-]+\s*\)/g, "");
      if (/(^|[\s,(])\d*\.?\d+m?s\b/.test(value)) motionOffenders.push(`duration: ${match[0]}`);
      if (/\b(ease|ease-in|ease-out|ease-in-out|linear|step-start|step-end)\b|cubic-bezier\(|steps\(/.test(value)) {
        motionOffenders.push(`easing: ${match[0]}`);
      }
    }
    expect(motionOffenders).toEqual([]);

    // Font sizes come from the v3 type scale (13px floor).
    const fontSizes = [...css.matchAll(/(?:^|[;{\s])font-size\s*:\s*([^;]+);/g)].map((m) => m[1].trim());
    expect(fontSizes.length).toBeGreaterThan(5);
    for (const size of fontSizes) {
      expect(size).toMatch(/^var\(--t-(xs|sm|md|lg|xl|2xl|3xl|4xl)\)$/);
    }
  });

  it("renders StudioFrame, StudioAlert, and StudioDisclosure with v3 data-ui hooks", () => {
    const html = renderToStaticMarkup(
      <StudioFrame
        mode="research"
        title="Research"
        outcome="Ask a question."
        alerts={<StudioAlert tone="danger" testId="test-err">Error</StudioAlert>}
        guardrail="Read-only scope."
      >
        <StudioDisclosure summary="More options" testId="test-more">
          <p>Details</p>
        </StudioDisclosure>
      </StudioFrame>,
    );
    expect(html).toContain('data-ui="studio-frame"');
    expect(html).toContain('data-mode="research"');
    expect(html).toContain('data-testid="research-studio"');
    expect(html).toContain('data-testid="test-err"');
    expect(html).toContain('data-testid="test-more"');
    expect(html).toContain("Read-only scope.");
  });

  it("renders BudgetPairingTable low-confidence chip with v3 warn Badge (--warn-soft + --warn)", () => {
    const html = renderToStaticMarkup(
      <BudgetPairingTable
        state={{
          budget: [{ label: "Marketing", kind: "expense", category: "opex" }],
          actual: [{ label: "Ads", kind: "expense", category: "opex" }],
          pairs: [
            {
              budgetLabel: "Marketing",
              actualLabel: "Ads",
              score: 0.42,
              stage: "meaning",
              candidates: [],
            },
          ],
          periods: [],
          excluded: [],
          embedding: "used",
        }}
        locked={false}
        onPairs={() => {}}
      />,
    );
    expect(html).toContain('data-ui="badge"');
    expect(html).toContain('data-tone="warn"');
    expect(html).toContain('data-testid="budget-pair-chip"');
  });
});
