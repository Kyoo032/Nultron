import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it } from "vitest";
import { AgentRailView, type AgentRailViewProps } from "@/components/agent-rail";
import {
  AGENT_RAIL_AGENTS_KEY,
  AGENT_RAIL_STATE_KEY,
  applyRailAttribute,
  RAIL_PHONE_MAX_WIDTH,
  RAIL_WIDE_MIN_WIDTH,
  readStoredRailAgentsOpen,
  readStoredRailCollapsed,
  writeStoredRailAgentsOpen,
  writeStoredRailCollapsed,
} from "./agent-rail-state";
import { applyLocale, resetLocaleForTests } from "./i18n";
import { installMiniDom, type MiniDom } from "./test-dom";
import { defaultAgentFixture, unifiedAgentFixture } from "./unified-agent-fixtures";

const AGENTS = [defaultAgentFixture(), unifiedAgentFixture({ slug: "va-research", name: "Researcher", mode: "research" })];

type MiniEl = MiniDom["document"]["body"];

function setupPopoverDom() {
  const dom = installMiniDom();
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancel = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  return {
    ...dom,
    restore: () => {
      globalThis.requestAnimationFrame = prevRaf;
      globalThis.cancelAnimationFrame = prevCancel;
      dom.restore();
    },
  };
}

function findByTestId(root: MiniEl, testId: string): MiniEl | null {
  if (typeof root.getAttribute === "function" && root.getAttribute("data-testid") === testId) {
    return root;
  }
  for (const child of root.childNodes) {
    const hit = findByTestId(child as MiniEl, testId);
    if (hit) {
      return hit;
    }
  }
  return null;
}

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

describe("AgentRail collapse & phone states", () => {
  it("marks expanded and collapsed shells with data-rail and syncs html[data-rail]", () => {
    expect(markup()).toContain('data-rail="full"');
    expect(markup({ collapsed: true })).toContain('data-rail="min"');
    expect(RAIL_WIDE_MIN_WIDTH).toBe(1280);
    expect(RAIL_PHONE_MAX_WIDTH).toBe(768);

    const dom = installMiniDom();
    try {
      applyRailAttribute(true, false);
      expect(dom.document.documentElement.getAttribute("data-rail")).toBe("collapsed");
      applyRailAttribute(false, false);
      expect(dom.document.documentElement.getAttribute("data-rail")).toBe("expanded");
      applyRailAttribute(true, true);
      expect(dom.document.documentElement.getAttribute("data-rail")).toBe("expanded");
    } finally {
      dom.restore();
    }
  });

  it("persists rail collapse and agents disclosure choices in storage", () => {
    const map = new Map<string, string>();
    const storage = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        map.set(key, value);
      },
    };
    expect(readStoredRailCollapsed(storage)).toBeNull();
    writeStoredRailCollapsed(true, storage);
    expect(map.get(AGENT_RAIL_STATE_KEY)).toBe("collapsed");
    expect(readStoredRailCollapsed(storage)).toBe(true);
    writeStoredRailCollapsed(false, storage);
    expect(readStoredRailCollapsed(storage)).toBe(false);

    expect(readStoredRailAgentsOpen(storage)).toBeNull();
    writeStoredRailAgentsOpen(true, storage);
    expect(map.get(AGENT_RAIL_AGENTS_KEY)).toBe("open");
    expect(readStoredRailAgentsOpen(storage)).toBe(true);
    writeStoredRailAgentsOpen(false, storage);
    expect(readStoredRailAgentsOpen(storage)).toBe(false);
  });

  it("keeps unified agent links reachable via the virtual agents popover when collapsed", async () => {
    const html = markup({ collapsed: true });
    expect(html).toContain('data-testid="workspaces-link"');
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).toContain('data-testid="rail-collapsed-sessions"');

    const dom = setupPopoverDom();
    const container = dom.document.createElement("div");
    dom.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    try {
      await act(async () => {
        root.render(
          <MemoryRouter initialEntries={["/chat"]}>
            <AgentRailView
              agents={AGENTS}
              loaded
              activeSlug="quick-chat"
              pathname="/chat"
              productName="Acme Desk"
              logoSrc=""
              bundledMark={false}
              collapsed
              initialPopover="agents"
            />
          </MemoryRouter>,
        );
      });

      const pop = findByTestId(dom.document.body, "rail-agents-popover");
      expect(pop).not.toBeNull();
      if (!pop) throw new Error("expected rail-agents-popover");
      const researchLink = findByTestId(pop, "agent-va-research");
      expect(researchLink?.getAttribute("href")).toBe("/chat?agent=va-research");

      await act(async () => {
        root.unmount();
      });
    } finally {
      dom.restore();
    }
  });

  it("uses the top menu bar and bottom sheet with grab handle and scrim on phone", () => {
    const html = markup({ menu: true, collapsed: false, onDismiss: () => undefined });
    expect(html).toContain('data-testid="rail-bar"');
    expect(html).toContain('data-testid="rail-brand-name"');
    expect(html).toContain('data-sheet="true"');
    expect(html).toContain('class="agent-rail-grab"');
    expect(html).toContain('data-testid="rail-scrim"');
  });
});
