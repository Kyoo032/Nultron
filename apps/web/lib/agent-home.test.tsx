import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AgentHome } from "@/components/agent-home";
import { defaultAgentFixture, unifiedAgentFixture } from "./unified-agent-fixtures";

function markup(agent = unifiedAgentFixture({ name: "Rina", role: "Research analyst", prompt: "Find sources first.\nThen synthesize." })) {
  return renderToStaticMarkup(<AgentHome agent={agent} name={agent.name} />);
}

describe("AgentHome", () => {
  it("uses the stored unified agent name, role, and prompt excerpt", () => {
    const html = markup();
    expect(html).toContain("Rina");
    expect(html).toContain("Research analyst");
    expect(html).toContain("Find sources first.");
    expect(html).toContain('data-testid="agent-home-prompt"');
  });

  it("does not fall back to mode locale names", () => {
    const html = markup(unifiedAgentFixture({ name: "Custom name", role: "Custom role", templateId: "research", mode: "research" }));
    expect(html).toContain("Custom name");
    expect(html).toContain("Custom role");
    expect(html).not.toContain("Research intelligence");
  });

  it("omits the studio action for the default agent", () => {
    const html = renderToStaticMarkup(<AgentHome agent={defaultAgentFixture()} name="Nultron" onOpenStudio={() => {}} />);
    expect(html).not.toContain("Open studio");
  });
});
