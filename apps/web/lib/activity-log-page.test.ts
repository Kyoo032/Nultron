import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AUDIT_EVENTS } from "@agentforge/core";
import { EVENT_OPTIONS } from "@/components/activity-log-page";

const here = dirname(fileURLToPath(import.meta.url));

function loadSettingsLocale(locale: "en" | "id"): Record<string, string> {
  return JSON.parse(readFileSync(resolve(here, "../locales", locale, "settings.json"), "utf8")) as Record<
    string,
    string
  >;
}

describe("activity-log-page EVENT_OPTIONS parity (SEC-10)", () => {
  it("lists every event in AUDIT_EVENTS with zero drift", () => {
    expect([...EVENT_OPTIONS].sort()).toEqual([...AUDIT_EVENTS].sort());
    expect(EVENT_OPTIONS.length).toBe(AUDIT_EVENTS.length);
  });

  it("provides non-empty EN and ID labels for every audit event", () => {
    const en = loadSettingsLocale("en");
    const id = loadSettingsLocale("id");
    for (const event of EVENT_OPTIONS) {
      const key = `activity.events.${event}`;
      expect(typeof en[key], `en/${key}`).toBe("string");
      expect(en[key]?.trim(), `en/${key}`).not.toBe("");
      expect(typeof id[key], `id/${key}`).toBe("string");
      expect(id[key]?.trim(), `id/${key}`).not.toBe("");
    }
  });
});
