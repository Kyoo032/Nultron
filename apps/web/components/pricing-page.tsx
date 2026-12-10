"use client";

import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { PLAN_TIERS, type PlanTier } from "@agentforge/core/plans";
import { Badge, Button, Card } from "@/components/ui";
import { PlanBlockedScreen } from "./plan-blocked-screen";
import { useHostCapabilities } from "@/lib/host-capabilities";
import { t } from "@/lib/i18n";
import { isPlanBlockCode, type PlanBlockCode } from "@/lib/plan-block";
import { fetchCheckoutOffer, fetchCurrentTier, type CheckoutOffer } from "@/lib/plans-api";
import { useSession, type SessionStatus } from "@/lib/session";

/**
 * Phase 9 lane G — the price list, at `/pricing`.
 *
 * **It renders from an import, in every mode.** `PLAN_TIERS` comes from `@agentforge/core/plans`
 * (phase 9 open decision 9), so the two packages, Starter and Pro, and their features are on screen
 * before a request goes out — and stay there when every request fails. That case is
 * the normal one right now: the host on `:3000` predates lane F's `GET /api/v1/billing/plans`, and
 * a signed-out visitor on the hosted server is refused it. Neither may take the page down. The one
 * thing the host is asked is which tier *this* tenant is on, and that is an overlay: absent, the
 * page is a price list with nothing marked, which is exactly right for a visitor.
 *
 * **There is no price on it** (DFIND-229). No list price is confirmed, and the catalog carries
 * none, so every card says "Contact us" where a price would go. Adding a price means adding one to
 * the catalog, with Rizky's figure — not formatting a placeholder here.
 *
 * **There is no self-serve purchase on this page.** Both packages are a conversation with us, even
 * when the deployment has a billing top-up URL — that URL is for the blocked screen's payment
 * update, not for buying a licence here. A call to action is either a plain statement when the tenant is already on that
 * tier, or a control that asks. A greyed-out "Buy" that does nothing would be worse than either.
 */

/** `?preview=<code>` renders a blocked screen — only where plans are demonstrably not enforced. */
function previewCode(search: URLSearchParams, local: boolean): PlanBlockCode | null {
  if (!local) {
    return null;
  }
  const value = search.get("preview");
  return isPlanBlockCode(value) ? value : null;
}

/**
 * Neither package checks out from this page: both stay "Contact us" even when `checkout` carries a
 * top-up URL. Any other kind would still use that URL; these two never do.
 */
function checkoutHrefForTier(tier: PlanTier, checkout: CheckoutOffer | undefined): string | null {
  if (tier.kind === "personal" || tier.kind === "enterprise") {
    return null;
  }
  return checkout?.available === true && checkout.checkoutUrl ? checkout.checkoutUrl : null;
}

function TierCard({
  tier,
  current,
  checkout,
  onAsk,
}: {
  tier: PlanTier;
  current: boolean;
  checkout: CheckoutOffer | undefined;
  onAsk: () => void;
}) {
  const highlighted = tier.highlighted === true;
  const checkoutHref = checkoutHrefForTier(tier, checkout);

  return (
    <Card
      as="section"
      padded
      className={`flex flex-col gap-4 ${
        highlighted ? "border-[color-mix(in_srgb,var(--accent)_45%,var(--line))] shadow-e2" : ""
      }`}
      data-testid={`pricing-tier-${tier.id}`}
      data-highlighted={highlighted ? "true" : "false"}
      data-current={current ? "true" : "false"}
      aria-labelledby={`pricing-name-${tier.id}`}
    >
      <div className="flex items-start justify-between gap-3">
        <h2
          id={`pricing-name-${tier.id}`}
          className="font-heading text-heading font-bold tracking-[var(--track-tight)] text-[var(--ink)]"
        >
          {t(tier.nameKey)}
        </h2>
        {current ? <Badge tone="accent">{t("plans.currentBadge")}</Badge> : null}
      </div>

      <p className="text-control text-[var(--ink-2)]">{t(tier.descriptionKey)}</p>

      <p
        className="font-heading text-title font-bold tracking-[var(--track-snug)] text-[var(--ink)]"
        data-testid={`pricing-price-${tier.id}`}
      >
        {t("plans.price.contact")}
      </p>

      <div className="border-t border-[var(--line)] pt-4">
        <p className="text-label font-bold uppercase tracking-[0.04em] text-[var(--ink-3)]">
          {t("plans.featuresLabel")}
        </p>
        <ul className="mt-2.5 space-y-2 text-control text-[var(--ink-2)]" data-testid={`pricing-features-${tier.id}`}>
          {tier.featureKeys.map((key) => (
            <li key={key} className="flex items-start gap-2">
              <svg
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
                className="mt-0.5 shrink-0 text-[var(--ok)]"
              >
                <path d="m5 12 5 5 9-10" />
              </svg>
              <span>{t(key)}</span>
            </li>
          ))}
        </ul>
      </div>

      <div className="mt-auto border-t border-[var(--line)] pt-4">
        {current ? (
          <p
            className="flex h-[var(--ctl)] items-center justify-center rounded-control bg-[var(--wash)] text-control font-semibold text-[var(--ink-2)]"
            data-testid={`pricing-cta-${tier.id}`}
            data-current="true"
          >
            {t("plans.cta.current")}
          </p>
        ) : checkoutHref ? (
          <a
            data-ui="button"
            data-variant={highlighted ? "primary" : "secondary"}
            data-size="md"
            data-block=""
            data-testid={`pricing-cta-${tier.id}`}
            href={checkoutHref}
            rel="noreferrer noopener"
          >
            {t("plans.cta.contact")}
          </a>
        ) : (
          <Button
            type="button"
            variant={highlighted ? "primary" : "secondary"}
            block
            data-testid={`pricing-cta-${tier.id}`}
            onClick={onAsk}
          >
            {t("plans.cta.contact")}
          </Button>
        )}
      </div>
    </Card>
  );
}

export type PricingViewProps = {
  /** The tier the host says this tenant is on, or `null` — which is the signed-out case too. */
  readonly currentTierId: string | null;
  /** Where a purchase would happen. Absent or unavailable reads as "ask the operator". */
  readonly checkout?: CheckoutOffer;
};

/**
 * The list itself, pure.
 *
 * Split from the route component so the same markup can be rendered in a test, in a preview and in
 * the app — and so a card that says "contact us" can never be the result of a request that is
 * merely still in flight.
 */
export function PricingView({ currentTierId, checkout }: PricingViewProps) {
  const [asked, setAsked] = useState(false);

  return (
    <main className="h-full overflow-y-auto bg-[var(--bg)] text-[var(--ink)]" data-testid="pricing-page">
      <div className="mx-auto max-w-[980px] px-6 py-10">
        <header className="mx-auto max-w-[68ch] text-center">
          <p className="text-label font-bold uppercase tracking-[0.06em] text-[var(--accent-ink)]">
            {t("plans.kicker")}
          </p>
          <h1 className="mt-2 font-heading text-page-title font-bold tracking-[var(--track-tight)] text-[var(--ink)]">
            {t("plans.title")}
          </h1>
          <p className="mt-2 text-body text-[var(--ink-2)]">{t("plans.intro")}</p>
        </header>

        {/* One column on a phone, two from the medium breakpoint: the cards stack rather than shrink. */}
        <div className="mt-8 grid gap-5 md:grid-cols-2">
          {PLAN_TIERS.map((tier) => (
            <TierCard
              key={tier.id}
              tier={tier}
              current={currentTierId !== null && currentTierId === tier.id}
              checkout={checkout}
              onAsk={() => setAsked(true)}
            />
          ))}
        </div>

        <div className="mt-6 rounded-card border border-[var(--line)] bg-[var(--surface)] px-5 py-4 text-center">
          <p
            className="text-control text-[var(--ink-2)]"
            data-testid="pricing-contact-help"
            role={asked ? "status" : undefined}
          >
            {t("plans.cta.contactHelp")}
          </p>
        </div>
      </div>
    </main>
  );
}

/**
 * Whether asking the host which tier this tenant is on can produce an answer.
 *
 * Both halves are required. Off `plans` there is no such route (a desk 404s it). Signed out there
 * is no tenant, and the hosted server answers `401 session_required` — which this page then
 * discards, having logged a refusal on every single signed-out visit to a public price list. A
 * status that has not resolved yet (`unknown`) waits rather than guessing.
 */
export function shouldReadCurrentTier(plansEnforced: boolean, status: SessionStatus): boolean {
  return plansEnforced && status === "signed-in";
}

/**
 * Whether the checkout probe (`POST /api/v1/billing/top-up`) can produce an answer.
 *
 * The same two halves, for the same reason: the handler resolves the tenant before it does anything
 * else, so a signed-out probe is a `401` and a desk's is a `404`. It ran on `plans` alone until
 * 2026-10-01, which put a refusal in the hosted server's log for every signed-out visit to this
 * public page — the case its own comment said could not happen. It is a POST, which is the reason
 * to give it its own name rather than let a later edit loosen the tier read and widen this one by
 * accident; today the two agree for every input (`pricing-page-render.test.tsx` holds that).
 */
export function shouldReadCheckout(plansEnforced: boolean, status: SessionStatus): boolean {
  return shouldReadCurrentTier(plansEnforced, status);
}

/**
 * The route: reads what the host will tell it, and renders the list either way.
 *
 * Both reads are best-effort and neither gates the render. Both are made only where the host says
 * plans exist **and** there is a signed-in tenant to ask about (`shouldReadCurrentTier`,
 * `shouldReadCheckout`), so a desk, a visitor who is signed out and a session that has not resolved
 * yet never send a billing request at all. The checkout probe is a POST that raises nothing and
 * writes nothing — it answers where a purchase would happen.
 */
export function PricingPage() {
  const capabilities = useHostCapabilities();
  const session = useSession();
  const [search] = useSearchParams();
  const [currentTierId, setCurrentTierId] = useState<string | null>(null);
  const [checkout, setCheckout] = useState<CheckoutOffer | undefined>(undefined);

  /**
   * Which tier this tenant is on — asked only when there is a tenant to ask about.
   *
   * `/pricing` is reachable signed out by design: a `seat_cap_reached` refusal sends people here
   * while they are, by definition, not signed in. This read was made anyway, so every signed-out
   * visit put a `401 session_required` in the hosted server's logs and the browser console, on a
   * page that never needed the answer — a signed-out visitor is on no tier, which is exactly what
   * the page renders when this stays `null`.
   */
  const ask = shouldReadCurrentTier(capabilities.plans, session.status);
  useEffect(() => {
    if (!ask) {
      return;
    }
    let live = true;
    void fetchCurrentTier().then((tier) => {
      if (live) {
        setCurrentTierId(tier);
      }
    });
    return () => {
      live = false;
    };
  }, [ask]);

  /**
   * Where a purchase would happen — asked under the same rule as the tier, for the same visitors.
   * A signed-out visitor sees `checkout: undefined`, which the cards already read as "ask the
   * operator", so the answer they do not get is one the page would not have used.
   */
  const probe = shouldReadCheckout(capabilities.plans, session.status);
  useEffect(() => {
    if (!probe) {
      return;
    }
    let live = true;
    void fetchCheckoutOffer().then((offer) => {
      if (live) {
        setCheckout(offer);
      }
    });
    return () => {
      live = false;
    };
  }, [probe]);

  // The owner's door onto the blocked screens, and it is dead in hosted mode by construction:
  // `singleOwner` is true only off server mode, and every capability is false until ping answers,
  // so an unanswered ping refuses the preview rather than opening it.
  const preview = previewCode(search, !capabilities.plans && capabilities.singleOwner);
  if (preview) {
    return <PlanBlockedScreen code={preview} checkout={checkout} />;
  }

  return <PricingView currentTierId={currentTierId} checkout={checkout} />;
}
