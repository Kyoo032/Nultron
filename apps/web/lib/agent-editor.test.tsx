import { MemoryRouter } from "react-router-dom";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it } from "vitest";
import { AgentEditor } from "@/components/agent-editor";
import { applyLocale, resetLocaleForTests } from "./i18n";
import { templateFixture, unifiedAgentFixture } from "./unified-agent-fixtures";

const template = templateFixture();
const agent = unifiedAgentFixture({
  id: "agent-rina",
  name: "Rina",
  templateId: "research",
  templateLabel: "Research",
  toolKeys: ["web_search", "research_dossier"],
  requiredTools: ["research_dossier"],
  templateUpdated: true,
});

function renderEditor() {
  return renderToStaticMarkup(
    <MemoryRouter>
      <AgentEditor agent={agent} templates={[template]} toolCeiling={["web_search", "research_dossier"]} />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  resetLocaleForTests();
  applyLocale("en");
});

describe("AgentEditor", () => {
  it("renders editable identity fields, grouped tools, ceiling copy, and locked required worker tools", () => {
    const html = renderEditor();
    expect(html).toContain('data-testid="agent-editor"');
    expect(html).toContain('value="Rina"');
    expect(html).toContain('data-testid="agent-editor-save"');
    expect(html).toContain('data-group="search"');
    expect(html).toContain('data-group="workers"');
    expect(html).toContain('data-required="true"');
    expect(html).toContain("disabled");
    expect(html).toContain("Template includes these; you can remove, not add beyond the host&#x27;s set");
  });

  it("renders guidance, view/reset template controls, and the non-destructive update banner", () => {
    const html = renderEditor();
    expect(html).toContain("Sourced research reports.");
    expect(html).toContain('data-testid="agent-template-view"');
    expect(html).toContain('data-testid="agent-template-reset"');
    expect(html).toContain('data-testid="agent-template-updated"');
    expect(html).toContain('data-testid="agent-template-keep"');
  });

  it("renders read-only controls without mutation actions when canEdit is false", () => {
    const readOnlyAgent = unifiedAgentFixture({
      ...agent,
      canEdit: false,
      canDelete: false,
    });
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <AgentEditor agent={readOnlyAgent} templates={[template]} toolCeiling={["web_search", "research_dossier"]} />
      </MemoryRouter>,
    );
    expect(html).toContain('data-testid="agent-editor-readonly"');
    expect(html).not.toContain('data-testid="agent-editor-save"');
    expect(html).not.toContain('data-testid="agent-template-reset"');
    expect(html).not.toContain('data-testid="agent-template-keep"');
  });
});
