import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryRouter } from "react-router-dom";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it } from "vitest";
import { AgentsPage } from "@/components/agents-page";
import { AgentHarnessPanel } from "@/components/agent-harness-panel";
import { AgentHistoryList, AgentNewChatLink } from "@/components/agent-chat-controls";
import { applyLocale, resetLocaleForTests } from "./i18n";
import { primeUnifiedAgentsCache, unifiedAgentNavHandle } from "./unified-agents";
import { defaultAgentFixture, templateFixture, unifiedAgentFixture } from "./unified-agent-fixtures";

function renderPage() {
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={["/agents"]}>
      <AgentsPage />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  resetLocaleForTests();
  applyLocale("en");
  primeUnifiedAgentsCache({
    agents: [
      defaultAgentFixture({ name: "Nultron" }),
      unifiedAgentFixture({
        id: "agent-rina",
        slug: "rina",
        name: "Rina",
        role: "Research analyst",
        provenance: "template:research",
        templateId: "research",
        templateLabel: "Research",
        templateUpdated: true,
      }),
    ],
    templates: [templateFixture()],
    toolCeiling: ["web_search", "research_dossier"],
  });
});

describe("AgentsPage", () => {
  it("renders Your agents first with default protection, provenance, and template update review", () => {
    const html = renderPage();
    expect(html.indexOf('data-testid="agents-your-list"')).toBeLessThan(html.indexOf('data-testid="agents-templates-list"'));
    expect(html).toContain('data-testid="agent-card"');
    expect(html).toContain('data-testid="agent-always"');
    expect(html).toContain('data-testid="agent-template-updated"');
    expect(html).toContain("Research template");
    expect(html).toContain('data-testid="agent-open"');
    expect(html).toContain('data-testid="agent-edit"');
    expect(html).toContain('data-testid="agent-delete"');
    expect(html).toContain('data-testid="agent-new-blank"');
  });

  it("renders template guidance and the brief workflow controls", () => {
    const html = renderPage();
    expect(html).toContain('data-testid="template-card"');
    expect(html).toContain('data-testid="template-add"');
    expect(html).toContain("Sourced research reports.");
    expect(html).toContain("Pick it when sources matter.");
    expect(html).toContain("Research three competitors.");
    expect(html).toContain('data-testid="agents-brief-input"');
    expect(html).toContain('data-testid="agents-brief-submit"');
  });

  it("keeps the create/propose/install calls behind the unified API client", async () => {
    const source = readSource();
    expect(source).toContain("createUnifiedAgent({ templateId: template.id })");
    expect(source).toContain("deleteUnifiedAgent(agent.id)");
    expect(source).toContain("proposeUnifiedAgents(text)");
    expect(source).toContain("installUnifiedAgents");
  });

  it("preserves the agent ID navHandle across New Chat and history links when legacy slugs collide", () => {
    const shared = unifiedAgentFixture({ id: "fin-shared", slug: "va-finance", name: "Shared Finance" });
    const personal = unifiedAgentFixture({ id: "fin-personal", slug: "va-finance", name: "Personal Finance" });
    const navHandle = unifiedAgentNavHandle([shared, personal], personal);
    expect(navHandle).toBe("fin-personal");

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <AgentNewChatLink agent={personal} navHandle={navHandle} />
        <AgentHistoryList
          agent={personal}
          navHandle={navHandle}
          threads={[
            {
              id: "thread-9",
              title: "Q4 cash",
              agentId: "fin-personal",
              agentName: "Personal Finance",
              isDefaultChat: false,
              createdAt: "2026-12-07T00:00:00Z",
            },
          ]}
          loaded
          error={null}
        />
      </MemoryRouter>,
    );
    expect(html).toContain('href="/chat?agent=fin-personal"');
    expect(html).toContain('href="/chat?agent=fin-personal&amp;thread=thread-9"');
    expect(html).not.toContain("agent=va-finance");
  });

  it("renders v3 primitives, featured generalist mascot card, stepper, guardrails strip, and progressive disclosure", () => {
    const html = renderPage();
    expect(html).toContain('data-ui="page-header"');
    expect(html).toContain('data-ui="card"');
    expect(html).toContain('data-ui="icon-tile"');
    expect(html).toContain('data-ui="badge"');
    expect(html).toContain('data-ui="stepper"');
    expect(html).toContain('data-mascot="nultron"');
    expect(html).toContain('data-testid="agents-guardrails"');
    expect(html).toContain('<details class="agents-disclosure"');
  });

  it("keeps agents-page.css and agent-harness.css free of legacy font families and banned violet/pink colors", () => {
    const webDir = join(dirname(fileURLToPath(import.meta.url)), "..");
    for (const file of ["agents-page.css", "agent-harness.css"]) {
      const css = readFileSync(join(webDir, "components", file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
      expect(css, file).not.toMatch(/DM Sans|Source Serif 4/i);
      expect(css, file).not.toMatch(/#(7b5cff|ff4f9a|8b5cf6|ff5c8a|7c3aed|4f46e5|db2777|c026d3)/i);
      expect(css, file).not.toMatch(/\b(violet|lavender|purple|magenta|fuchsia|pink)\b/i);
    }
  });

  it("declutters technical harness configuration behind progressive disclosure while keeping studio access visible", () => {
    const specialist = unifiedAgentFixture({
      id: "agent-rina",
      slug: "rina",
      name: "Rina",
      role: "Research analyst",
      mode: "research",
      templateId: "research",
    });
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <AgentHarnessPanel agent={specialist} name="Rina" onClose={() => {}} onOpenStudio={() => {}} />
      </MemoryRouter>,
    );
    expect(html).toContain('data-testid="agent-harness-panel"');
    expect(html).toContain('data-testid="agent-harness-open-studio"');
    expect(html).toContain('data-testid="agent-harness-own-details"');
    expect(html).toContain('data-testid="agent-harness-in-chat-details"');
  });
});

function readSource(): string {
  return readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "components", "agents-page.tsx"), "utf8");
}
