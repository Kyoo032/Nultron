import { MemoryRouter } from "react-router-dom";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it } from "vitest";
import { AgentRailView, activeUnifiedAgentSlug, type AgentRailViewProps } from "@/components/agent-rail";
import { applyLocale, resetLocaleForTests } from "./i18n";
import { defaultAgentFixture, unifiedAgentFixture } from "./unified-agent-fixtures";

const AGENTS = [
  defaultAgentFixture(),
  unifiedAgentFixture({ slug: "va-research", name: "Rina", mode: "research", createdAt: "2026-01-02T00:00:00.000Z" }),
  unifiedAgentFixture({ slug: "tb-sales", name: "Sales assistant", role: "Pricing", createdAt: "2026-01-03T00:00:00.000Z" }),
];

function markup(over: Partial<AgentRailViewProps> = {}): string {
  return renderToStaticMarkup(
    <MemoryRouter>
      <AgentRailView
        agents={AGENTS}
        loaded
        activeSlug="va-research"
        pathname="/chat"
        productName="Acme Desk"
        logoSrc=""
        bundledMark={false}
        {...over}
      />
    </MemoryRouter>,
  );
}

function links(html: string): string[] {
  return html.match(/<a [^>]*>/g) ?? [];
}
function attr(tag: string, name: string): string | null {
  return tag.match(new RegExp(`${name}="([^"]*)"`))?.[1] ?? null;
}
function byId(html: string, id: string): string {
  return links(html).find((tag) => attr(tag, "data-testid") === id) ?? "";
}

beforeEach(() => {
  resetLocaleForTests();
  applyLocale("en");
});

describe("AgentRailView unified agents", () => {
  it("draws the default first and every desk agent by slug, with no separate team-bot section", () => {
    const html = markup();
    const accountAt = html.indexOf('data-testid="rail-account-group"');
    const agentLinks = links(html.slice(0, accountAt));
    expect(agentLinks.map((tag) => attr(tag, "data-testid"))).toEqual(["mode-chat", "agent-va-research", "agent-tb-sales"]);
    expect(agentLinks.map((tag) => attr(tag, "href"))).toEqual(["/chat", "/chat?agent=va-research", "/chat?agent=tb-sales"]);
    expect(html).toContain("Rina");
    expect(html).toContain("Sales assistant");
    expect(html).not.toContain("rail-team-bots");
    expect(html).toContain("Your agents");
  });

  it("marks the active unified slug and keeps the agents account link on /agents", () => {
    const html = markup();
    expect(attr(byId(html, "agent-va-research"), "aria-current")).toBe("page");
    expect(attr(byId(html, "workspaces-link"), "href")).toBe("/agents");
  });

  it("names the default Chat and puts the product name in the brand header", () => {
    const html = markup();
    expect(html).toContain('data-testid="rail-brand-name">Acme Desk<');
    expect(attr(byId(html, "mode-chat"), "aria-label")).toBe("Chat");
  });

  it("draws the generalist plus quiet placeholders while the first host answer is pending", () => {
    const html = markup({ agents: [], loaded: false, activeSlug: "quick-chat" });
    expect(attr(byId(html, "mode-chat"), "href")).toBe("/chat");
    expect((html.match(/agent-rail-skeleton/g) ?? []).length).toBeGreaterThan(0);
  });
});

describe("activeUnifiedAgentSlug", () => {
  it("resolves exact slugs, row ids, and legacy mode shorthand on /chat", () => {
    expect(activeUnifiedAgentSlug("/chat", new URLSearchParams("agent=va-research"), AGENTS)).toBe("va-research");
    expect(activeUnifiedAgentSlug("/chat", new URLSearchParams("agent=agent-va-research"), AGENTS)).toBe("va-research");
    expect(activeUnifiedAgentSlug("/chat", new URLSearchParams("agent=research"), AGENTS)).toBe("va-research");
    expect(activeUnifiedAgentSlug("/chat", new URLSearchParams(""), AGENTS)).toBe("quick-chat");
  });

  it("matches a studio path through the agent's mode", () => {
    expect(activeUnifiedAgentSlug("/documents/scan", new URLSearchParams(), [
      unifiedAgentFixture({ slug: "docs-agent", mode: "documents" }),
    ])).toBe("docs-agent");
    expect(activeUnifiedAgentSlug("/settings", new URLSearchParams(), AGENTS)).toBeNull();
  });
});
