import { MemoryRouter } from "react-router-dom";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it } from "vitest";
import { AGENTS_HUB_PATHS, AGENTS_TABS, AgentsShell, isAgentsHubPath } from "@/components/agents-shell";
import { applyLocale, resetLocaleForTests } from "./i18n";

beforeEach(() => {
  resetLocaleForTests();
  applyLocale("en");
});

function renderAt(path: string): string {
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={[path]}>
      <AgentsShell>
        <div data-testid="agents-body">Body</div>
      </AgentsShell>
    </MemoryRouter>,
  );
}

describe("AgentsShell", () => {
  it("renders one Agents hub with no Team tab", () => {
    const html = renderAt("/agents");
    expect(html).toContain('data-testid="agents-shell"');
    expect(html).toContain('data-testid="agents-tabs"');
    expect(html).toContain('data-testid="agents-body"');
    expect(AGENTS_HUB_PATHS).toEqual(["/agents"]);
    expect(AGENTS_TABS).toHaveLength(1);
    expect(html).toContain('data-testid="agents-tab-agents"');
    expect(html).toContain('href="/agents"');
    expect(html).toContain(">Agents<");
    expect(html).not.toContain('data-testid="agents-tab-team"');
    expect(html).not.toContain(">Team<");
  });

  it("marks the single Agents tab current on /agents", () => {
    const html = renderAt("/agents");
    expect(html).toContain('aria-current="page" data-testid="agents-tab-agents"');
  });

  it("translates the Agents label in Bahasa Indonesia", () => {
    applyLocale("id");
    expect(renderAt("/agents")).toContain(">Agen<");
  });

  it("matches /agents plus legacy /workspaces and /team paths, excluding other account paths", () => {
    for (const path of ["/agents", "/agents/agent-1", "/workspaces", "/team", "/workspaces/more", "/team/new"]) {
      expect(isAgentsHubPath(path), path).toBe(true);
    }
    for (const path of ["/chat", "/dashboard", "/settings", "/channels", "/customers", "/mcp", "/usage", "/knowledge"]) {
      expect(isAgentsHubPath(path), path).toBe(false);
    }
  });
});
