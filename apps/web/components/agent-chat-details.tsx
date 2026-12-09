"use client";

import { createPortal } from "react-dom";
import { formatContextLength } from "@agentforge/core/preferred";
import { CONTEXT_NEAR_FULL, ChatContextChip, type ContextPart } from "@/components/chat-context-chip";
import { type ChatHeaderLayout, ChatHeaderLayoutContext } from "@/components/chat-header-layout";
import { ChatUsageChip } from "@/components/chat-usage-chip";
import { Badge, type BadgeTone, Meter, Popover } from "@/components/ui";
import { t, translate } from "@/lib/i18n";
import { Link } from "@/lib/nav";
import type { DelegatedSessionInfo, DelegatedSessionStatus } from "@/lib/team-sessions";
import { unifiedAgentHref } from "@/lib/unified-agents";

const PANEL_LAYOUT: ChatHeaderLayout = Object.freeze({ presentation: "menu", menuOpen: true, epoch: 0 });

export function contextNearlyFull(usedTokens: number, contextLength?: number): boolean {
  return Boolean(contextLength && contextLength > 0 && usedTokens / contextLength >= CONTEXT_NEAR_FULL);
}

/** Context usage as a whole percentage (0–100). Never displays a dollar figure. */
export function contextUsagePercent(usedTokens: number, contextLength?: number): number {
  if (!contextLength || contextLength <= 0) {
    return 0;
  }
  const ratio = Math.max(0, Math.min(1, usedTokens / contextLength));
  return Math.round(ratio * 100);
}

function teamStatusTone(status: DelegatedSessionStatus): BadgeTone {
  switch (status) {
    case "running":
      return "accent";
    case "completed":
      return "ok";
    default:
      return "danger";
  }
}

type Props = {
  target: HTMLElement | null | undefined;
  usedTokens: number;
  contextLength?: number;
  parts: ContextPart[];
};

export function AgentChatDetails({ target, usedTokens, contextLength, parts }: Props) {
  if (!target) {
    return null;
  }
  return createPortal(
    <section
      className="agent-harness-part agent-chat-details"
      data-testid="agent-harness-this-chat"
      aria-labelledby="agent-harness-this-chat-title"
    >
      <h3 className="agent-harness-part-title" id="agent-harness-this-chat-title">
        {t("harness.panel.contextUsage")}
      </h3>
      <ChatHeaderLayoutContext.Provider value={PANEL_LAYOUT}>
        <div className="agent-chat-details-chips">
          <ChatContextChip usedTokens={usedTokens} contextLength={contextLength} parts={parts} />
          <ChatUsageChip />
        </div>
      </ChatHeaderLayoutContext.Provider>
    </section>,
    target,
  );
}

export type ChatDetailsContentProps = {
  usedTokens: number;
  contextLength?: number;
  parts: readonly ContextPart[];
  teamSessions?: readonly DelegatedSessionInfo[];
  onNavigate?: () => void;
};

/**
 * The v3 Chat Details body: context window meter as a percentage (never dollars), retrieved sources,
 * and active/completed agent team sessions. Exported on its own so SSR tests can inspect it directly.
 */
export function ChatDetailsContent({
  usedTokens,
  contextLength,
  parts,
  teamSessions = [],
  onNavigate,
}: ChatDetailsContentProps) {
  const used = Math.max(0, usedTokens);
  const windowSize = contextLength && contextLength > 0 ? contextLength : undefined;
  const percent = contextUsagePercent(used, windowSize);
  const nearFull = contextNearlyFull(used, windowSize);
  const rows: readonly ContextPart[] =
    parts.length > 0
      ? parts
      : [{ label: t("chat.context.conversation"), detail: t("chat.context.conversationDetail"), tokens: used }];
  // The stored parts may be labelled in either locale (host payload vs. this renderer), so the
  // source rows are matched against both catalogs' labels.
  const sourceKeys = ["chat.context.knowledge", "chat.context.sources", "chat.context.memories"] as const;
  const sourceLabels = new Set(sourceKeys.flatMap((key) => [t(key), translate("en", key), translate("id", key)]));
  const sources = parts.filter((part) => part.tokens > 0 && sourceLabels.has(part.label));

  const meterParts = rows.slice(0, 3).map((row) => ({
    value: Math.max(0, row.tokens),
    label: row.label,
    detail: row.detail,
  }));
  const meterMax = windowSize ?? Math.max(1, used);

  return (
    <div className="chat-details-sections" data-testid="chat-details-panel">
      <section className="chat-details-section" data-testid="chat-details-context">
        <div className="chat-details-heading">
          <span>{t("chat.context.window")}</span>
          <span className="chat-details-pct" data-warn={nearFull ? "true" : undefined} data-testid="chat-details-percent">
            {windowSize != null
              ? t("chat.details.contextPercent", { percent })
              : t("chat.context.used", { n: formatContextLength(used) })}
          </span>
        </div>
        <Meter
          parts={meterParts}
          max={meterMax}
          aria-label={t("chat.context.window")}
          legend
          format={(tokens) => formatContextLength(tokens)}
        />
        <ChatHeaderLayoutContext.Provider value={PANEL_LAYOUT}>
          <div className="pt-1">
            <ChatUsageChip />
          </div>
        </ChatHeaderLayoutContext.Provider>
      </section>

      <section className="chat-details-section" data-testid="chat-details-sources">
        <div className="chat-details-heading">
          <span>{t("chat.context.sources")}</span>
        </div>
        {sources.length > 0 ? (
          <div className="chat-details-meta-rows">
            {sources.map((src) => (
              <div key={src.label} className="chat-details-meta-row">
                <span>
                  {src.label}
                  {src.detail ? ` · ${src.detail}` : ""}
                </span>
                <span className="chat-details-meta-value">{formatContextLength(src.tokens)}</span>
              </div>
            ))}
          </div>
        ) : (
          <p className="chat-details-empty">{t("chat.details.noSources")}</p>
        )}
      </section>

      <section className="chat-details-section" data-testid="chat-details-team">
        <div className="chat-details-heading">
          <span>{t("chat.details.teamSessions")}</span>
        </div>
        {teamSessions.length > 0 ? (
          <ul className="chat-details-list">
            {teamSessions.map((session) => (
              <li key={session.id}>
                <Link
                  href={unifiedAgentHref(session.agentKey, session.childThreadId)}
                  className="chat-details-team-link"
                  onClick={onNavigate}
                  data-testid="chat-details-team-item"
                >
                  <span className="chat-details-team-name">{session.agentName}</span>
                  <Badge
                    size="sm"
                    tone={teamStatusTone(session.status)}
                    dot
                    live={session.status === "running"}
                  >
                    {t(`agents.teamSessions.status.${session.status}`)}
                  </Badge>
                </Link>
              </li>
            ))}
          </ul>
        ) : (
          <p className="chat-details-empty">{t("chat.details.noTeamSessions")}</p>
        )}
      </section>
    </div>
  );
}

/**
 * Compact topbar button that opens the v3 Chat Details popover (context window as %, sources,
 * and agent team sessions).
 */
export function ChatDetailsPopover({
  usedTokens,
  contextLength,
  parts,
  teamSessions,
}: Omit<ChatDetailsContentProps, "onNavigate">) {
  const label = t("chat.header.menu");
  return (
    <Popover
      placement="below"
      size="md"
      role="dialog"
      title={label}
      closeLabel={t("chat.details.close")}
      trigger={(props) => (
        <button
          {...props}
          type="button"
          className="agent-chat-btn"
          aria-label={label}
          title={label}
          data-testid="chat-details-trigger"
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
            focusable="false"
          >
            <circle cx="12" cy="12" r="9" />
            <path d="M12 10v6" />
            <path d="M12 7h.01" />
          </svg>
        </button>
      )}
    >
      {(api) => (
        <ChatDetailsContent
          usedTokens={usedTokens}
          contextLength={contextLength}
          parts={parts}
          teamSessions={teamSessions}
          onNavigate={() => api.close(false)}
        />
      )}
    </Popover>
  );
}
