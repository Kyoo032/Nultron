import { describe, expect, it } from "vitest";
import type { ChatModel, PricingCatalog } from "@agentforge/core";
import { attachMediaPrices, gatewayFlatPrice } from "./media-price";

const NOW = new Date("2026-11-30T00:00:00.000Z");

const CATALOG: PricingCatalog = {
  models: [
    { modelName: "gpt-image-2", quotaType: 1, modelRatio: 0, completionRatio: 0, modelPrice: 0.99 },
    { modelName: "seedream-5.0-pro", quotaType: 1, modelRatio: 0, completionRatio: 0, modelPrice: 0.06 },
    { modelName: "mj_imagine", quotaType: 1, modelRatio: 0, completionRatio: 0, modelPrice: 0.07 },
    { modelName: "brand-new-image", quotaType: 1, modelRatio: 0, completionRatio: 0, modelPrice: 0.04 },
  ],
  groupRatio: {},
};

function model(id: string): ChatModel {
  return { id, label: id, provider: "openai", inputModalities: ["text"] };
}

describe("attachMediaPrices precedence (PRD-3)", () => {
  it("keeps verified vendor list prices above gateway flat prices", () => {
    const [row] = attachMediaPrices([model("gpt-image-2")], "image", CATALOG, undefined, NOW);
    expect(row?.price?.origin).toBe("list");
    expect(row?.price?.vendor).toBe("OpenAI");
    expect(row?.price?.tiers.medium).toBe(0.032);
  });

  it("prefers live gateway flat prices over conservative source: 'estimate' fallbacks", () => {
    const rows = attachMediaPrices([model("seedream-5.0-pro"), model("mj_imagine")], "image", CATALOG, undefined, NOW);
    expect(rows[0]?.price?.origin).toBe("gateway");
    expect(rows[0]?.price?.tiers.default).toBeCloseTo(0.06, 6);
    expect(rows[1]?.price?.origin).toBe("gateway");
    expect(rows[1]?.price?.tiers.default).toBeCloseTo(0.07, 6);
  });

  it("falls back to conservative estimate rows when no gateway catalog is available", () => {
    const rows = attachMediaPrices([model("seedream-5.0-pro"), model("flux-2-pro")], "image", null, undefined, NOW);
    expect(rows[0]?.price?.source).toBe("estimate");
    expect(rows[0]?.price?.confidence).toBe("low");
    expect(rows[1]?.price?.source).toBe("estimate");
    expect(rows[1]?.price?.tiers.default).toBeGreaterThan(0);
  });

  it("uses gatewayFlatPrice for unlisted models and returns null when neither list nor gateway prices them", () => {
    const [priced] = attachMediaPrices([model("brand-new-image")], "image", CATALOG, undefined, NOW);
    expect(priced?.price?.origin).toBe("gateway");
    expect(priced?.price?.tiers.default).toBeCloseTo(0.04, 6);

    const [unknown] = attachMediaPrices([model("totally-unknown-image")], "image", null, undefined, NOW);
    expect(unknown?.price).toBeNull();
    expect(gatewayFlatPrice(CATALOG, "totally-unknown-image", "image", undefined, NOW)).toBeNull();
  });
});
