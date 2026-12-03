import { afterEach, describe, expect, it } from "vitest";
import { applyLocale, resetLocaleForTests } from "./i18n";
import { quotaUsageLabel } from "./chat-usage-label";

afterEach(() => resetLocaleForTests());

describe("quotaUsageLabel (DFIND-230)", () => {
  it("is null when the key reports no percentage, so the chip shows nothing and no dash", () => {
    applyLocale("en");
    expect(quotaUsageLabel(null)).toBeNull();
    expect(quotaUsageLabel(undefined)).toBeNull();
    expect(quotaUsageLabel(Number.NaN)).toBeNull();
  });

  it("shows the quota used as a whole percentage, never as money", () => {
    applyLocale("en");
    expect(quotaUsageLabel(42.4)).toBe("Quota · 42% used");
    expect(quotaUsageLabel(0)).toBe("Quota · 0% used");
    expect(quotaUsageLabel(250)).toBe("Quota · 100% used");
    expect(quotaUsageLabel(42)).not.toMatch(/\$|USD/);
  });

  it("is localized", () => {
    applyLocale("id");
    expect(quotaUsageLabel(42)).toBe("Kuota · 42% terpakai");
  });
});
