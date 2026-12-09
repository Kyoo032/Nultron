import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { chargeTurnBudget, createTurnBudget } from "./budget";

const EPSILON = 1e-9;
const usd = (cents: number): number => cents / 100;

describe("the Edit agent turn budget", () => {
  it("never admits charges past the cap, and a rollback returns exactly its own charge", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 50, max: 5_000 }),
        fc.array(fc.integer({ min: 1, max: 500 }), { maxLength: 30 }),
        (capCents, estimateCents) => {
          const budget = createTurnBudget({ capUsd: usd(capCents) });
          const accepted: Array<{ estimate: number; release: () => void }> = [];

          for (const cents of estimateCents) {
            const estimate = usd(cents);
            const before = budget.spentUsd;
            const result = chargeTurnBudget(budget, estimate);
            if (result.ok) {
              expect(before + estimate).toBeLessThanOrEqual(budget.turnBudget + EPSILON);
              expect(budget.spentUsd).toBeCloseTo(before + estimate, 10);
              accepted.push({ estimate, release: result.release });
            } else {
              expect(before + estimate).toBeGreaterThan(budget.turnBudget - EPSILON);
              expect(budget.spentUsd).toBeCloseTo(before, 10);
            }
          }

          let expected = budget.spentUsd;
          for (const charge of accepted.reverse()) {
            charge.release();
            charge.release();
            expected -= charge.estimate;
            expect(budget.spentUsd).toBeCloseTo(Math.max(0, expected), 10);
          }
          expect(budget.spentUsd).toBeCloseTo(0, 10);
        },
      ),
      { numRuns: 100 },
    );
  });
});
