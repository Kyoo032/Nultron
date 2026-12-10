import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import { AgentChatHeader } from "@/components/agent-chat-controls";
import { ChatDetailsContent, ChatDetailsPopover, contextUsagePercent } from "@/components/agent-chat-details";
import { ChatComposer } from "@/components/chat-composer";
import { DossierCard } from "@/components/chat-dossier-card";
import { ChatTurn, toolStepState } from "@/components/chat-turn";
import { WorkingStatus } from "@/components/working-status";
import { applyLocale, resetLocaleForTests } from "./i18n";

const web = join(dirname(fileURLToPath(import.meta.url)), "..");
const chatCss = readFileSync(join(web, "components", "chat", "chat.css"), "utf8").replace(/\r\n/g, "\n");

function render(node: React.ReactNode): string {
  return renderToStaticMarkup(<MemoryRouter initialEntries={["/chat"]}>{node}</MemoryRouter>);
}

afterEach(() => resetLocaleForTests());

describe("v3 Chat topbar and Chat Details popover", () => {
  const agent = { slug: "quick-chat", mode: "chat", templateId: null, isDefault: true } as const;

  it("shows the live status badge only while a reply is running, and mounts the details trigger", () => {
    const idleHtml = render(
      <AgentChatHeader
        agent={agent}
        name="Nultron"
        running={false}
        details={<ChatDetailsPopover usedTokens={1200} contextLength={100_000} parts={[]} />}
      />,
    );
    expect(idleHtml).not.toContain('data-testid="chat-live-badge"');
    expect(idleHtml).toContain('data-testid="chat-details-trigger"');

    const liveHtml = render(<AgentChatHeader agent={agent} name="Nultron" running />);
    expect(liveHtml).toContain('data-testid="chat-live-badge"');
    expect(liveHtml).toContain(">Live<");

    applyLocale("id");
    const liveId = render(<AgentChatHeader agent={agent} name="Nultron" running />);
    expect(liveId).toContain(">Aktif<");
  });

  it("formats context usage as a percentage (never dollars) and lists sources + agent team sessions", () => {
    expect(contextUsagePercent(25_000, 100_000)).toBe(25);
    expect(contextUsagePercent(150_000, 100_000)).toBe(100);
    expect(contextUsagePercent(500, undefined)).toBe(0);

    const html = render(
      <ChatDetailsContent
        usedTokens={42_000}
        contextLength={100_000}
        parts={[
          { label: "Conversation", tokens: 30_000 },
          { label: "Knowledge", detail: "2 pinned", tokens: 12_000 },
        ]}
        teamSessions={[
          {
            id: "sub-1",
            parentThreadId: "thr-1",
            childThreadId: "thr-child-1",
            agentKey: "research",
            agentKind: "mode",
            agentName: "Research",
            task: "Verify Q4 numbers",
            status: "running",
            summary: "",
            truncated: false,
            toolsUsed: ["web_search"],
            createdAt: "2026-12-08T00:00:00Z",
            updatedAt: "2026-12-08T00:00:05Z",
          },
        ]}
      />,
    );
    expect(html).toContain('data-testid="chat-details-percent"');
    expect(html).toContain("42% used");
    expect(html).not.toContain("$");
    expect(html).toContain('data-ui="meter"');
    expect(html).toContain('data-testid="chat-details-sources"');
    expect(html).toContain("Knowledge · 2 pinned");
    expect(html).toContain('data-testid="chat-details-team-item"');
    expect(html).toContain("Research");
  });
});

describe("v3 Thinking cascade and WorkingStatus", () => {
  it("classifies tool steps into run, done, and error states", () => {
    expect(toolStepState({ key: "web_search", status: "started" })).toBe("run");
    expect(toolStepState({ key: "web_search", status: "completed", output: { ok: true } })).toBe("done");
    expect(toolStepState({ key: "web_search", status: "completed", output: { ok: false, error: "timeout" } })).toBe(
      "error",
    );
  });

  it("renders the collapsible Thinking shimmer pill, cascading step rows, rail fill, and tabular durations", () => {
    const html = render(
      <ChatTurn
        role="assistant"
        live={{
          thinking: "Comparing quarterly filings",
          running: true,
          streaming: "",
          tools: [
            {
              key: "web_search",
              status: "completed",
              input: { query: "Q4 revenue" },
              output: { ok: true, results: [] },
              startedAt: 1000,
              finishedAt: 2400,
            },
            {
              key: "web_fetch",
              status: "started",
              input: { url: "https://example.com" },
              progress: "Reading filing…",
            },
          ],
        }}
      />,
    );
    expect(html).toContain('data-testid="message-thinking"');
    expect(html).toContain('data-live="true"');
    expect(html).toContain('data-busy=""');
    expect(html).toContain("chat-thinking-shimmer");
    expect(html).toContain('data-testid="thinking-step-count"');
    expect(html).toContain("2 steps");
    expect(html).toContain("--fill:0.5");
    expect(html).toContain('data-state="done"');
    expect(html).toContain('data-state="run"');
    expect(html).toContain('data-testid="message-tool-duration"');
    expect(html).toContain("1.4 s");
  });

  it("renders WorkingStatus with the shimmer busy pill and optional metrics", () => {
    const html = render(<WorkingStatus label="Working…" testId="ws-1" steps={3} elapsedSeconds={2.5} />);
    expect(html).toContain('data-ui="working-status"');
    expect(html).toContain('data-busy=""');
    expect(html).toContain("chat-thinking-shimmer");
    expect(html).toContain("3 steps");
    expect(html).toContain("2.5 s");
  });
});

describe("v3 Composer motion and Dossier side sheet", () => {
  it("mounts the orbiting focus ring and empty send state on the composer", () => {
    const html = render(
      <ChatComposer threadId={null} modalities={["text"]} onDelta={() => {}} onComplete={() => {}} />,
    );
    expect(html).toContain('class="composer-orbit-ring"');
    expect(html).toContain('data-state="empty"');
  });

  it("renders DossierCard with the v3 card recipe and slide-over side sheet when open", () => {
    const html = render(
      <DossierCard
        defaultOpen
        initialMarkdown="## Summary\n\nKey finding."
        model={{
          artifactId: "art-1",
          title: "Market overview",
          summary: "Summary",
          sections: ["Summary"],
          sourceCount: 4,
          checksPassed: true,
          failedChecks: 0,
        }}
      />,
    );
    expect(html).toContain("chat-result-card");
    expect(html).toContain("chat-dossier-scrim");
    expect(html).toContain("chat-dossier-sheet");
    expect(html).toContain('data-testid="chat-dossier-sheet-close"');
  });

  it("keeps chat.css free of violet, lavender, pink, and raw motion literals", () => {
    const stripped = chatCss.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(stripped).not.toMatch(/violet|lavender|pink|purple|magenta|#[789a-f][0-5][0-9a-f]{2}[89a-f][0-9a-f]/i);
    expect(stripped).toContain("@media (prefers-reduced-motion: reduce)");
    expect(stripped).toContain('html[data-ambient="paused"][data-ambient-reason="hidden"]');
  });
});
