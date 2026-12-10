import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AgentRailView,
  type AgentRailViewProps,
  activeUnifiedAgentSlug,
  groupSessionsByRecency,
} from "@/components/agent-rail";
import { applyLocale, resetLocaleForTests } from "./i18n";
import { installMiniDom, type MiniDom } from "./test-dom";
import { defaultAgentFixture, unifiedAgentFixture } from "./unified-agent-fixtures";

const AGENTS = [
  defaultAgentFixture(),
  unifiedAgentFixture({ slug: "va-research", name: "Rina", mode: "research", createdAt: "2026-01-02T00:00:00.000Z" }),
  unifiedAgentFixture({
    slug: "tb-sales",
    name: "Sales assistant",
    role: "Pricing",
    createdAt: "2026-01-03T00:00:00.000Z",
  }),
];

type MiniEl = MiniDom["document"]["body"];

function setupPopoverDom() {
  const dom = installMiniDom();
  const store = new Map<string, string>();
  const win = dom.window as unknown as Record<string, unknown>;
  win.localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
  };
  (dom.document.documentElement as unknown as Record<string, unknown>).classList = {
    toggle: () => {},
  };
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

describe("AgentRailView v3 decluttered groups & unified agents", () => {
  it("folds specialist agents by default on /chat with count badge and preview tiles, and expands on /agents", () => {
    const folded = markup({ pathname: "/chat" });
    expect(folded).toContain('data-testid="rail-agents-toggle"');
    expect(folded).toContain('aria-expanded="false"');
    expect(folded).toContain('data-testid="rail-agents-count">2<');
    expect(folded).toContain('class="agent-rail-peek"');
    expect(folded).not.toContain("rail-team-bots");

    // Specialist links stay wired by slug for smooth grid reveal without a separate team-bot block.
    expect(attr(byId(folded, "agent-va-research"), "href")).toBe("/chat?agent=va-research");
    expect(attr(byId(folded, "agent-tb-sales"), "href")).toBe("/chat?agent=tb-sales");
    expect(attr(byId(folded, "agent-va-research"), "aria-current")).toBe("page");
    expect(folded).toContain("Rina");
    expect(folded).toContain("Sales assistant");

    // Visiting /agents opens the disclosure by default.
    const onAgents = markup({ pathname: "/agents", activeSlug: null });
    expect(onAgents).toContain('aria-expanded="true"');
    expect(attr(byId(onAgents, "workspaces-link"), "aria-current")).toBe("page");
  });

  it("renders Work, Organisation, Connect, quick actions, and Foot account block in EN and ID", () => {
    const en = markup({
      account: { name: "Kopi Senja", planLabel: "Pro", quotaPercent: 34 },
    });
    expect(en).toContain("Work");
    expect(en).toContain("Organisation");
    expect(en).toContain("Connect");
    expect(en).toContain('data-testid="rail-new-chat"');
    expect(en).toContain('data-testid="rail-search-sessions"');
    expect(attr(byId(en, "mode-chat"), "href")).toBe("/chat");
    expect(attr(byId(en, "dashboard-link"), "href")).toBe("/dashboard");
    expect(attr(byId(en, "workspaces-link"), "href")).toBe("/agents");
    expect(attr(byId(en, "mode-knowledge"), "href")).toBe("/knowledge");
    expect(attr(byId(en, "team-link"), "href")).toBe("/agents");
    expect(attr(byId(en, "customers-link"), "href")).toBe("/customers");
    expect(attr(byId(en, "channels-link"), "href")).toBe("/channels");
    expect(attr(byId(en, "mcp-link"), "href")).toBe("/mcp");
    expect(attr(byId(en, "data-sources-link"), "href")).toBe("/data-sources");
    expect(attr(byId(en, "settings-link"), "href")).toBe("/settings");
    expect(en).toContain('data-testid="rail-footer"');
    expect(en).toContain('data-testid="rail-account-group"');
    expect(en).toContain("Kopi Senja");
    expect(en).toContain("Pro");
    expect(en).toContain("34% of quota");

    applyLocale("id");
    const id = markup({
      account: { name: "Kopi Senja", planLabel: "Pro", quotaPercent: 34 },
    });
    expect(id).toContain("Kerja");
    expect(id).toContain("Organisasi");
    expect(id).toContain("Koneksi");
    expect(id).toContain("34% kuota");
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

  it("groups recent sessions into Today and Earlier", () => {
    const now = new Date("2026-12-08T14:00:00");
    const grouped = groupSessionsByRecency(
      [
        {
          id: "t1",
          title: "Today chat",
          agentId: "a",
          agentName: "Nultron",
          createdAt: "2026-12-08T09:30:00",
          isDefaultChat: true,
        },
        {
          id: "t2",
          title: "Earlier chat",
          agentId: "a",
          agentName: "Nultron",
          createdAt: "2026-12-05T10:00:00",
          isDefaultChat: true,
        },
      ],
      now,
    );
    expect(grouped.today.map((s) => s.id)).toEqual(["t1"]);
    expect(grouped.earlier.map((s) => s.id)).toEqual(["t2"]);
  });

  it("renders the Account popover with Usage, Activity, Settings, Theme, Language, quota card, and Sign out", async () => {
    const dom = setupPopoverDom();
    const container = dom.document.createElement("div");
    dom.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const onSignOut = vi.fn();
    try {
      await act(async () => {
        root.render(
          <MemoryRouter initialEntries={["/chat"]}>
            <AgentRailView
              agents={AGENTS}
              loaded
              activeSlug="quick-chat"
              pathname="/chat"
              productName="Nultron"
              logoSrc=""
              bundledMark
              initialPopover="account"
              account={{
                name: "Rina",
                sub: "Owner",
                planLabel: "Pro",
                quotaPercent: 42,
                periodEnd: "Jan 1, 2027",
                signedIn: true,
                onSignOut,
              }}
            />
          </MemoryRouter>,
        );
      });

      const popover = findByTestId(dom.document.body, "rail-account-popover");
      expect(popover).not.toBeNull();
      if (!popover) throw new Error("expected rail-account-popover");
      expect(findByTestId(popover, "rail-account-quota-card")?.textContent).toContain("42%");
      expect(findByTestId(popover, "usage-link")?.getAttribute("href")).toBe("/usage");
      expect(findByTestId(popover, "activity-link")?.getAttribute("href")).toBe("/activity");
      expect(findByTestId(popover, "account-settings-link")?.getAttribute("href")).toBe("/settings");
      expect(findByTestId(popover, "theme-toggle")).not.toBeNull();
      expect(findByTestId(popover, "language-toggle")).not.toBeNull();
      expect(findByTestId(popover, "rail-signout")?.textContent).toContain("Sign out");

      await act(async () => {
        root.unmount();
      });
    } finally {
      dom.restore();
    }
  });

  it("renders the Session search popover with search input and grouped sessions", async () => {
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
              productName="Nultron"
              logoSrc=""
              bundledMark
              initialPopover="sessions"
              sessions={[
                {
                  id: "s1",
                  title: "South Jakarta launch",
                  agentId: "a",
                  agentName: "Nultron",
                  createdAt: "2026-12-08T10:00:00.000Z",
                  isDefaultChat: true,
                },
                {
                  id: "s2",
                  title: "Roastery invoice check",
                  agentId: "a",
                  agentName: "Nultron",
                  createdAt: "2026-12-04T10:00:00.000Z",
                  isDefaultChat: true,
                },
              ]}
            />
          </MemoryRouter>,
        );
      });

      const pop = findByTestId(dom.document.body, "rail-sessions-popover");
      expect(pop).not.toBeNull();
      if (!pop) throw new Error("expected rail-sessions-popover");
      expect(findByTestId(pop, "rail-sessions-search-input")).not.toBeNull();
      expect(pop.textContent).toContain("South Jakarta launch");
      expect(pop.textContent).toContain("Roastery invoice check");

      await act(async () => {
        root.unmount();
      });
    } finally {
      dom.restore();
    }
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
    expect(
      activeUnifiedAgentSlug("/documents/scan", new URLSearchParams(), [
        unifiedAgentFixture({ slug: "docs-agent", mode: "documents" }),
      ]),
    ).toBe("docs-agent");
    expect(activeUnifiedAgentSlug("/settings", new URLSearchParams(), AGENTS)).toBeNull();
  });
});
