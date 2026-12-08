"use client";

import { useEffect, useState } from "react";
import { findTier } from "@agentforge/core/plans";
import { Badge, Card, CardBody, CardHead, Progress, type BadgeTone } from "@/components/ui";
import { useHostCapabilities } from "@/lib/host-capabilities";
import { getLocale, t } from "@/lib/i18n";
import { fetchAccountPlan, formatPeriodEnd, type AccountPlan } from "@/lib/plans-api";

/**
 * Phase 9 lane G — what this account is on, on the Settings page.
 *
 * **Seats, standing and quota — never money.** Every licence bundles a token quota that resets
 * monthly, and unused quota is forfeited (Rizky, 2026-11-23 and 2026-11-24; DFIND-231). The panel
 * shows how much of this period's quota is used as a percentage only (Rizky, 2026-11-26;
 * DFIND-230), next to the reset date. `GET /api/v1/billing/plan` also carries the USD micros the
 * enforcement path works in; `plans-api.ts` does not parse them, so there is no dollar figure here
 * to render by accident.
 *
 * **The tier's name is derived, never stored.** The host persists a kind and matches it back
 * against the catalog (`matchTier`), and it reads it off the STORED row — so `tierId: null` means
 * this account is on no tier the catalog sells. The honest card is then "no plan yet, see plans".
 * Until 2026-09-21 the host labelled the fail-open default instead, and this panel told every
 * tenant who had never bought anything that they were on a plan.
 *
 * **On a machine where nothing is billed it renders nothing**, as `SettingsStorageCard` does.
 * `capabilities.plans` is false on the Personal desktop app and on webdev, so there is no plan to
 * report and no request worth making. It used to print "Plans are not enforced" with a `/pricing`
 * link, but the packaged app loads the renderer from `file://` under a `HashRouter`, so that link
 * resolved to a `file:` URL the shell's `will-navigate` guard blocks — a dead link on every desktop
 * (0.15.0 changelog §7.4). The price list is a hosted surface; the card lives only where plans do.
 */

function tierName(plan: AccountPlan): string | null {
  const tier = plan.tierId ? findTier(plan.tierId) : null;
  return tier ? t(tier.nameKey) : null;
}

/** The `/pricing` link, which is the only door to the price list on a build with no rail entry. */
function SeePlansLink() {
  return (
    <a
      className="text-label font-semibold text-[var(--accent-ink)] underline underline-offset-2 hover:text-[var(--accent)]"
      href="/pricing"
    >
      {t("plans.account.seePlans")}
    </a>
  );
}

const STATUS_TONE: Record<string, BadgeTone> = {
  active: "ok",
  past_due: "danger",
  cancelled: "danger",
};

export type AccountPlanViewProps = {
  readonly plan: AccountPlan | null;
  /** False while the first read is still in flight; a card that says "failed" too early lies. */
  readonly loaded: boolean;
};

/** The hosted card, pure. The reading lives in `AccountPlanPanel`. */
export function AccountPlanView({ plan, loaded }: AccountPlanViewProps) {
  const periodEnd = plan ? formatPeriodEnd(plan.periodEnd, getLocale()) : null;
  const resolvedTier = plan ? tierName(plan) : null;

  return (
    <Card as="section" data-testid="account-plan">
      <CardHead
        level={2}
        title={t("plans.account.heading")}
        actions={resolvedTier ? <SeePlansLink /> : undefined}
      />
      <CardBody className="space-y-3">
        {!plan ? (
          <p className="text-control text-[var(--ink-3)]">
            {loaded ? t("plans.account.failed") : t("plans.account.loading")}
          </p>
        ) : !resolvedTier ? (
          /* No tier the catalog sells. Naming one would be a claim about a sale nobody made — and
             the fail-open default this used to read made that claim for every new tenant. */
          <p className="text-control text-[var(--ink-2)]" data-testid="account-plan-none">
            {t("plans.account.noPlan")} <SeePlansLink />
          </p>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-body font-bold text-[var(--ink)]" data-testid="account-plan-tier">
                {resolvedTier}
              </span>
              {plan.status ? (
                <Badge
                  tone={STATUS_TONE[plan.status] ?? "neutral"}
                  dot
                  data-testid="account-plan-status"
                  data-status={plan.status}
                >
                  {t(`plans.account.status.${plan.status}`)}
                </Badge>
              ) : null}
            </div>

            {/* A null cap is "no cap configured", which admits everybody. There is no number to show,
                and a defaulted 1 would be a claim the host does not enforce. */}
            {plan.seatCap !== null ? (
              <p className="text-control tabular-nums text-[var(--ink-2)]" data-testid="account-plan-seats">
                {t("plans.account.seats", { used: plan.seatsInUse, cap: plan.seatCap })}
              </p>
            ) : null}

            {plan.quotaUsedPercent !== null ? (
              <div className="space-y-1.5" data-testid="account-plan-quota">
                <p className="text-control font-medium tabular-nums text-[var(--ink-2)]">
                  {t("plans.account.quotaUsed", { percent: plan.quotaUsedPercent })}
                </p>
                <Progress
                  value={plan.quotaUsedPercent}
                  tone={plan.quotaUsedPercent >= 95 ? "danger" : plan.quotaUsedPercent >= 80 ? "warn" : undefined}
                  aria-label={t("plans.account.quotaUsed", { percent: plan.quotaUsedPercent })}
                />
                <p className="text-label text-[var(--ink-3)]">{t("plans.account.quotaReset")}</p>
              </div>
            ) : null}

            {periodEnd ? (
              <p className="text-label text-[var(--ink-3)]" data-testid="account-plan-period">
                {t("plans.account.periodEnd", { date: periodEnd })}
              </p>
            ) : null}

            {plan.warnings.length > 0 ? (
              <ul
                className="space-y-1 rounded-control bg-[var(--warn-soft)] px-3 py-2 text-label font-medium text-[var(--warn)]"
                data-testid="account-plan-warnings"
              >
                {plan.warnings.map((warning) => (
                  <li key={warning}>{t(`plans.account.warning.${warning}`)}</li>
                ))}
              </ul>
            ) : null}
          </>
        )}
      </CardBody>
    </Card>
  );
}

/**
 * The one line a hosted deployment gets when it reports the plans capability but the host answers
 * `{ enforced: false }`. Only reached where `capabilities.plans` is true, so `/pricing` resolves.
 */
function NotEnforcedCard() {
  return (
    <Card as="section" padded data-testid="account-plan">
      <p className="text-control text-[var(--ink-2)]">
        {t("plans.account.notEnforced")} <SeePlansLink />
      </p>
    </Card>
  );
}

/** The Settings entry point: reads the plan where the host has plans, and renders nothing where it has none. */
export function AccountPlanPanel() {
  const capabilities = useHostCapabilities();
  const [plan, setPlan] = useState<AccountPlan | null>(null);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    if (!capabilities.plans) {
      return;
    }
    let live = true;
    void fetchAccountPlan().then((next) => {
      if (live) {
        setPlan(next);
        setLoaded(true);
      }
    });
    return () => {
      live = false;
    };
  }, [capabilities.plans]);

  // No plans on this host (the Personal app, webdev, or a host that has not answered the ping yet):
  // no card and no `/pricing` link, which the packaged shell could not follow anyway.
  if (!capabilities.plans) {
    return null;
  }
  // A host that answers `{ enforced: false }` while reporting the plans capability is a deployment
  // mid-change; the honest card is the one that says there is nothing to enforce.
  if (plan && !plan.enforced) {
    return <NotEnforcedCard />;
  }

  return <AccountPlanView plan={plan} loaded={loaded} />;
}
