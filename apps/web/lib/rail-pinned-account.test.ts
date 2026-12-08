/**
 * The v3 rail pins its account block and one-click Settings button in a non-scrolling footer below
 * the scrolling `<nav>`, so account controls stay reachable at every viewport height while legacy
 * `AppRail` `.rail-pinned` / `[data-rail-row]` rules are gone from `globals.css`.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const web = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (relative: string) => readFileSync(join(web, relative), "utf8").replace(/\r\n/g, "\n");

const agentRail = read("components/agent-rail.tsx");
const agentRailCss = read("components/agent-rail.css");
const globalsCss = read("app/globals.css");

describe("v3 rail pinned footer & navigation wiring", () => {
  it("retires the legacy AppRail component and its dead CSS rules", () => {
    expect(existsSync(join(web, "components/app-rail.tsx"))).toBe(false);
    expect(globalsCss).not.toContain(".rail-pinned");
    expect(globalsCss).not.toContain("[data-rail-row]");
  });

  it("keeps the account footer outside the scrolling nav so it stays pinned at any viewport height", () => {
    const navClose = agentRail.indexOf("</nav>");
    const footer = agentRail.indexOf('data-testid="rail-footer"');
    const accountGroup = agentRail.indexOf('data-testid="rail-account-group"');
    expect(navClose).toBeGreaterThan(-1);
    expect(footer).toBeGreaterThan(navClose);
    expect(accountGroup).toBeGreaterThan(footer);
    expect(agentRailCss).toContain(".agent-rail-scroll {\n  flex: 1 1 0;\n  min-height: 0;\n  overflow-y: auto;");
    expect(agentRailCss).toContain(".agent-rail-foot {\n  flex: none;");
  });

  it("wires every daily, organisation, connect, and account destination", () => {
    for (const testId of [
      "mode-chat",
      "dashboard-link",
      "workspaces-link",
      "mode-knowledge",
      "team-link",
      "customers-link",
      "channels-link",
      "mcp-link",
      "data-sources-link",
      "rail-account-trigger",
      "usage-link",
      "activity-link",
      "settings-link",
    ]) {
      expect(agentRail, testId).toContain(testId);
    }
  });

  it("keeps the 28px sub-list rows for shared submenu helpers", () => {
    expect(read("components/rail-submenu.tsx")).toContain("export const ROW_PX = 28");
  });
});
