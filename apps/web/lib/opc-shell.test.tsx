import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it } from "vitest";
import { AgentRail, AgentRailView, type AgentRailViewProps } from "@/components/agent-rail";
import { AppShell } from "@/components/app-shell";
import { BrandMark } from "@/components/brand-mark";
import { ChatLauncher } from "@/components/chat-launcher";
import { NultronMascot } from "@/components/nultron/nultron-mascot";
import { applyLocale, resetLocaleForTests } from "./i18n";
import { renderOpcCases } from "./opc-shell-cases";
import { WEB_LOGO_SRC } from "./product-brand";

const BEFORE_THE_ANSWER: AgentRailViewProps = {
  agents: [],
  loaded: false,
  activeSlug: null,
  pathname: "/chat",
  productName: "Acme Desk",
  logoSrc: WEB_LOGO_SRC,
  bundledMark: false,
  onToggle: () => undefined,
};

const EXPECTED_CASES = [
  "rail-agent-path",
  "rail-no-shell",
  "rail-opc-shell",
  "shell-no-shell",
  "shell-opc-shell",
  "view-bundled-mark",
  "view-collapsed",
  "view-collapsed-toggle",
  "view-drawer",
  "view-expanded",
  "view-waiting",
] as const;

function inRouter(path: string, node: ReactNode): string {
  return renderToStaticMarkup(<MemoryRouter initialEntries={[path]}>{node}</MemoryRouter>);
}

function testIds(html: string): string[] {
  return [...html.matchAll(/data-testid="([^"]+)"/g)].map((match) => match[1] as string);
}

beforeEach(() => {
  resetLocaleForTests();
  applyLocale("en");
});

describe("the chat-first shell structural contract (v3)", () => {
  const cases = renderOpcCases({ AgentRailView, AgentRail, AppShell });

  it("covers every rail and shell state", () => {
    expect(Object.keys(cases).sort()).toEqual([...EXPECTED_CASES]);
  });

  it("mounts the v3 rail primitive and never emits retired enterprise or team-bot markers", () => {
    for (const [name, html] of Object.entries(cases)) {
      expect(html, name).toContain('data-testid="agent-rail"');
      expect(html, name).toContain('data-ui="rail"');
      expect(html, name).not.toContain("data-look");
      expect(html, name).not.toContain("data-product-shell");
      expect(html, name).not.toContain("rail-workspaces");
      expect(html, name).not.toContain("rail-badge");
      expect(html, name).not.toContain("rail-team-bots");
    }
  });

  it("starts expanded on wide desktops with all v3 decluttered groups and footer controls", () => {
    for (const name of ["view-expanded", "rail-no-shell", "rail-opc-shell", "shell-no-shell", "shell-opc-shell"]) {
      const html = cases[name] ?? "";
      const ids = testIds(html);
      expect(html, name).toContain('data-rail="full"');
      for (const required of [
        "rail-brand",
        "rail-brand-name",
        "rail-new-chat",
        "rail-search-sessions",
        "mode-chat",
        "dashboard-link",
        "workspaces-link",
        "mode-knowledge",
        "team-link",
        "customers-link",
        "channels-link",
        "mcp-link",
        "data-sources-link",
        "rail-footer",
        "rail-account-group",
        "rail-account-trigger",
        "settings-link",
      ]) {
        expect(ids, `${name}: missing ${required}`).toContain(required);
      }
    }
  });

  it("renders collapsed desktop mode with icon triggers, collapsed sessions button, and expand toggle", () => {
    const collapsed = cases["view-collapsed"] ?? "";
    expect(collapsed).toContain('data-rail="min"');
    expect(testIds(collapsed)).toContain("rail-collapsed-sessions");
    expect(testIds(collapsed)).not.toContain("rail-brand-name");
    expect(testIds(collapsed)).not.toContain("settings-link");

    const withToggle = cases["view-collapsed-toggle"] ?? "";
    expect(withToggle).toContain('data-rail="min"');
    expect(testIds(withToggle)).toContain("rail-expand");
  });

  it("renders the phone drawer backdrop scrim when onDismiss is wired", () => {
    const drawer = cases["view-drawer"] ?? "";
    expect(drawer).toContain('data-rail="full"');
    expect(testIds(drawer)).toContain("rail-scrim");
    expect(testIds(drawer)).toContain("rail-collapse");
  });

  it("highlights Agents on /agents/* and draws the bundled mark on the default brand", () => {
    expect(cases["rail-agent-path"]).toContain('aria-current="page"');
    expect(cases["view-bundled-mark"]).toContain("<img");
    expect(cases["view-bundled-mark"]).toContain("agent-rail-mark");
  });

  it("mounts AppShell with the v3 shell wrapper, main panel, backdrop, and page slot", () => {
    for (const name of ["shell-no-shell", "shell-opc-shell"]) {
      const html = cases[name] ?? "";
      expect(html).toContain('data-ui="app-shell"');
      expect(testIds(html)).toContain("app-main-panel");
      expect(testIds(html)).toContain("desk-backdrop");
      expect(testIds(html)).toContain("page");
    }
  });
});

describe("the chat-first rail before the host answers", () => {
  it("draws the three quiet skeleton tiles while the agents load, never legacy modes skeletons", () => {
    const html = inRouter("/chat", <AgentRailView {...BEFORE_THE_ANSWER} />);
    expect(html.match(/data-testid="agent-rail-skeleton"/g)).toHaveLength(3);
    expect(html).not.toContain('data-testid="rail-modes-skeleton"');
  });
});

describe("the chat-first home and mark", () => {
  it("keeps the ideas, the hero and the character on the empty chat", () => {
    const ids = testIds(inRouter("/chat", <ChatLauncher />));
    expect(ids).toContain("chat-suggestions");
    expect(ids).toContain("chat-hero");
    expect(ids).toContain("chat-hero-mascot");
  });

  it("still draws the character and the mark", () => {
    expect(renderToStaticMarkup(<NultronMascot state="idle" />)).toContain("chat-mascot");
    expect(renderToStaticMarkup(<BrandMark size={32} />)).toContain("<img");
  });
});
