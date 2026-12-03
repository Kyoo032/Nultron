import { afterEach, describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { planLabel } from "@/components/chat-usage-chip";
import { KeyQuotaMeter, UsagePanel, deskTokensLine, thisKeyLine, type AccountUsage } from "@/components/usage-panel";
import type { AccountPlan } from "./plans-api";
import { applyLocale, resetLocaleForTests } from "./i18n";

function renderPanel(usage: AccountUsage | null): string {
  return renderToStaticMarkup(
    <MemoryRouter>
      <UsagePanel usage={usage} />
    </MemoryRouter>,
  ).replace(/\s+/g, " ");
}

/** DFIND-230: no money in the quota, in visible text or in aria text. */
function expectNoMoney(markup: string): void {
  expect(markup).not.toMatch(/\$/);
  expect(markup).not.toMatch(/\bUSD\b/);
  expect(markup).not.toMatch(/usedUsd|remainingUsd/);
}

const METERED: AccountUsage = {
  thisKey: { status: "ok", data: { usedPercent: 15, unlimited: false } },
  desk: {
    runCount: 3,
    modelCount: 2,
    inputTokens: 12_000,
    outputTokens: 3_400,
    byModel: [
      { model: "hy3", runCount: 2, inputTokens: 10_000, outputTokens: 3_000 },
      { model: "deepseek", runCount: 1, inputTokens: 2_000, outputTokens: 400 },
    ],
  },
};

describe("UsagePanel quota as a percentage (DFIND-230)", () => {
  afterEach(() => {
    resetLocaleForTests();
  });

  it("shows this key's quota as a percentage and the desk in tokens, with no money anywhere", () => {
    applyLocale("en");
    const markup = renderPanel(METERED);
    expect(markup).toContain("This key: 15% of quota used");
    expect(markup).toContain('aria-label="15% of this key&#x27;s quota used"');
    expect(markup).toContain('style="width:15%"');
    expect(markup).toContain("This desk: 15,400 tokens · 3 runs");
    expectNoMoney(markup);
  });

  it("does the same in Indonesian", () => {
    applyLocale("id");
    const markup = renderPanel(METERED);
    expect(markup).toContain("15% kuota terpakai");
    expect(markup).toContain("15,400 token · 3 proses");
    expectNoMoney(markup);
  });

  it("says unlimited without a figure and draws no meter", () => {
    applyLocale("en");
    const usage: AccountUsage = { thisKey: { status: "ok", data: { usedPercent: null, unlimited: true } } };
    expect(thisKeyLine(usage)).toBe("Unlimited quota");
    const meter = renderToStaticMarkup(<KeyQuotaMeter usage={usage} />);
    expect(meter).toBe("");
  });

  it("clamps a percentage the host should never send, rather than drawing past the bar", () => {
    applyLocale("en");
    const over: AccountUsage = { thisKey: { status: "ok", data: { usedPercent: 140, unlimited: false } } };
    expect(thisKeyLine(over)).toBe("100% of quota used");
    expect(renderToStaticMarkup(<KeyQuotaMeter usage={over} />)).toContain("width:100%");
    const missing: AccountUsage = { thisKey: { status: "ok", data: { usedPercent: null, unlimited: false } } };
    expect(thisKeyLine(missing)).toBe("Quota usage is not available yet");
    expect(renderToStaticMarkup(<KeyQuotaMeter usage={missing} />)).toBe("");
  });

  it("ignores dollar fields an old host might still send", () => {
    applyLocale("en");
    const legacy = {
      thisKey: { status: "ok", data: { usedUsd: 1.5, remainingUsd: 8.5, unlimited: false } },
    } as unknown as AccountUsage;
    const markup = renderPanel(legacy);
    expect(markup).toContain("Quota usage is not available yet");
    expectNoMoney(markup);
  });

  it("omits the desk line when nothing ran", () => {
    expect(deskTokensLine({ runCount: 0, inputTokens: 0, outputTokens: 0 })).toBeNull();
    expect(deskTokensLine(undefined)).toBeNull();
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
      "This key could not read usage. Open the Pusat Token dashboard for your quota.",
    );
    expect(thisKeyLine(legacy, "Pusat Token")).toBe(
      "This key could not read usage. Open the Pusat Token dashboard for your quota.",
    );

    applyLocale("id");
    expect(thisKeyLine(coded, "Pusat Token")).toBe(
      "Kunci ini tidak bisa membaca pemakaian. Buka dasbor Pusat Token untuk melihat kuota Anda.",
    );
    expect(thisKeyLine(coded, "Pusat Token")).not.toContain("Toko Token");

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

describe("ChatUsageChip hosted plan line (Devin Review on #314)", () => {
  const plan = (over: Partial<AccountPlan> = {}): AccountPlan => ({
    enforced: true,
    tierId: "pro",
    kind: "enterprise",
    status: "active",
    seatCap: null,
    seatsInUse: 1,
    periodEnd: null,
    block: null,
    warnings: [],
    quotaUsedPercent: null,
    ...over,
  });

  it("shows the hosted plan's quota percentage when the portal has set one", () => {
    applyLocale("en");
    expect(planLabel(plan({ quotaUsedPercent: 37 }))).toBe("Pro · 37% of quota used");
    expect(planLabel(plan({ quotaUsedPercent: 37 }))).not.toMatch(/\$|USD/);
  });

  it("falls back to the seat count, then the plan name, when no quota is set", () => {
    applyLocale("en");
    expect(planLabel(plan({ seatCap: 20, seatsInUse: 3 }))).toBe("Pro · 3 of 20 seats");
    expect(planLabel(plan())).toBe("Plan: Pro");
  });

  it("names no tier when the host matched none", () => {
    applyLocale("en");
    expect(planLabel(plan({ tierId: null, quotaUsedPercent: 37 }))).toBeNull();
  });
});
