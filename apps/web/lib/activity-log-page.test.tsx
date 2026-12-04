import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AUDIT_EVENTS } from "@agentforge/core";
import { ActivityLogPage, EVENT_OPTIONS } from "@/components/activity-log-page";
import { SESSIONS_OFF, SessionFixture, type SessionSnapshot } from "./session";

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

describe("Activity request metadata columns", () => {
  it("shows them to owners and the single local desk owner, not signed-out visitors or auditors", () => {
    const render = (value: SessionSnapshot) =>
      renderToStaticMarkup(
        <SessionFixture value={value}>
          <ActivityLogPage />
        </SessionFixture>,
      );
    const identity = { userId: "owner", orgId: "org", tenantId: "tenant", expiresAt: 0 };
    const owner: SessionSnapshot = {
      status: "signed-in",
      identity: { ...identity, role: "owner" },
      reason: null,
    };
    expect(render(owner)).toContain('colSpan="10"');
    expect(render(SESSIONS_OFF)).toContain('colSpan="10"');
    expect(render({ ...owner, identity: { ...identity, role: "auditor" } })).toContain('colSpan="8"');
    expect(render({ status: "signed-out", identity: null, reason: null })).toContain('colSpan="8"');
  });
});
