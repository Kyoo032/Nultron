/**
 * `/pricing`, actually rendered.
 *
 * The page's contract is that it owes the host nothing. `PLAN_TIERS` is an import
 * (`@agentforge/core/plans`, phase 9 open decision 9), so the two packages, Starter and Pro, and
 * their two calls to action have to be on screen before any request goes out and stay there if every
 * request fails. That is not hypothetical: the host process on `:3000` predates lane F's
 * `/api/v1/billing/plans` route, so that GET 404s there today, and a signed-out visitor gets a 401
 * from it on the hosted server. Both must look like a working price list — which is why the
 * `apiFetch` this file mocks throws.
 *
 * The second contract is DFIND-229: no list price is confirmed, so the page shows none — not a
 * placeholder, not a caveat beside one — and says "Contact us" / "Hubungi kami" where a price would
 * go. A signed-out hosted visitor sees Starter and Pro only.
 *
 * The third is the preview door, which exists so the owner can look at the blocked screens on a
 * local build and is dead in hosted mode by construction — it is refused whenever the host says
 * plans are enforced *or* has not answered yet.
 */
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hostCapabilities, type HostCapabilities } from "@agentforge/core/capabilities";
import { PLAN_TIERS } from "@agentforge/core/plans";
import { PricingPage, PricingView, shouldReadCheckout, shouldReadCurrentTier } from "@/components/pricing-page";
import { EVERYTHING_OFF, HostCapabilitiesFixture } from "./host-capabilities";
import { applyLocale, resetLocaleForTests, t } from "./i18n";
import type { CheckoutOffer } from "./plans-api";

vi.mock("@/lib/api-client", () => ({
  apiFetch: async () => {
    throw new Error("the pricing page must not need the network to render");
  },
}));

const HOSTED = hostCapabilities({ AGENTFORGE_SERVER: "1" });
const DESK = hostCapabilities({});

function view(props: { currentTierId?: string | null; checkout?: CheckoutOffer } = {}): string {
  return renderToStaticMarkup(
    <MemoryRouter>
      <PricingView currentTierId={props.currentTierId ?? null} checkout={props.checkout} />
    </MemoryRouter>,
  );
}

function page(capabilities: HostCapabilities, path = "/pricing"): string {
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={[path]}>
      <HostCapabilitiesFixture capabilities={capabilities}>
        <PricingPage />
      </HostCapabilitiesFixture>
    </MemoryRouter>,
  );
}

/** The opening tag carrying a testid, whatever order its attributes happen to be written in. */
function tag(markup: string, testId: string): string {
  return markup.match(new RegExp(`<[a-zA-Z]+[^>]*data-testid="${testId}"[^>]*>`))?.[0] ?? "";
}

/** A dotted key that reached the DOM is `t()` saying the catalog has no copy for it. */
function rawKeys(markup: string): string[] {
  return [...markup.matchAll(/plans\.[\w.]+/g)].map((match) => match[0]);
}

beforeEach(() => {
  applyLocale("en");
});

afterEach(() => {
  resetLocaleForTests();
});

describe("the price list", () => {
  it("renders every catalog tier with nothing fetched at all", () => {
    const markup = view();
    expect(markup).toContain('data-testid="pricing-page"');
    for (const tier of PLAN_TIERS) {
      expect(tag(markup, `pricing-tier-${tier.id}`), tier.id).not.toBe("");
      expect(tag(markup, `pricing-cta-${tier.id}`), tier.id).not.toBe("");
      expect(markup, tier.id).toContain(t(tier.nameKey));
      expect(markup, tier.id).toContain(t(tier.descriptionKey));
    }
    expect(rawKeys(markup)).toEqual([]);
  });

  it("shows Starter and Pro only, with no price and no retired offer, signed out on a hosted server (DFIND-229)", () => {
    const banned = [
      "Personal",
      "Enterprise",
      "Subscribe per user",
      "Seats and tokens are charged separately",
      "Indicative pricing",
      "seats",
      "299",
      "2,999",
      "2.999",
      "IDR",
      "Rp",
      "$",
    ];
    for (const locale of ["en", "id"] as const) {
      resetLocaleForTests();
      applyLocale(locale);
      const markup = page(HOSTED);
      expect(tag(markup, "pricing-tier-starter"), locale).not.toBe("");
      expect(tag(markup, "pricing-tier-pro"), locale).not.toBe("");
      expect([...markup.matchAll(/data-testid="pricing-tier-/g)], locale).toHaveLength(2);
      expect(markup, locale).toContain(">Starter<");
      expect(markup, locale).toContain(">Pro<");
      for (const word of banned) {
        expect(markup, `${locale}: ${word}`).not.toContain(word);
      }
      expect(markup, locale).not.toMatch(/\d{3}[.,]\d{3}/);
    }
  });

  it("says Contact us where a price would go, in the reader's own language", () => {
    for (const [locale, contact] of [
      ["en", "Contact us"],
      ["id", "Hubungi kami"],
    ] as const) {
      resetLocaleForTests();
      applyLocale(locale);
      const markup = view();
      for (const tier of PLAN_TIERS) {
        expect(tag(markup, `pricing-price-${tier.id}`), `${locale} / ${tier.id}`).not.toBe("");
        expect(
          markup.split(`data-testid="pricing-price-${tier.id}">`)[1]?.startsWith(contact),
          `${locale} / ${tier.id}`,
        ).toBe(true);
      }
    }
  });

  it("explains the licence as a bundled monthly token quota that is forfeited when unused (DFIND-231)", () => {
    let markup = view();
    expect(markup).toContain("bundled token quota");
    expect(markup).toContain("resets every month; unused quota is forfeited");
    expect(markup).toContain("percentage of your quota");
    resetLocaleForTests();
    applyLocale("id");
    markup = view();
    expect(markup).toContain("kuota token bundel");
    expect(markup).toContain("direset setiap bulan");
    expect(markup).toContain("hangus");
  });

  it("lists every feature the catalog gives a tier", () => {
    const markup = view();
    for (const tier of PLAN_TIERS) {
      expect(tag(markup, `pricing-features-${tier.id}`), tier.id).not.toBe("");
      for (const key of tier.featureKeys) {
        expect(markup, `${tier.id} / ${key}`).toContain(t(key));
      }
    }
    // Together with the line above: every feature sentence is printed, and none of them is a key.
    expect(rawKeys(markup)).toEqual([]);
  });

  it("emphasises exactly one tier, the one the catalog highlights", () => {
    const markup = view();
    expect([...markup.matchAll(/data-highlighted="true"/g)]).toHaveLength(1);
    expect(tag(markup, "pricing-tier-pro")).toContain('data-highlighted="true"');
    expect(tag(markup, "pricing-tier-starter")).toContain('data-highlighted="false"');
  });

  it("marks the tenant's own tier when the host has said which it is", () => {
    const markup = view({ currentTierId: "pro" });
    expect(tag(markup, "pricing-tier-pro")).toContain('data-current="true"');
    expect(tag(markup, "pricing-tier-starter")).toContain('data-current="false"');
    // Nothing is marked when the host has not said — the signed-out visitor and the 404 both here.
    expect(view()).not.toContain('data-current="true"');
  });
});

describe("the call to action", () => {
  it("does not turn either offer into a checkout link when a billing top-up URL is set", () => {
    const markup = view({ checkout: { available: true, checkoutUrl: "https://pay.example.com/x" } });
    expect(markup).not.toContain("pay.example.com");
    expect(tag(markup, "pricing-contact-help")).not.toBe("");
    for (const tier of PLAN_TIERS) {
      const cta = tag(markup, `pricing-cta-${tier.id}`);
      expect(cta, tier.id).toContain("<button");
      expect(cta, tier.id).not.toContain("href=");
    }
  });

  it("offers a way to ask rather than a button that does nothing, when there is no checkout", () => {
    // Every deployment today: no payment provider is bound (plan D4, still open).
    const markup = view({ checkout: { available: false, checkoutUrl: null } });
    expect(tag(markup, "pricing-contact-help")).not.toBe("");
    expect(markup).not.toContain("pay.example.com");
    for (const tier of PLAN_TIERS) {
      const cta = tag(markup, `pricing-cta-${tier.id}`);
      // Still a control, still labelled, still reachable by keyboard — never a disabled stub.
      expect(cta, tier.id).toContain("<button");
      expect(cta, tier.id).not.toContain("disabled");
    }
  });

  it("does not offer to sell a tenant the tier it is already on", () => {
    const markup = view({
      currentTierId: "starter",
      checkout: { available: true, checkoutUrl: "https://pay.example.com/x" },
    });
    expect(tag(markup, "pricing-cta-starter")).not.toContain("href=");
    expect(markup).toContain(t("plans.cta.current"));
    expect(tag(markup, "pricing-cta-pro")).toContain("<button");
    expect(tag(markup, "pricing-cta-pro")).not.toContain("href=");
    expect(markup).not.toContain("pay.example.com");
  });
});

describe("the preview door", () => {
  it("shows a blocked screen on a local build, which is what the owner reviews", () => {
    const markup = page(DESK, "/pricing?preview=plan_past_due");
    expect(markup).toContain('data-testid="plan-blocked"');
    expect(markup).toContain('data-plan-block="plan_past_due"');
  });

  it("is dead on the hosted server, where plans are real", () => {
    const markup = page(HOSTED, "/pricing?preview=plan_cancelled");
    expect(markup).not.toContain('data-testid="plan-blocked"');
    expect(markup).toContain('data-testid="pricing-page"');
  });

  it("is dead before the host has said what it is", () => {
    // Capabilities default to all-false, so `plans` being false alone would read as "local" on a
    // hosted server in the moment between first paint and ping answering. `singleOwner` is the
    // positive fact that only a non-hosted deployment reports.
    const markup = page(EVERYTHING_OFF, "/pricing?preview=plan_cancelled");
    expect(markup).not.toContain('data-testid="plan-blocked"');
    expect(markup).toContain('data-testid="pricing-page"');
  });

  it("ignores a preview value that is not a block code", () => {
    for (const value of ["gateway_blocked", "", "plan_", "needs_key"]) {
      expect(page(DESK, `/pricing?preview=${value}`), value).toContain('data-testid="pricing-page"');
    }
  });

  it("renders the ordinary price list with no preview at all", () => {
    expect(page(DESK)).toContain('data-testid="pricing-page"');
    expect(page(DESK)).not.toContain('data-testid="plan-blocked"');
  });
});

/**
 * The one request this page makes, and when it is worth making.
 *
 * `/pricing` is reachable signed out on purpose — a `seat_cap_reached` refusal sends people here
 * while they are, by definition, not signed in — and the tier read was made on every visit anyway.
 * On the hosted server that is a `401 session_required` per signed-out visit to a public page,
 * logged by the host and printed in the browser, for an answer the page discards. A visitor is on
 * no tier, which is what `currentTierId: null` already renders.
 *
 * The predicate is tested rather than the effect because `renderToStaticMarkup` runs no effects at
 * all; the live behaviour is driven on the review instance.
 */
describe("shouldReadCurrentTier", () => {
  it("asks only when there is a tenant to ask about and a route to ask", () => {
    expect(shouldReadCurrentTier(true, "signed-in")).toBe(true);
  });

  it("never asks while signed out, whatever the deployment says", () => {
    expect(shouldReadCurrentTier(true, "signed-out")).toBe(false);
  });

  it("waits rather than guessing before the session has resolved", () => {
    expect(shouldReadCurrentTier(true, "unknown")).toBe(false);
  });

  it("never asks on a deployment that enforces no plans", () => {
    // The desk and webdev: the route does not exist there, and a 404 is no more useful than a 401.
    for (const status of ["signed-in", "signed-out", "unknown", "unavailable"] as const) {
      expect(shouldReadCurrentTier(false, status), status).toBe(false);
    }
  });
});

/**
 * The checkout probe is a POST to a session-gated route (`handlePostBillingTopUp` resolves the
 * tenant first), so it has the same precondition as the tier read: a deployment that enforces plans
 * *and* a tenant to ask about. It ran on the first half alone, and the signed-out visitor — who is
 * who `/pricing` is for — paid for it with a `401` on every visit.
 */
describe("shouldReadCheckout", () => {
  it("probes only when there is a tenant and a route to ask", () => {
    expect(shouldReadCheckout(true, "signed-in")).toBe(true);
  });

  it("never probes while signed out, whatever the deployment says", () => {
    expect(shouldReadCheckout(true, "signed-out")).toBe(false);
  });

  it("waits rather than guessing before the session has resolved", () => {
    expect(shouldReadCheckout(true, "unknown")).toBe(false);
  });

  it("never probes on a deployment that enforces no plans", () => {
    for (const status of ["signed-in", "signed-out", "unknown", "unavailable"] as const) {
      expect(shouldReadCheckout(false, status), status).toBe(false);
    }
  });

  it("agrees with the tier read for every pair, so the two cannot drift apart unnoticed", () => {
    for (const plans of [true, false]) {
      for (const status of ["signed-in", "signed-out", "unknown", "unavailable"] as const) {
        expect(shouldReadCheckout(plans, status), `${plans} / ${status}`).toBe(shouldReadCurrentTier(plans, status));
      }
    }
  });
});
