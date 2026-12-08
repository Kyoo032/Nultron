"use client";

import { useEffect, useState } from "react";
import { productModeHref } from "@agentforge/core/product-modes";
import { AgentHarnessToggle, AgentHistoryButton, AgentNewChatLink } from "@/components/agent-chat-controls";
import { AgentHarnessPanel } from "@/components/agent-harness-panel";
import { ChatSession } from "@/components/chat-session";
import { DirectChatAdvisory } from "@/components/direct-chat-advisory";
import { TeamSessionsPanel, TeamSessionsToggle } from "@/components/team-sessions-panel";
import { useRouter } from "@/lib/nav";
import { assistantNameOf, useProductBrand } from "@/lib/product-brand";
import { useThreadSubagents } from "@/lib/team-sessions";
import {
  resolveUnifiedAgent,
  unifiedAgentDisplayName,
  unifiedAgentHref,
  unifiedAgentNavHandle,
  useUnifiedAgents,
} from "@/lib/unified-agents";

type Props = {
  /** The handle `/chat?agent=` names: a slug, legacy mode shorthand, `tb-*` row, or agent id. */
  agentHandle?: string | null;
  threadId?: string;
};

/**
 * One unified agent's place in the chat-first shell: its conversation, with the harness panel beside
 * it when that is open. The host owns the roster; this pane only resolves the handle and draws it.
 */
export function AgentChatPane({ agentHandle, threadId }: Props) {
  const router = useRouter();
  const brand = useProductBrand();
  const { agents, loading } = useUnifiedAgents();
  const [panelOpen, setPanelOpen] = useState(false);
  const [teamPanelOpen, setTeamPanelOpen] = useState(false);
  const [detailsSlot, setDetailsSlot] = useState<HTMLElement | null>(null);
  const defaultAgent = agents.find((entry) => entry.isDefault);
  const agent = agentHandle ? resolveUnifiedAgent(agents, agentHandle) : defaultAgent;
  const missing = !loading && !agent;
  const agentKey = agent?.id ?? "none";
  const { sessions: teamSessions } = useThreadSubagents(agent?.isDefault ? threadId : undefined, {
    open: teamPanelOpen,
  });
  const activeTeamCount = teamSessions.filter((item) => item.status === "running").length;

  useEffect(() => {
    if (missing) {
      // A saved conversation link (a delegation card, history) outlives the agent. Keep its thread so
      // the general Chat pane can still show the retained messages instead of an empty conversation.
      router.replace(threadId ? `/chat?thread=${encodeURIComponent(threadId)}` : unifiedAgentHref(defaultAgent?.slug ?? "quick-chat"));
    }
  }, [missing, router, defaultAgent?.slug, threadId]);

  // The panel belongs to the agent it was opened on.
  // biome-ignore lint/correctness/useExhaustiveDependencies: closing on an agent change is the point
  useEffect(() => {
    setPanelOpen(false);
    setTeamPanelOpen(false);
  }, [agentKey]);

  useEffect(() => {
    if (!panelOpen && !teamPanelOpen) {
      return;
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape" && !event.defaultPrevented) {
        setPanelOpen(false);
        setTeamPanelOpen(false);
      }
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [panelOpen, teamPanelOpen]);

  if (!agent) {
    // Not answered yet, or on its way back to the default agent: nothing to draw that would not jump.
    return <div className="agent-chat-pane" data-testid="agent-chat-pane" aria-busy="true" />;
  }

  const name = unifiedAgentDisplayName(agent, assistantNameOf(brand));
  const currentAgent = agent;
  const navHandle = unifiedAgentNavHandle(agents, currentAgent);
  /** A thread opened under the wrong agent's address moves to its own agent's, with the thread. */
  function openForeignThread(ownerAgentId: string, foreignThreadId: string) {
    const owner = agents.find((entry) => entry.id === ownerAgentId);
    router.replace(
      owner
        ? unifiedAgentHref(unifiedAgentNavHandle(agents, owner), foreignThreadId)
        : unifiedAgentHref(navHandle),
    );
  }

  const openStudio = agent.mode && agent.mode !== "chat" ? () => router.push(productModeHref(agent.mode ?? "chat")) : undefined;
  const brandName = assistantNameOf(brand);

  return (
    <div className="agent-chat-pane" data-testid="agent-chat-pane" data-agent={agent.slug}>
      <div className="agent-chat-main">
        {!agent.isDefault ? <DirectChatAdvisory agentName={name} brandName={brandName} /> : null}
        <ChatSession
          // Each agent is its own session: its threads, its live state, its header.
          key={agent.id}
          agentId={agent.isDefault ? undefined : agent.id}
          initialThreadId={threadId}
          // Live voice talks to the orchestrator only: the default agent keeps the mic.
          voiceEnabled={agent.isDefault}
          shell={{
            agent,
            navHandle,
            name,
            controls: (
              <>
                <AgentNewChatLink agent={agent} navHandle={navHandle} />
                <AgentHistoryButton agent={agent} navHandle={navHandle} name={name} activeThreadId={threadId ?? null} />
                {agent.isDefault ? (
                  <TeamSessionsToggle
                    count={teamSessions.length}
                    activeCount={activeTeamCount}
                    open={teamPanelOpen}
                    onToggle={() => {
                      setTeamPanelOpen((was) => !was);
                      setPanelOpen(false);
                    }}
                  />
                ) : null}
                <AgentHarnessToggle
                  name={name}
                  open={panelOpen}
                  onToggle={() => {
                    setPanelOpen((was) => !was);
                    setTeamPanelOpen(false);
                  }}
                />
              </>
            ),
            onForeignThread: openForeignThread,
            onOpenStudio: openStudio,
            detailsTarget: detailsSlot,
            teamSessions,
          }}
        />
      </div>
      {teamPanelOpen && agent.isDefault ? (
        <TeamSessionsPanel sessions={teamSessions} onClose={() => setTeamPanelOpen(false)} />
      ) : null}
      {panelOpen ? (
        <AgentHarnessPanel
          agent={agent}
          name={name}
          onClose={() => setPanelOpen(false)}
          onOpenStudio={openStudio}
          detailsRef={setDetailsSlot}
        />
      ) : null}
    </div>
  );
}
