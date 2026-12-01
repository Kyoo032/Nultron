import { afterEach, describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import {
  UsagePanel,
  deskModelRowLabel,
  deskPricingLine,
  thisKeyLine,
  type AccountUsage,
  type DeskModelRow,
} from "@/components/usage-panel";
import { applyLocale, resetLocaleForTests } from "./i18n";

function renderPanel(usage: AccountUsage | null): string {
  return renderToStaticMarkup(
    <MemoryRouter>
      <UsagePanel usage={usage} />
    </MemoryRouter>,
  ).replace(/\s+/g, " ");
}

describe("UsagePanel & desk pricing labels (PRD-3)", () => {
  afterEach(() => {
    resetLocaleForTests();
  });

  it("renders clean English labels for unpriced and estimated desk spend", () => {
    const usage: AccountUsage = {
      thisKey: { status: "ok", data: { usedUsd: 1.5, remainingUsd: 8.5, unlimited: false } },
      desk: {
        usd: 0.42,
        display: "$0.42",
        pricedCount: 3,
        unknownCount: 1,
        byModel: [
          { model: "hy3", usd: 0, display: "—", runCount: 1, inputTokens: 200, outputTokens: 50, unknown: true },
          {
            model: "seedream-5.0-pro",
            usd: 0.05,
            display: "$0.05",
            runCount: 1,
            inputTokens: 0,
            outputTokens: 0,
            unknown: false,
            estimated: true,
          },
        ],
      },
    };
    const markup = renderPanel(usage);
    expect(markup).toContain('data-testid="usage-desk-summary"');
    expect(markup).toContain("$0.42 (estimated) · 1 unpriced run");
    expect(markup).toContain('data-testid="usage-unpriced-rows"');
    expect(markup).toContain("hy3: billed after they finish · 1 run");
    expect(markup).toContain("Unpriced");
    expect(markup).toContain("seedream-5.0-pro: ~$0.05 (estimated) · 1 run");
    expect(markup).toContain("Estimated");
  });

  it("renders clean Indonesian labels for unpriced and estimated rows", () => {
    applyLocale("id");
    expect(deskPricingLine({ usd: 0, display: "$0.00", pricedCount: 0, unknownCount: 2 })).toBe(
      "2 proses belum ada harga katalog",
    );
    expect(deskPricingLine({ usd: 1.2, display: "$1.20", pricedCount: 4, unknownCount: 0 })).toBe(
      "$1.20 (perkiraan)",
    );

    const unpricedRow: DeskModelRow = {
      model: "hy3",
      usd: 0,
      display: "—",
      runCount: 2,
      inputTokens: 0,
      outputTokens: 0,
      unknown: true,
    };
    const estimatedRow: DeskModelRow = {
      model: "flux-2-pro",
      usd: 0.08,
      display: "$0.08",
      runCount: 2,
      inputTokens: 0,
      outputTokens: 0,
      unknown: false,
      estimated: true,
    };
    expect(deskModelRowLabel(unpricedRow)).toBe("hy3: ditagih setelah selesai · 2 proses");
    expect(deskModelRowLabel(estimatedRow)).toBe("flux-2-pro: ~$0.08 (perkiraan) · 2 proses");
  });

  it("localizes key-read usage errors in EN and ID and interpolates active gatewayName", () => {
    const coded: AccountUsage = {
      thisKey: {
        status: "error",
        code: "usage_forbidden",
        message: "This key could not read usage. Open the Toko Token dashboard for billed spend.",
      },
    };
    const legacy: AccountUsage = {
      thisKey: {
        status: "error",
        message: "This key could not read usage. Open the Toko Token dashboard for billed spend.",
      },
    };

    applyLocale("en");
    expect(thisKeyLine(coded, "Pusat Token")).toBe(
      "This key could not read usage. Open the Pusat Token dashboard for billed spend.",
    );
    expect(thisKeyLine(legacy, "Pusat Token")).toBe(
      "This key could not read usage. Open the Pusat Token dashboard for billed spend.",
    );

    applyLocale("id");
    expect(thisKeyLine(coded, "Pusat Token")).toBe(
      "Kunci ini tidak bisa membaca pemakaian. Buka dasbor Pusat Token untuk melihat biaya tertagih.",
    );
    expect(thisKeyLine(legacy, "Pusat Token")).toBe(
      "Kunci ini tidak bisa membaca pemakaian. Buka dasbor Pusat Token untuk melihat biaya tertagih.",
    );
    expect(thisKeyLine(coded, "Pusat Token")).not.toContain("Toko Token");
    expect(thisKeyLine(coded, "Pusat Token")).not.toContain("This key could not read usage");

    const unreachable: AccountUsage = {
      thisKey: {
        status: "error",
        code: "gateway_unreachable",
        message: "Gateway unreachable. Local features keep working; usage updates when the connection is back.",
      },
    };
    expect(thisKeyLine(unreachable, "Pusat Token")).toContain("Gateway tidak bisa dihubungi");
  });
});
