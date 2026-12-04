/**
 * The Chat usage chip's destination (Devin Review on #316).
 *
 * When the chip shows the hosted licence quota, the number lives on the Settings plan card
 * (`account-plan-quota`). `/usage` meters the gateway key — a different quota with a different
 * period — so sending the licence number there showed the customer a different meter.
 */
import { describe, expect, it } from "vitest";
import { hostedPlanHref } from "@/components/chat-usage-chip";

describe("ChatUsageChip destination", () => {
  it("sends the hosted licence quota to Settings, where the plan card shows it", () => {
    expect(hostedPlanHref()).toBe("/settings");
  });
});
