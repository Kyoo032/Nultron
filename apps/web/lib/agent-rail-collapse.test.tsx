import { MemoryRouter } from "react-router-dom";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it } from "vitest";
import { AgentRailView, type AgentRailViewProps } from "@/components/agent-rail";
import { applyLocale, resetLocaleForTests } from "./i18n";
import { defaultAgentFixture, unifiedAgentFixture } from "./unified-agent-fixtures";

const AGENTS = [defaultAgentFixture(), unifiedAgentFixture({ slug: "va-research", mode: "research" })];

function markup(over: Partial<AgentRailViewProps> = {}): string {
  return renderToStaticMarkup(
    <MemoryRouter>
      <AgentRailView
        agents={AGENTS}
        loaded
        activeSlug="quick-chat"
        pathname="/chat"
        productName="Acme Desk"
        logoSrc=""
        bundledMark={false}
        {...over}
      />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  resetLocaleForTests();
  applyLocale("en");
});

describe("AgentRail collapse states", () => {
  it("marks expanded and collapsed shells with data-rail", () => {
    expect(markup()).toContain('data-rail="full"');
    expect(markup({ collapsed: true })).toContain('data-rail="min"');
  });

  it("keeps unified agent links reachable when collapsed", () => {
    const html = markup({ collapsed: true });
    expect(html).toContain('href="/chat?agent=va-research"');
    expect(html).toContain('data-testid="agent-va-research"');
  });

  it("uses the menu bar for phone drawer state", () => {
    const html = markup({ menu: true, collapsed: false });
    expect(html).toContain('data-testid="rail-bar"');
    expect(html).toContain('data-testid="rail-brand-name"');
  });
});
