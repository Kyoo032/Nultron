import { describe, expect, it } from "vitest";
import { PLAN_KINDS, defaultPlanRecord, isPlanKind } from "../entitlement/types";
import { PLAN_TIERS, findTier, matchTier } from "./catalog";
import type { PlanTier } from "./catalog";

/** A tier the catalog does not contain, used to prove the functions are not table-bound. */
const EXTRA: PlanTier = {
  id: "test-extra",
  kind: "personal",
  nameKey: "plans.tier.test.name",
  descriptionKey: "plans.tier.test.description",
  period: "month",
  tokenQuota: "bundled",
  unusedQuotaCarriesOver: false,
  featureKeys: [],
};

describe("plan catalog shape (DFIND-229)", () => {
  it("sells exactly two packages, Starter and Pro, in that order", () => {
    expect(PLAN_TIERS.map((tier) => tier.id)).toEqual(["starter", "pro"]);
  });

  it("has no Personal or Enterprise package and no per-user or seat offer", () => {
    const serialised = JSON.stringify(PLAN_TIERS).toLowerCase();
    for (const banned of ["tier.personal", "tier.enterprise", "seat", "per user", "peruser", "contactdps"]) {
      expect(serialised, banned).not.toContain(banned);
    }
  });

  it("gives each plan kind exactly one tier", () => {
    expect(PLAN_TIERS.map((tier) => tier.kind).sort()).toEqual([...PLAN_KINDS].sort());
    for (const tier of PLAN_TIERS) {
      expect(isPlanKind(tier.kind)).toBe(true);
    }
  });

  it("carries no price, no currency and no placeholder amount on any tier", () => {
    for (const tier of PLAN_TIERS) {
      const keys = Object.keys(tier);
      for (const field of ["priceMinor", "price", "currency", "amount", "placeholder", "seatCap"]) {
        expect(keys, `${tier.id}.${field}`).not.toContain(field);
      }
    }
    const serialised = JSON.stringify(PLAN_TIERS);
    // The two placeholder figures DFIND-229 found in the public bundle, in every spelling.
    for (const figure of ["299000", "299_000", "2999000", "2_999_000", "299e3", "2999e3", "IDR", "Rp"]) {
      expect(serialised, figure).not.toContain(figure);
    }
    expect(serialised).not.toMatch(/\d{4,}/);
  });

  it("gives every tier a unique stable slug and the highlighted card to Pro alone", () => {
    const ids = PLAN_TIERS.map((tier) => tier.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const tier of PLAN_TIERS) {
      expect(tier.id).toMatch(/^[a-z][a-z0-9-]*$/);
    }
    expect(PLAN_TIERS.filter((tier) => tier.highlighted === true).map((tier) => tier.id)).toEqual(["pro"]);
  });

  it("names nothing in English: every user-visible string is an i18n key", () => {
    for (const tier of PLAN_TIERS) {
      expect(tier.nameKey).toBe(`plans.tier.${tier.id}.name`);
      expect(tier.descriptionKey).toBe(`plans.tier.${tier.id}.description`);
      expect(tier.featureKeys.length).toBeGreaterThan(0);
      for (const key of tier.featureKeys) {
        expect(key).toMatch(/^plans\.feature\.[a-zA-Z0-9.]+$/);
      }
    }
  });

  it("is frozen all the way down", () => {
    expect(Object.isFrozen(PLAN_TIERS)).toBe(true);
    for (const tier of PLAN_TIERS) {
      expect(Object.isFrozen(tier)).toBe(true);
      expect(Object.isFrozen(tier.featureKeys)).toBe(true);
    }
    expect(() => {
      (PLAN_TIERS as PlanTier[]).push(EXTRA);
    }).toThrow();
  });
});

describe("plan catalog licence terms (DFIND-231)", () => {
  it("bundles a monthly token quota on every tier, with no carry-over", () => {
    for (const tier of PLAN_TIERS) {
      expect(tier.period).toBe("month");
      expect(tier.tokenQuota).toBe("bundled");
      expect(tier.unusedQuotaCarriesOver).toBe(false);
    }
  });

  it("tells the customer about the quota, its monthly reset and that it is shown as a percentage", () => {
    for (const tier of PLAN_TIERS) {
      expect(tier.featureKeys).toEqual(
        expect.arrayContaining(["plans.feature.tokenQuota", "plans.feature.quotaReset", "plans.feature.quotaPercent"]),
      );
    }
  });
});

describe("findTier", () => {
  it("finds every published tier by id", () => {
    for (const tier of PLAN_TIERS) {
      expect(findTier(tier.id)).toBe(tier);
    }
  });

  it("answers null for retired and unknown ids", () => {
    expect(findTier("personal")).toBeNull();
    expect(findTier("enterprise")).toBeNull();
    expect(findTier("scale")).toBeNull();
    expect(findTier("")).toBeNull();
    expect(findTier("  ")).toBeNull();
    expect(findTier(undefined as unknown as string)).toBeNull();
  });

  it("trims and lowercases, so a raw URL segment or stored label works", () => {
    expect(findTier("  PRO  ")).toBe(findTier("pro"));
  });
});

describe("matchTier", () => {
  it("labels a stored plan with the one tier its kind provisions", () => {
    expect(matchTier({ kind: "personal" })).toBe("starter");
    expect(matchTier({ kind: "enterprise" })).toBe("pro");
    for (const tier of PLAN_TIERS) {
      expect(matchTier({ kind: tier.kind })).toBe(tier.id);
    }
  });

  /**
   * The trap this function cannot see, pinned so nobody removes the guard at the call site.
   *
   * `defaultPlanRecord` is what the host hands out for a tenant with NO plan row, because
   * entitlement enforcement fails open — and it has a kind like any stored row. So `matchTier`
   * names a tier here and is not wrong; it was simply asked the wrong question. Deciding whether a
   * row exists belongs to the caller, and `packages/host/src/handlers/billing.ts` does it with
   * `findPlanRecord` so that `tierId` and `current` are `null` for a tenant nobody sold anything to.
   */
  it("cannot tell a sale from the fail-open default, which is why the caller must", () => {
    const record = defaultPlanRecord("tenant-1", Date.UTC(2026, 8, 21));
    expect(matchTier({ kind: record.kind })).toBe("starter");
  });

  it("returns null for a kind that is not a plan kind at all", () => {
    expect(matchTier({ kind: "scale" as never })).toBeNull();
    expect(matchTier({ kind: undefined as never })).toBeNull();
  });
});
