/**
 * The plan catalog: the tiers the pricing page renders, in one editable file.
 *
 * # TWO TIERS, NO PRICES.
 *
 * Nultron sells exactly two packages, Starter and Pro (Rizky, 2026-11-26 11:27 WIB: "paket yang kita
 * jual hanya 2 saja, starter dan pro"). Nobody has confirmed a list price, so this file carries **no
 * amount and no currency of any kind** — not even a placeholder. The renderer bundles this module,
 * so a placeholder figure here would ship to every visitor of the public `/pricing` page whatever
 * the page chose to paint (DFIND-229). Until Rizky confirms a price, every tier tells the visitor
 * to contact us. Adding a price means adding the field back on purpose, with his figure.
 *
 * What a licence includes is also settled, and the copy has to say it (DFIND-231):
 *
 * - **A bundled token quota** (Rizky, 2026-11-23 21:16 WIB). Each licence includes a quota; it is
 *   enforced as `tenant_plan.allowance_usd_micros` once the portal writes one for the tenant.
 * - **The quota resets every month and unused quota is forfeited** (Rizky, 2026-11-24 ~12:34 WIB).
 *   `rolledPlan` in `../entitlement/types` zeroes the period's spend at the UTC month boundary and
 *   leaves the allowance as it was, so nothing carries over.
 * - **Quota is shown as a percentage, never as money** (Rizky, 2026-11-26 11:27 WIB; DFIND-230).
 *
 * The size of each tier's quota is Rizky's call and is not in this file. Every tier carries a quota.
 *
 * A tier's `kind` is the entitlement kind it provisions (`PLAN_KINDS` in `../entitlement/types`):
 * Starter provisions a `personal` plan and Pro an `enterprise` one. The kinds are storage names
 * the webhook writes; the tier names are what a customer reads.
 *
 * Pure, browser-safe and frozen: the renderer imports it through `@agentforge/core/plans` and
 * renders the catalog in every mode without asking the host anything (phase 9 open decision 9).
 */

import { isPlanKind } from "../entitlement/types";
import type { PlanKind } from "../entitlement/types";

/**
 * One package we sell.
 *
 * Every user-visible string is an i18n key, never English: the catalog is data, and the `plans`
 * locale namespace (en + id, parity-tested) owns the copy. There is deliberately no price field.
 */
export type PlanTier = {
  /** Stable slug. It reaches the wire and the plan label, so it is never renamed lightly. */
  readonly id: string;
  /** Which entitlement kind this tier provisions. Each kind belongs to exactly one tier. */
  readonly kind: PlanKind;
  /** `plans.tier.<id>.name` in the `plans` namespace. */
  readonly nameKey: string;
  /** `plans.tier.<id>.description` in the `plans` namespace. */
  readonly descriptionKey: string;
  /** Licences run monthly; the bundled token quota resets with the period. */
  readonly period: "month";
  /** Every licence bundles a token quota. Its size is set per tenant by the portal, never here. */
  readonly tokenQuota: "bundled";
  /** Unused quota is forfeited at the monthly reset (Rizky, 2026-11-24). */
  readonly unusedQuotaCarriesOver: false;
  /** `plans.feature.*` keys, in display order. */
  readonly featureKeys: readonly string[];
  /** At most one tier sets this; the pricing page gives it the emphasised card. */
  readonly highlighted?: boolean;
};

/** The quota lines every licence carries, in display order. */
const QUOTA_FEATURES = ["plans.feature.tokenQuota", "plans.feature.quotaReset", "plans.feature.quotaPercent"] as const;

/** The two packages, in the order the pricing page renders them. */
const TIERS: readonly PlanTier[] = [
  {
    id: "starter",
    kind: "personal",
    nameKey: "plans.tier.starter.name",
    descriptionKey: "plans.tier.starter.description",
    period: "month",
    tokenQuota: "bundled",
    unusedQuotaCarriesOver: false,
    featureKeys: ["plans.feature.webProduct", ...QUOTA_FEATURES],
  },
  {
    id: "pro",
    kind: "enterprise",
    nameKey: "plans.tier.pro.name",
    descriptionKey: "plans.tier.pro.description",
    period: "month",
    tokenQuota: "bundled",
    unusedQuotaCarriesOver: false,
    featureKeys: ["plans.feature.webProduct", ...QUOTA_FEATURES],
    highlighted: true,
  },
];

function freezeTier(tier: PlanTier): PlanTier {
  Object.freeze(tier.featureKeys);
  return Object.freeze(tier);
}

/** Frozen, so a renderer cannot edit the table it shares with every other caller. */
export const PLAN_TIERS: readonly PlanTier[] = Object.freeze(TIERS.map(freezeTier));

const BY_ID: ReadonlyMap<string, PlanTier> = new Map(PLAN_TIERS.map((tier) => [tier.id.toLowerCase(), tier] as const));

/** The tier with this id, or `null`. Trims and lowercases, so a URL or a stored label can be passed raw. */
export function findTier(id: string): PlanTier | null {
  const key = typeof id === "string" ? id.trim().toLowerCase() : "";
  return key ? (BY_ID.get(key) ?? null) : null;
}

/**
 * Which tier a stored plan was cut from, or `null` when its kind matches none.
 *
 * The host stores an entitlement, not a tier: the webhook writes a kind, and nothing persists a
 * tier id. Each kind belongs to exactly one tier, so the kind alone names it; a seat cap is an
 * entitlement fact, not part of what we sell, and no longer decides the label.
 *
 * **ONLY EVER CALL THIS WITH A STORED ROW.** It is a pure lookup and cannot tell where the kind came
 * from. The host's `defaultPlanRecord` — handed to every tenant that has NO plan row, because
 * entitlement enforcement fails open — has a kind too, and labelling it would tell tenants nobody
 * sold anything to that they are on Starter. `packages/host/src/handlers/billing.ts` reads
 * `findPlanRecord` (null when there is no row) for the label and keeps `currentPlanRecord` for
 * enforcement; the two questions have different answers on purpose.
 */
export function matchTier(args: { kind: PlanKind }): string | null {
  if (!isPlanKind(args.kind)) {
    return null;
  }
  const found = PLAN_TIERS.find((tier) => tier.kind === args.kind);
  return found ? found.id : null;
}
