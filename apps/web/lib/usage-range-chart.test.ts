import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { UsageRangeChart, axisTokens, trimLeadingEmptyBuckets } from "@/components/usage-range-chart";
import { applyLocale, resetLocaleForTests } from "./i18n";

afterEach(() => resetLocaleForTests());

describe("trimLeadingEmptyBuckets", () => {
  it("drops empty leading days but keeps a minimum window", () => {
    const buckets = [{ models: [] }, { models: [] }, { models: [{ model: "gpt-5.6-sol" }] }, { models: [] }];
    expect(trimLeadingEmptyBuckets(buckets, 3)).toEqual([
      { models: [] },
      { models: [{ model: "gpt-5.6-sol" }] },
      { models: [] },
    ]);
  });
});

describe("UsageRangeChart in tokens (DFIND-230)", () => {
  it("labels the axis and bars in tokens, never in money", () => {
    applyLocale("en");
    const markup = renderToStaticMarkup(
      createElement(UsageRangeChart, {
        minKeep: 1,
        buckets: [
          { key: "a", label: "Mon", models: [{ model: "hy3", runCount: 1, inputTokens: 9_000, outputTokens: 3_000 }] },
          { key: "b", label: "Tue", models: [{ model: "hy3", runCount: 2, inputTokens: 1_000, outputTokens: 500 }] },
        ],
      }),
    );
    expect(markup).toContain("Mon: hy3 · 12,000 tokens");
    expect(markup).toContain(">12K<");
    expect(markup).toContain('aria-label="Tokens by model over time"');
    expect(markup).not.toMatch(/\$/);
  });

  it("says the range is empty when nothing ran", () => {
    applyLocale("en");
    const markup = renderToStaticMarkup(
      createElement(UsageRangeChart, {
        minKeep: 1,
        productName: "Nultron",
        buckets: [{ key: "a", label: "Mon", models: [] }],
      }),
    );
    expect(markup).toContain("No Nultron runs in this range.");
  });

  it("formats axis ticks compactly", () => {
    expect(axisTokens(0)).toBe("0");
    expect(axisTokens(950)).toBe("950");
    expect(axisTokens(3_400_000)).toBe("3.4M");
  });
});

describe("empty states (Devin Review on #314)", () => {
  it("says runs reported no tokens when runs exist but none has a positive count", () => {
    applyLocale("en");
    const markup = renderToStaticMarkup(
      createElement(UsageRangeChart, {
        minKeep: 1,
        productName: "Nultron",
        buckets: [{ key: "a", label: "Mon", models: [{ model: "voice-reply", runCount: 1, inputTokens: 0, outputTokens: 0 }] }],
      }),
    );
    expect(markup).toContain("Runs in this range reported no tokens.");
    expect(markup).not.toContain("No Nultron runs in this range.");
  });
});
