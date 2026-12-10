"use client";

import { useState } from "react";
import { Badge, type BadgeTone, Button, Card, List } from "@/components/ui";
import { t } from "@/lib/i18n";
import { Link } from "@/lib/nav";
import type { DelegatedSessionInfo, DelegatedSessionStatus } from "@/lib/team-sessions";
import { unifiedAgentHref } from "@/lib/unified-agents";

function statusTone(status: DelegatedSessionStatus): BadgeTone {
  switch (status) {
    case "running":
      return "accent";
    case "completed":
      return "ok";
    default:
      return "danger";
  }
}

function sessionHref(session: DelegatedSessionInfo): string {
  return unifiedAgentHref(session.agentKey, session.childThreadId);
}

export function TeamSessionsToggle({
  count,
  activeCount,
  open,
  onToggle,
}: {
  count: number;
  activeCount: number;
  open: boolean;
  onToggle: () => void;
}) {
  const label = t("agents.teamSessions.toggle");
  return (
    <button
      type="button"
      className="agent-chat-btn relative"
      aria-label={label}
      title={label}
      aria-pressed={open}
      onClick={onToggle}
      data-testid="team-sessions-toggle"
      data-count={count}
      data-active={activeCount}
    >
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
        <circle cx="9" cy="7" r="4" />
        <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
        <path d="M16 3.13a4 4 0 0 1 0 7.75" />
      </svg>
      {count > 0 ? (
        <span
          className="absolute -right-1 -top-1 inline-flex min-w-[18px] items-center justify-center rounded-full bg-[var(--accent)] px-1 text-label font-semibold leading-none text-[var(--on-accent)]"
          data-testid="team-sessions-badge"
        >
          {count}
        </span>
      ) : null}
    </button>
  );
}

export function TeamSessionsPanel({
  sessions,
  onClose,
}: {
  sessions: readonly DelegatedSessionInfo[];
  onClose: () => void;
}) {
  const [expandedId, setExpandedId] = useState<string | null>(null);

  return (
    <aside
      className="agent-harness-panel"
      data-testid="team-sessions-panel"
      role="complementary"
      aria-label={t("agents.teamSessions.title")}
    >
      <header className="agent-harness-head">
        <div>
          <h2 className="agent-harness-title">{t("agents.teamSessions.title")}</h2>
        </div>
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          className="agent-harness-close"
          onClick={onClose}
          aria-label={t("harness.panel.close")}
          title={t("harness.panel.close")}
          data-testid="team-sessions-close"
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <path d="M18 6 6 18M6 6l12 12" />
          </svg>
        </Button>
      </header>

      <div className="agent-harness-body">
        <p className="text-label text-[var(--ink-3)]" data-testid="team-sessions-hint">
          {t("agents.teamSessions.hint")}
        </p>

        {sessions.length === 0 ? (
          <Card padded>
            <p className="text-control text-[var(--ink-3)]" data-testid="team-sessions-empty">
              {t("agents.teamSessions.empty")}
            </p>
          </Card>
        ) : (
          <List className="gap-3" data-testid="team-sessions-list">
            {sessions.map((session) => {
              const expanded = expandedId === session.id;
              return (
                <Card
                  as="li"
                  padded
                  key={session.id}
                  data-testid="team-session-item"
                  data-status={session.status}
                  data-agent={session.agentKey}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate text-control font-semibold text-[var(--ink)]">{session.agentName}</p>
                      <p className="mt-1 text-label text-[var(--ink-2)]">{session.task}</p>
                    </div>
                    <Badge
                      size="sm"
                      tone={statusTone(session.status)}
                      dot
                      live={session.status === "running"}
                      data-testid="team-session-status"
                    >
                      {t(`agents.teamSessions.status.${session.status}`)}
                    </Badge>
                  </div>

                  {session.toolsUsed.length > 0 ? (
                    <p className="mt-2 font-mono text-label text-[var(--ink-3)]">
                      {t("agents.teamSessions.tools", { tools: session.toolsUsed.join(" · ") })}
                    </p>
                  ) : null}

                  {session.error ? (
                    <p className="mt-2 text-label text-[var(--danger)]">{session.error}</p>
                  ) : null}

                  {expanded && session.summary ? (
                    <p
                      className="mt-3 break-words whitespace-pre-wrap border-t border-[var(--line)] pt-2 text-label text-[var(--ink-2)]"
                      data-testid="team-session-summary"
                    >
                      {session.summary}
                    </p>
                  ) : null}

                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    {session.summary ? (
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => setExpandedId(expanded ? null : session.id)}
                        data-testid="team-session-toggle-summary"
                      >
                        {expanded ? t("agents.delegate.hide") : t("agents.delegate.show")}
                      </Button>
                    ) : null}
                    <Link
                      href={sessionHref(session)}
                      data-ui="button"
                      data-variant="ghost"
                      data-size="sm"
                      data-testid="team-session-direct-link"
                    >
                      {t("agents.teamSessions.openDirect")}
                    </Link>
                  </div>
                </Card>
              );
            })}
          </List>
        )}
      </div>
    </aside>
  );
}
