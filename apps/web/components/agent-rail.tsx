"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode, type SyntheticEvent } from "react";
import type { UnifiedAgentView } from "@agentforge/core";
import type { AppLocale } from "@agentforge/core/locale";
import { findTier } from "@agentforge/core/plans";
import { PRODUCT_MODES, type ProductMode } from "@agentforge/core/product-modes";
import { requestSignOut, signOutAndLeave } from "@/components/account-session-row";
import {
  ActivityGlyph,
  ArrowRightGlyph,
  BotGlyph,
  ChevronDownGlyph,
  ClockGlyph,
  DatabaseGlyph,
  PlugGlyph,
  PlusGlyph,
  QuotaAvatar,
  quotaToneFor,
  RAIL_PANEL_ID,
  RailLink,
  RailMenuButton,
  RailToggle,
  SearchGlyph,
  SignOutGlyph,
  TeamGlyph,
  type Tip,
  type TipHandler,
  UpDownGlyph,
} from "@/components/agent-rail-parts";
import { isAgentsHubPath } from "@/components/agents-shell";
import { productMonogram } from "@/components/app-shell";
import { BrandMark } from "@/components/brand-mark";
import { LanguageToggle } from "@/components/language-toggle";
import { isModeIconName, ModeIcon, type ModeIconName } from "@/components/mode-icons";
import { ThemeToggle } from "@/components/theme-toggle";
import { Badge, IconTile, Kbd, MenuGroupLabel, MenuItem, MenuSeparator, Popover, Progress, SearchInput } from "@/components/ui";
import {
  applyRailAttribute,
  RAIL_PHONE_QUERY,
  RAIL_WIDE_QUERY,
  useMatchMedia,
  useRailAgentsOpen,
  useRailCollapse,
  useRailDrawer,
} from "@/lib/agent-rail-state";
import { useHostCapabilities } from "@/lib/host-capabilities";
import { getLocale, t } from "@/lib/i18n";
import { Link, usePathname, useSearchParams } from "@/lib/nav";
import { type AccountPlan, fetchAccountPlan, formatPeriodEnd } from "@/lib/plans-api";
import { assistantNameOf, useProductBrand, usesBundledMark, usesNultronWordmark } from "@/lib/product-brand";
import { useSession } from "@/lib/session";
import type { ShellModesSource } from "@/lib/shell-modes";
import { resolveUnifiedAgent, unifiedAgentHref, unifiedAgentNavHandle, useUnifiedAgents } from "@/lib/unified-agents";
import { type ChatThread, useChatThreads } from "@/lib/use-chat-threads";
import { useWorkspaceScope } from "@/lib/workspace-scope";
import "./agent-rail.css";

const DEFAULT_CHAT_SLUG = "quick-chat";
const SKELETON_KEYS = ["a", "b", "c"] as const;
const RAIL_VISIBLE_SESSIONS = 5;
const RAIL_TIP_DELAY_MS = 60;
const LOCALE_TAGS: Record<AppLocale, string> = { en: "en-US", id: "id-ID" };

type Props = {
  /** The desk's modes. The agents come from the host's own list, so this is only kept for the shell's signature. */
  visibleModes: ProductMode[];
  modesSource?: ShellModesSource;
  /** Optional workspace name passed from AppShell (falls back to WorkspaceScope). */
  workspaceName?: string;
};

export type RailAccountSummary = {
  readonly name: string;
  readonly sub?: string;
  readonly planLabel?: string | null;
  readonly quotaPercent?: number | null;
  readonly periodEnd?: string | null;
  readonly signedIn?: boolean;
  readonly signingOut?: boolean;
  readonly onSignOut?: () => void;
};

export type AgentRailViewProps = {
  agents: readonly UnifiedAgentView[];
  /** False until the host has answered once. With nothing cached too, the list draws as a skeleton. */
  loaded: boolean;
  /** The slug of the agent the current path belongs to, or null on an account page. */
  activeSlug: string | null;
  /** Recent primary Chat sessions shown in the expanded rail with subagent tracking badges. */
  sessions?: readonly ChatThread[];
  /** Currently open thread id from `?thread=`. */
  activeThreadId?: string | null;
  pathname: string;
  productName: string;
  /** The default agent's name: the brand's character (`assistantNameOf`). Left out, the product's name. */
  assistantName?: string;
  logoSrc: string;
  /** `usesBundledMark(brand)`: draw the mark that ships with the renderer instead of `logoSrc`. */
  bundledMark: boolean;
  /** `usesNultronWordmark(brand)`: paint the Nultron brand wordmark on the public product name only. */
  nultronWordmark?: boolean;
  /** Account/workspace identity, plan badge and percentage quota for the footer block and popover. */
  account?: RailAccountSummary;
  /** Optional extra controls rendered in the account popover preferences slot. */
  footer?: ReactNode;
  collapsed?: boolean;
  menu?: boolean;
  /** Controlled expanded state for the folded specialist agents disclosure (uncontrolled if omitted). */
  agentsOpen?: boolean;
  onToggleAgents?: () => void;
  /** Optional initial popover state for deep-links or deterministic tests. */
  initialPopover?: "account" | "sessions" | "agents";
  onToggle?: () => void;
  /** A phone only: the expanded rail is a bottom sheet over the page, and this is what closes it. */
  onDismiss?: () => void;
};

/** The generalist is the one agent every desk has, so a host answer that lacks it still gets a tile. */
const FALLBACK_GENERALIST: UnifiedAgentView = {
  id: "default-chat",
  slug: DEFAULT_CHAT_SLUG,
  name: "Chat",
  description: "",
  role: "",
  prompt: "",
  tier: "daily",
  model: "",
  toolKeys: [],
  requiredTools: [],
  worker: null,
  conversation: "harness",
  loop: "agent",
  skills: [],
  repairRounds: 0,
  budget: { maxSteps: 0, maxToolCalls: 0 },
  templateId: null,
  templateLabel: null,
  templateHash: null,
  templateUpdated: false,
  mode: "chat",
  provenance: "default",
  isDefault: true,
  edited: false,
  createdByUserId: "",
  canEdit: false,
  canDelete: false,
  createdAt: "",
  updatedAt: "",
};

function GeneralistTile({
  productName,
  logoSrc,
  bundled,
}: {
  productName: string;
  logoSrc: string;
  bundled: boolean;
}) {
  if (bundled) {
    return <BrandMark size={32} className="agent-rail-mark" />;
  }
  if (logoSrc) {
    return <img src={logoSrc} alt="" className="agent-rail-logo" />;
  }
  return <span className="agent-rail-monogram">{productMonogram(productName)}</span>;
}

function railAgentLabel(agent: UnifiedAgentView): string {
  return agent.isDefault ? t("rail.chat") : agent.name;
}

function agentRailMode(agent: UnifiedAgentView): ModeIconName {
  const candidate = agent.isDefault ? "chat" : (agent.mode ?? agent.templateId ?? "chat");
  return isModeIconName(candidate) ? candidate : "chat";
}

function isSameLocalDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

export function groupSessionsByRecency(
  sessions: readonly ChatThread[],
  now: Date = new Date(),
): { today: ChatThread[]; earlier: ChatThread[] } {
  const today: ChatThread[] = [];
  const earlier: ChatThread[] = [];
  for (const session of sessions) {
    const parsed = new Date(session.createdAt);
    if (!Number.isNaN(parsed.getTime()) && isSameLocalDay(parsed, now)) {
      today.push(session);
    } else {
      earlier.push(session);
    }
  }
  return { today, earlier };
}

export function formatSessionTime(iso: string, locale: AppLocale, now: Date = new Date()): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    return "";
  }
  const tag = LOCALE_TAGS[locale] ?? LOCALE_TAGS.en;
  if (isSameLocalDay(parsed, now)) {
    return new Intl.DateTimeFormat(tag, { hour: "2-digit", minute: "2-digit", hour12: false }).format(parsed);
  }
  return new Intl.DateTimeFormat(tag, { month: "short", day: "numeric" }).format(parsed);
}

function isMacPlatform(): boolean {
  try {
    return typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform ?? "");
  } catch {
    return false;
  }
}

/** Which agent the current route belongs to, for the rail's highlight. Null on an account page. */
export function activeUnifiedAgentSlug(
  pathname: string,
  params: URLSearchParams,
  agents: readonly UnifiedAgentView[],
): string | null {
  if (pathname === "/chat") {
    const handle = params.get("agent");
    if (!handle) {
      return agents.find((agent) => agent.isDefault)?.slug ?? DEFAULT_CHAT_SLUG;
    }
    return resolveUnifiedAgent(agents, handle)?.slug ?? null;
  }
  const studio = PRODUCT_MODES.find(
    (mode) => mode.id !== "chat" && (pathname === mode.href || pathname.startsWith(`${mode.href}/`)),
  );
  return studio ? (agents.find((agent) => agent.mode === studio.id)?.slug ?? null) : null;
}

type BarPageMatch = { labelKey: string; icon: ReactNode };

function activePageForBar(pathname: string): BarPageMatch | null {
  if (pathname === "/dashboard" || pathname.startsWith("/dashboard/")) {
    return { labelKey: "rail.dashboard", icon: <ModeIcon name="dashboard" size={18} strokeWidth={1.75} /> };
  }
  if (isAgentsHubPath(pathname)) {
    return { labelKey: "rail.agents", icon: <BotGlyph size={18} /> };
  }
  if (pathname.startsWith("/knowledge")) {
    return { labelKey: "rail.knowledge", icon: <ModeIcon name="knowledge" size={18} strokeWidth={1.75} /> };
  }
  if (pathname.startsWith("/customers")) {
    return { labelKey: "rail.customers", icon: <ModeIcon name="customers" size={18} strokeWidth={1.75} /> };
  }
  if (pathname.startsWith("/channels")) {
    return { labelKey: "rail.channels", icon: <ModeIcon name="channels" size={18} strokeWidth={1.75} /> };
  }
  if (pathname.startsWith("/mcp")) {
    return { labelKey: "rail.connectors", icon: <PlugGlyph size={18} /> };
  }
  if (pathname.startsWith("/data-sources")) {
    return { labelKey: "rail.dataSources", icon: <DatabaseGlyph size={18} /> };
  }
  if (pathname.startsWith("/usage")) {
    return { labelKey: "rail.usage", icon: <ModeIcon name="usage" size={18} strokeWidth={1.75} /> };
  }
  if (pathname.startsWith("/activity")) {
    return { labelKey: "rail.activity", icon: <ActivityGlyph size={18} /> };
  }
  if (pathname.startsWith("/settings") || pathname.startsWith("/users")) {
    return { labelKey: "rail.settings", icon: <ModeIcon name="settings" size={18} strokeWidth={1.75} /> };
  }
  return null;
}

function isAccountSurface(pathname: string): boolean {
  return (
    pathname.startsWith("/usage") ||
    pathname.startsWith("/activity") ||
    pathname.startsWith("/settings") ||
    pathname.startsWith("/users")
  );
}

export function AgentRailView({
  agents,
  loaded,
  activeSlug,
  sessions = [],
  activeThreadId = null,
  pathname,
  productName,
  assistantName,
  logoSrc,
  bundledMark,
  nultronWordmark = false,
  account,
  footer,
  collapsed = false,
  menu = false,
  agentsOpen: controlledAgentsOpen,
  onToggleAgents,
  initialPopover,
  onToggle,
  onDismiss,
}: AgentRailViewProps) {
  const [tip, setTip] = useState<Tip | null>(null);
  const tipTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [ownAgentsOpen, setOwnAgentsOpen] = useState(() => isAgentsHubPath(pathname));
  const agentsOpen = controlledAgentsOpen ?? ownAgentsOpen;
  const toggleAgents = onToggleAgents ?? (() => setOwnAgentsOpen((was) => !was));

  const [sessionsOpen, setSessionsOpen] = useState(initialPopover === "sessions");
  const [sessionQuery, setSessionQuery] = useState("");
  const [agentsPopoverOpen, setAgentsPopoverOpen] = useState(initialPopover === "agents");
  const [accountOpen, setAccountOpen] = useState(initialPopover === "account");

  const clearTipTimer = () => {
    if (tipTimerRef.current !== null) {
      clearTimeout(tipTimerRef.current);
      tipTimerRef.current = null;
    }
  };

  useEffect(() => clearTipTimer, []);

  // Global Cmd+K / Ctrl+K opens the session search popover.
  useEffect(() => {
    if (typeof document === "undefined") {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k" && !event.defaultPrevented) {
        event.preventDefault();
        setSessionsOpen((open) => !open);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  // Reset search query when the sessions popover closes.
  useEffect(() => {
    if (!sessionsOpen && sessionQuery) {
      setSessionQuery("");
    }
  }, [sessionsOpen, sessionQuery]);

  const onTip: TipHandler = (label, options) => (event: SyntheticEvent<HTMLElement>) => {
    if (menu) {
      return;
    }
    if (!collapsed && !options?.always) {
      return;
    }
    const target = event.currentTarget;
    const rect = target.getBoundingClientRect();
    const rail = target.closest("aside")?.getBoundingClientRect();
    const next: Tip = {
      label,
      kbd: options?.kbd,
      top: rect.top + rect.height / 2,
      left: (rail?.right ?? rect.right) + 10,
    };
    clearTipTimer();
    if (event.type === "focus") {
      setTip(next);
      return;
    }
    tipTimerRef.current = setTimeout(() => {
      tipTimerRef.current = null;
      setTip(next);
    }, RAIL_TIP_DELAY_MS);
  };

  const onTipEnd = () => {
    clearTipTimer();
    setTip(null);
  };

  // Nothing cached and no answer yet: the generalist alone, so Chat is reachable from the first frame,
  // and quiet placeholders where the rest will land.
  const waiting = !loaded && agents.length === 0;
  const ordered = [...agents].sort(
    (a, b) => Number(b.isDefault) - Number(a.isDefault) || a.createdAt.localeCompare(b.createdAt),
  );
  const list = ordered.some((agent) => agent.isDefault) ? ordered : [FALLBACK_GENERALIST, ...ordered];
  const defaultAgent = list.find((agent) => agent.isDefault) ?? FALLBACK_GENERALIST;
  const specialists = list.filter((agent) => !agent.isDefault);
  const here = list.find((agent) => agent.slug === activeSlug);
  const barPage = here ? null : activePageForBar(pathname);
  const brandTitle = assistantName ?? productName;
  const locale = getLocale();
  const shortcutLabel = isMacPlatform() ? "⌘ K" : "Ctrl K";

  const recentGrouped = useMemo(
    () => groupSessionsByRecency(sessions.slice(0, RAIL_VISIBLE_SESSIONS)),
    [sessions],
  );
  const allGrouped = useMemo(() => groupSessionsByRecency(sessions), [sessions]);
  const trimmedQuery = sessionQuery.trim().toLowerCase();
  const filteredSessions = useMemo(
    () => (trimmedQuery ? sessions.filter((item) => item.title.toLowerCase().includes(trimmedQuery)) : sessions),
    [sessions, trimmedQuery],
  );

  const accountName = account?.name?.trim() || productName;
  const accountInitials = productMonogram(accountName);
  const quotaPercent = account?.quotaPercent ?? null;
  const planLabel = account?.planLabel ?? null;
  const accountAria =
    quotaPercent !== null
      ? t("rail.account.triggerQuotaAria", { name: accountName, percent: quotaPercent })
      : t("rail.account.triggerAria", { name: accountName });
  const accountTip = quotaPercent !== null ? `${accountName} · ${quotaPercent}%` : accountName;
  const onAccountPage = isAccountSurface(pathname);
  const onSettings = pathname === "/settings" || pathname.startsWith("/settings/");
  const onDashboard = pathname === "/dashboard" || pathname.startsWith("/dashboard/");
  const onAgentsHub = isAgentsHubPath(pathname);
  const onKnowledge = pathname.startsWith("/knowledge");
  const onCustomers = pathname === "/customers" || pathname.startsWith("/customers/");
  const onChannels = pathname === "/channels" || pathname.startsWith("/channels/");
  const onMcp = pathname === "/mcp" || pathname.startsWith("/mcp/");
  const onDataSources = pathname === "/data-sources" || pathname.startsWith("/data-sources/");

  const renderSessionRow = (session: ChatThread, inPopover: boolean) => {
    const isCurrent = pathname === "/chat" && activeSlug === defaultAgent.slug && activeThreadId === session.id;
    const subCount = session.subagentCount ?? 0;
    const activeSubs = session.activeSubagents ?? 0;
    const when = formatSessionTime(session.createdAt, locale);
    const href = unifiedAgentHref(DEFAULT_CHAT_SLUG, session.id);

    if (inPopover) {
      return (
        <Link
          key={session.id}
          href={href}
          aria-current={isCurrent ? "page" : undefined}
          data-ui="menu-item"
          data-testid="rail-popover-session-item"
          onClick={() => setSessionsOpen(false)}
        >
          <span data-ui="menu-item-text">
            <span data-ui="menu-item-title">{session.title}</span>
          </span>
          {subCount > 0 ? (
            <Badge size="sm" tone={activeSubs > 0 ? "accent" : "neutral"} live={activeSubs > 0}>
              {activeSubs > 0 ? t("agents.teamSessions.badgeRunning", { n: activeSubs }) : subCount}
            </Badge>
          ) : when ? (
            <span data-ui="menu-item-meta" className="agent-rail-mono">
              {when}
            </span>
          ) : null}
        </Link>
      );
    }

    return (
      <Link
        key={session.id}
        href={href}
        aria-current={isCurrent ? "page" : undefined}
        data-testid="rail-session-item"
        title={session.title}
        className="agent-rail-link agent-rail-session"
      >
        {activeSubs > 0 ? <span className="agent-rail-session-live" aria-hidden="true" /> : null}
        <span className="agent-rail-label">{session.title}</span>
        {subCount > 0 ? (
          <Badge
            size="sm"
            tone={activeSubs > 0 ? "accent" : "neutral"}
            live={activeSubs > 0}
            className="agent-rail-subagent-badge"
            data-testid="rail-session-subagents"
            aria-label={
              activeSubs > 0
                ? t("agents.teamSessions.badgeRunning", { n: activeSubs })
                : t("agents.teamSessions.badgeCount", { n: subCount })
            }
          >
            {activeSubs > 0 ? t("agents.teamSessions.badgeRunning", { n: activeSubs }) : subCount}
          </Badge>
        ) : when ? (
          <span className="agent-rail-meta agent-rail-mono">{when}</span>
        ) : null}
      </Link>
    );
  };

  return (
    <aside
      className="agent-rail"
      aria-label={t("agents.rail.aria")}
      data-testid="agent-rail"
      data-ui="rail"
      data-rail={collapsed ? "min" : "full"}
      data-menu={menu ? "true" : undefined}
    >
      {menu ? (
        <div className="agent-rail-bar" data-testid="rail-bar">
          {onToggle ? <RailMenuButton open={!collapsed} onToggle={onToggle} /> : null}
          {here && !here.isDefault ? (
            <span className="agent-rail-tile">
              <ModeIcon name={agentRailMode(here)} size={18} strokeWidth={1.75} />
            </span>
          ) : barPage ? (
            <span className="agent-rail-tile">{barPage.icon}</span>
          ) : (
            <GeneralistTile productName={productName} logoSrc={logoSrc} bundled={bundledMark} />
          )}
          <span className="agent-rail-bar-name" data-testid="rail-bar-name">
            {here ? railAgentLabel(here) : barPage ? t(barPage.labelKey) : productName}
          </span>
        </div>
      ) : null}

      <div className="agent-rail-inner" id={RAIL_PANEL_ID} data-sheet={menu ? "true" : undefined}>
        {menu ? <span className="agent-rail-grab" aria-hidden="true" /> : null}

        <div className="agent-rail-head">
          <Link
            href="/chat"
            className="agent-rail-brand"
            data-testid="rail-brand"
            aria-label={brandTitle}
            onMouseEnter={onTip(brandTitle)}
            onFocus={onTip(brandTitle)}
            onMouseLeave={onTipEnd}
            onBlur={onTipEnd}
          >
            <GeneralistTile productName={productName} logoSrc={logoSrc} bundled={bundledMark} />
            {collapsed ? null : (
              <span
                className={`agent-rail-brand-name ${nultronWordmark ? "wordmark-nultron" : ""}`}
                data-testid="rail-brand-name"
                data-wordmark={nultronWordmark ? "nultron" : undefined}
              >
                {brandTitle}
              </span>
            )}
          </Link>
          {onToggle && !(menu && collapsed) ? (
            <RailToggle collapsed={collapsed} onToggle={onToggle} onTip={onTip} onTipEnd={onTipEnd} />
          ) : null}
        </div>

        <div className="agent-rail-actions">
          <Link
            href="/chat"
            className="agent-rail-new"
            data-ui="button"
            data-variant="secondary"
            data-testid="rail-new-chat"
            aria-label={t("rail.newChat")}
            title={collapsed ? t("rail.newChat") : undefined}
            onMouseEnter={onTip(t("rail.newChat"))}
            onFocus={onTip(t("rail.newChat"))}
            onMouseLeave={onTipEnd}
            onBlur={onTipEnd}
          >
            <PlusGlyph size={18} className="agent-rail-new-icon" />
            {collapsed ? null : <span className="agent-rail-new-label">{t("rail.newChat")}</span>}
          </Link>

          <Popover
            open={sessionsOpen}
            onOpenChange={setSessionsOpen}
            placement="rail"
            role="dialog"
            title={
              <span className="agent-rail-pop-title-row">
                <span>{t("rail.sessionsTitle")}</span>
                <Kbd>{shortcutLabel}</Kbd>
              </span>
            }
            closeLabel={t("rail.account.close")}
            trigger={(triggerProps) => (
              <button
                {...triggerProps}
                type="button"
                className="agent-rail-search-btn"
                data-ui="button"
                data-variant="ghost"
                data-icon-only=""
                aria-label={t("rail.searchSessions")}
                title={t("rail.searchSessions")}
                data-testid="rail-search-sessions"
                onMouseEnter={onTip(t("rail.searchSessions"), { kbd: shortcutLabel, always: true })}
                onFocus={onTip(t("rail.searchSessions"), { kbd: shortcutLabel, always: true })}
                onMouseLeave={onTipEnd}
                onBlur={onTipEnd}
              >
                <SearchGlyph size={18} />
              </button>
            )}
          >
            <div className="agent-rail-sessions-pop" data-testid="rail-sessions-popover">
              <SearchInput
                value={sessionQuery}
                onChange={(event) => setSessionQuery(event.target.value)}
                placeholder={t("rail.searchSessions")}
                aria-label={t("rail.searchSessions")}
                autoFocus
                data-testid="rail-sessions-search-input"
              />
              <div className="agent-rail-sessions-pop-list">
                {sessions.length === 0 ? (
                  <p className="agent-rail-pop-empty">{t("rail.sessionsEmpty")}</p>
                ) : trimmedQuery ? (
                  filteredSessions.length > 0 ? (
                    filteredSessions.map((session) => renderSessionRow(session, true))
                  ) : (
                    <p className="agent-rail-pop-empty">{t("rail.sessionsNoMatch")}</p>
                  )
                ) : (
                  <>
                    {allGrouped.today.length > 0 ? (
                      <>
                        <MenuGroupLabel>{t("rail.sessionsToday")}</MenuGroupLabel>
                        {allGrouped.today.map((session) => renderSessionRow(session, true))}
                      </>
                    ) : null}
                    {allGrouped.earlier.length > 0 ? (
                      <>
                        <MenuGroupLabel>{t("rail.sessionsEarlier")}</MenuGroupLabel>
                        {allGrouped.earlier.map((session) => renderSessionRow(session, true))}
                      </>
                    ) : null}
                  </>
                )}
              </div>
            </div>
          </Popover>
        </div>

        <nav
          className="agent-rail-scroll"
          aria-label={t("agents.rail.agentsAria")}
          aria-busy={waiting || undefined}
          data-tour="rail-modes"
          onScroll={onTipEnd}
        >
          {/* Work */}
          <div className="agent-rail-group" role="group" aria-label={t("rail.groupWork")}>
            {collapsed ? null : (
              <div className="agent-rail-group-head">
                <span>{t("rail.groupWork")}</span>
              </div>
            )}

            <RailLink
              href={unifiedAgentHref(unifiedAgentNavHandle(list, defaultAgent))}
              label={t("rail.chat")}
              testId="mode-chat"
              mode="chat"
              active={activeSlug === defaultAgent.slug}
              collapsed={collapsed}
              className="agent-rail-generalist"
              conversation={defaultAgent.conversation}
              onTip={onTip}
              onTipEnd={onTipEnd}
            >
              <span className="agent-rail-tile">
                <ModeIcon name="chat" size={18} strokeWidth={1.75} />
              </span>
            </RailLink>

            <RailLink
              href="/dashboard"
              label={t("rail.dashboard")}
              testId="dashboard-link"
              mode="dashboard"
              active={onDashboard}
              collapsed={collapsed}
              onTip={onTip}
              onTipEnd={onTipEnd}
            >
              <span className="agent-rail-tile">
                <ModeIcon name="dashboard" size={18} strokeWidth={1.75} />
              </span>
            </RailLink>

            {collapsed && !menu ? (
              <Popover
                open={agentsPopoverOpen}
                onOpenChange={setAgentsPopoverOpen}
                placement="rail"
                size="md"
                role="dialog"
                title={
                  <span className="agent-rail-pop-title-row">
                    <span>{t("rail.virtualAgents")}</span>
                    <Link
                      href="/agents"
                      className="agent-rail-pop-action"
                      data-ui="button"
                      data-variant="ghost"
                      data-size="sm"
                      onClick={() => setAgentsPopoverOpen(false)}
                    >
                      <span>{t("rail.openAgents")}</span>
                      <ArrowRightGlyph size={14} />
                    </Link>
                  </span>
                }
                trigger={(triggerProps) => (
                  <a
                    ref={triggerProps.ref}
                    href="/agents"
                    className="agent-rail-link"
                    aria-current={onAgentsHub ? "page" : undefined}
                    aria-label={t("rail.agents")}
                    aria-haspopup={triggerProps["aria-haspopup"]}
                    aria-expanded={triggerProps["aria-expanded"]}
                    aria-controls={triggerProps["aria-controls"]}
                    title={t("rail.agents")}
                    data-testid="workspaces-link"
                    data-mode="workspaces"
                    data-active={onAgentsHub ? "true" : undefined}
                    onClick={(event) => {
                      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
                        return;
                      }
                      event.preventDefault();
                      triggerProps.onClick(event);
                    }}
                    onMouseEnter={onTip(t("rail.agents"))}
                    onFocus={onTip(t("rail.agents"))}
                    onMouseLeave={onTipEnd}
                    onBlur={onTipEnd}
                  >
                    <span className="agent-rail-tile">
                      <BotGlyph size={18} />
                    </span>
                  </a>
                )}
              >
                <div className="agent-rail-agents-pop" data-testid="rail-agents-popover">
                  {specialists.length === 0 ? (
                    <p className="agent-rail-pop-empty">{t("rail.noSpecialistAgents")}</p>
                  ) : (
                    specialists.map((agent) => (
                      <Link
                        key={agent.id}
                        href={unifiedAgentHref(unifiedAgentNavHandle(list, agent))}
                        aria-current={activeSlug === agent.slug ? "page" : undefined}
                        data-ui="menu-item"
                        data-testid={`agent-${agent.slug}`}
                        onClick={() => setAgentsPopoverOpen(false)}
                      >
                        <IconTile size="sm">
                          <ModeIcon name={agentRailMode(agent)} size={16} strokeWidth={1.75} />
                        </IconTile>
                        <span data-ui="menu-item-text">
                          <span data-ui="menu-item-title">{agent.name}</span>
                          {agent.role || agent.description ? (
                            <span data-ui="menu-item-desc">{agent.role || agent.description}</span>
                          ) : null}
                        </span>
                      </Link>
                    ))
                  )}
                </div>
              </Popover>
            ) : (
              <>
                <div className="agent-rail-agents-wrap" data-open={agentsOpen ? "" : undefined}>
                  <RailLink
                    href="/agents"
                    label={t("rail.agents")}
                    testId="workspaces-link"
                    mode="workspaces"
                    active={onAgentsHub}
                    collapsed={collapsed}
                    className={specialists.length > 0 ? "agent-rail-agents-row" : undefined}
                    trailing={
                      specialists.length > 0 ? (
                        <>
                          <span className="agent-rail-peek" aria-hidden="true">
                            {specialists.slice(0, 4).map((agent) => (
                              <span key={agent.id} className="agent-rail-peek-tile">
                                <ModeIcon name={agentRailMode(agent)} size={12} strokeWidth={1.85} />
                              </span>
                            ))}
                          </span>
                          <span className="agent-rail-meta" data-testid="rail-agents-count">
                            {specialists.length}
                          </span>
                        </>
                      ) : null
                    }
                    onTip={onTip}
                    onTipEnd={onTipEnd}
                  >
                    <span className="agent-rail-tile">
                      <BotGlyph size={18} />
                    </span>
                  </RailLink>
                  {specialists.length > 0 ? (
                    <button
                      type="button"
                      className="agent-rail-disclose"
                      aria-expanded={agentsOpen}
                      aria-controls="rail-agents-list"
                      aria-label={
                        agentsOpen
                          ? t("rail.agentsHide", { count: specialists.length })
                          : t("rail.agentsShow", { count: specialists.length })
                      }
                      data-testid="rail-agents-toggle"
                      onClick={toggleAgents}
                    >
                      <ChevronDownGlyph size={16} />
                    </button>
                  ) : null}
                </div>

                {specialists.length > 0 ? (
                  <div
                    className="agent-rail-agents-list"
                    id="rail-agents-list"
                    data-open={agentsOpen ? "" : undefined}
                    aria-hidden={!agentsOpen || undefined}
                  >
                    <div>
                      {specialists.map((agent) => (
                        <RailLink
                          key={agent.id}
                          href={unifiedAgentHref(unifiedAgentNavHandle(list, agent))}
                          label={agent.name}
                          testId={`agent-${agent.slug}`}
                          mode={agentRailMode(agent)}
                          active={activeSlug === agent.slug}
                          collapsed={false}
                          className="agent-rail-agent-item"
                          conversation={agent.conversation}
                          tabIndex={agentsOpen ? undefined : -1}
                          onTip={onTip}
                          onTipEnd={onTipEnd}
                        >
                          <span className="agent-rail-agent-tile" aria-hidden="true">
                            <ModeIcon name={agentRailMode(agent)} size={14} strokeWidth={1.75} />
                          </span>
                        </RailLink>
                      ))}
                    </div>
                  </div>
                ) : null}
              </>
            )}

            {waiting
              ? SKELETON_KEYS.map((key) => (
                  <span
                    key={key}
                    className="agent-rail-skeleton"
                    data-testid="agent-rail-skeleton"
                    aria-hidden="true"
                  />
                ))
              : null}

            <RailLink
              href="/knowledge"
              label={t("rail.knowledge")}
              testId="mode-knowledge"
              mode="knowledge"
              active={onKnowledge}
              collapsed={collapsed}
              onTip={onTip}
              onTipEnd={onTipEnd}
            >
              <span className="agent-rail-tile">
                <ModeIcon name="knowledge" size={18} strokeWidth={1.75} />
              </span>
            </RailLink>

            {collapsed && !menu ? (
              <button
                type="button"
                className="agent-rail-link"
                aria-label={t("rail.sessionsTitle")}
                aria-haspopup="dialog"
                aria-expanded={sessionsOpen}
                title={t("rail.sessionsTitle")}
                data-testid="rail-collapsed-sessions"
                onPointerDown={(event) => event.stopPropagation()}
                onClick={() => setSessionsOpen((open) => !open)}
                onMouseEnter={onTip(t("rail.sessionsTitle"), { kbd: shortcutLabel })}
                onFocus={onTip(t("rail.sessionsTitle"), { kbd: shortcutLabel })}
                onMouseLeave={onTipEnd}
                onBlur={onTipEnd}
              >
                <span className="agent-rail-tile">
                  <ClockGlyph size={18} />
                </span>
              </button>
            ) : null}
          </div>

          {/* Recent */}
          {!collapsed && sessions.length > 0 ? (
            <div
              className="agent-rail-group agent-rail-recent"
              role="group"
              aria-label={t("rail.recentSessionsAria")}
              data-testid="rail-chat-sessions"
            >
              <div className="agent-rail-group-head">
                <span>{t("rail.groupRecent")}</span>
                <button
                  type="button"
                  className="agent-rail-all-btn"
                  aria-haspopup="dialog"
                  aria-expanded={sessionsOpen}
                  data-testid="rail-sessions-all"
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={() => setSessionsOpen((open) => !open)}
                >
                  {t("rail.sessionsAll", { count: sessions.length })}
                </button>
              </div>
              {recentGrouped.today.length > 0 ? (
                <>
                  <p className="agent-rail-subhead">{t("rail.sessionsToday")}</p>
                  {recentGrouped.today.map((session) => renderSessionRow(session, false))}
                </>
              ) : null}
              {recentGrouped.earlier.length > 0 ? (
                <>
                  <p className="agent-rail-subhead">{t("rail.sessionsEarlier")}</p>
                  {recentGrouped.earlier.map((session) => renderSessionRow(session, false))}
                </>
              ) : null}
            </div>
          ) : null}

          {/* Organisation */}
          <div className="agent-rail-group" role="group" aria-label={t("rail.groupOrg")}>
            {collapsed ? null : (
              <div className="agent-rail-group-head">
                <span>{t("rail.groupOrg")}</span>
              </div>
            )}

            <RailLink
              href="/agents"
              label={t("rail.teamNav")}
              testId="team-link"
              mode="team"
              active={false}
              collapsed={collapsed}
              onTip={onTip}
              onTipEnd={onTipEnd}
            >
              <span className="agent-rail-tile">
                <TeamGlyph size={18} />
              </span>
            </RailLink>

            <RailLink
              href="/customers"
              label={t("rail.customers")}
              testId="customers-link"
              mode="customers"
              active={onCustomers}
              collapsed={collapsed}
              onTip={onTip}
              onTipEnd={onTipEnd}
            >
              <span className="agent-rail-tile">
                <ModeIcon name="customers" size={18} strokeWidth={1.75} />
              </span>
            </RailLink>

            <RailLink
              href="/channels"
              label={t("rail.channels")}
              testId="channels-link"
              mode="channels"
              active={onChannels}
              collapsed={collapsed}
              onTip={onTip}
              onTipEnd={onTipEnd}
            >
              <span className="agent-rail-tile">
                <ModeIcon name="channels" size={18} strokeWidth={1.75} />
              </span>
            </RailLink>
          </div>

          {/* Connect */}
          <div className="agent-rail-group" role="group" aria-label={t("rail.groupConnect")}>
            {collapsed ? null : (
              <div className="agent-rail-group-head">
                <span>{t("rail.groupConnect")}</span>
              </div>
            )}

            <RailLink
              href="/mcp"
              label={t("rail.connectors")}
              testId="mcp-link"
              mode="mcp"
              active={onMcp}
              collapsed={collapsed}
              onTip={onTip}
              onTipEnd={onTipEnd}
            >
              <span className="agent-rail-tile">
                <PlugGlyph size={18} />
              </span>
            </RailLink>

            <RailLink
              href="/data-sources"
              label={t("rail.dataSources")}
              testId="data-sources-link"
              mode="data-sources"
              active={onDataSources}
              collapsed={collapsed}
              onTip={onTip}
              onTipEnd={onTipEnd}
            >
              <span className="agent-rail-tile">
                <DatabaseGlyph size={18} />
              </span>
            </RailLink>
          </div>
        </nav>

        <div className="agent-rail-foot" data-testid="rail-footer">
          <div className="agent-rail-foot-row" data-testid="rail-account-group">
            <Popover
              open={accountOpen}
              onOpenChange={setAccountOpen}
              placement="rail-end"
              role="dialog"
              aria-label={t("rail.account.menuAria")}
              className="agent-rail-acct-pop"
              trigger={(triggerProps) => (
                <button
                  {...triggerProps}
                  type="button"
                  className="agent-rail-acct"
                  data-testid="rail-account-trigger"
                  data-current={onAccountPage ? "" : undefined}
                  aria-label={accountAria}
                  title={collapsed ? accountTip : undefined}
                  onMouseEnter={onTip(accountTip)}
                  onFocus={onTip(accountTip)}
                  onMouseLeave={onTipEnd}
                  onBlur={onTipEnd}
                >
                  <QuotaAvatar initials={accountInitials} percent={quotaPercent} label={accountAria} />
                  {collapsed ? null : (
                    <>
                      <span className="agent-rail-acct-text">
                        <span className="agent-rail-acct-name">{accountName}</span>
                        <span className="agent-rail-acct-plan">
                          {planLabel ? (
                            <Badge size="sm" tone="accent">
                              {planLabel}
                            </Badge>
                          ) : null}
                          <span>
                            {quotaPercent !== null
                              ? t("rail.account.quotaShort", { percent: quotaPercent })
                              : (account?.sub ?? t("rail.account.manage"))}
                          </span>
                        </span>
                      </span>
                      <UpDownGlyph size={16} className="agent-rail-acct-chev" />
                    </>
                  )}
                </button>
              )}
            >
              {(api) => (
                <div className="agent-rail-acct-menu" data-testid="rail-account-popover">
                  <div className="agent-rail-acct-pop-head">
                    <QuotaAvatar initials={accountInitials} percent={quotaPercent} label={accountAria} />
                    <div className="agent-rail-acct-pop-id">
                      <span className="agent-rail-acct-pop-name">{accountName}</span>
                      <span className="agent-rail-acct-pop-sub">{account?.sub ?? productName}</span>
                    </div>
                  </div>

                  {planLabel || quotaPercent !== null ? (
                    <Link
                      href="/usage"
                      className="agent-rail-quota-card"
                      data-testid="rail-account-quota-card"
                      onClick={() => api.close(false)}
                    >
                      <span className="agent-rail-quota-card-row">
                        <span className="agent-rail-quota-card-plan">{planLabel ?? t("plans.account.label")}</span>
                        {quotaPercent !== null ? (
                          <span className="agent-rail-quota-card-pct">
                            {t("rail.account.quotaMonth", { percent: quotaPercent })}
                          </span>
                        ) : null}
                      </span>
                      {quotaPercent !== null ? (
                        <Progress
                          value={quotaPercent}
                          tone={quotaToneFor(quotaPercent)}
                          aria-label={t("plans.account.quotaUsed", { percent: quotaPercent })}
                          className="agent-rail-quota-bar"
                        />
                      ) : null}
                      {account?.periodEnd ? (
                        <span className="agent-rail-quota-card-reset">
                          {t("plans.account.periodEnd", { date: account.periodEnd })}
                        </span>
                      ) : null}
                    </Link>
                  ) : null}

                  <div className="agent-rail-acct-links">
                    <Link
                      href="/usage"
                      aria-current={pathname.startsWith("/usage") ? "page" : undefined}
                      data-ui="menu-item"
                      data-testid="usage-link"
                      onClick={() => api.close(false)}
                    >
                      <span data-ui="menu-item-icon" aria-hidden="true">
                        <ModeIcon name="usage" size={18} strokeWidth={1.75} />
                      </span>
                      <span data-ui="menu-item-text">
                        <span data-ui="menu-item-title">{t("rail.usage")}</span>
                      </span>
                    </Link>

                    <Link
                      href="/activity"
                      aria-current={pathname.startsWith("/activity") ? "page" : undefined}
                      data-ui="menu-item"
                      data-testid="activity-link"
                      onClick={() => api.close(false)}
                    >
                      <span data-ui="menu-item-icon" aria-hidden="true">
                        <ActivityGlyph size={18} />
                      </span>
                      <span data-ui="menu-item-text">
                        <span data-ui="menu-item-title">{t("rail.activity")}</span>
                      </span>
                    </Link>

                    <Link
                      href="/settings"
                      aria-current={onSettings ? "page" : undefined}
                      data-ui="menu-item"
                      data-testid="account-settings-link"
                      onClick={() => api.close(false)}
                    >
                      <span data-ui="menu-item-icon" aria-hidden="true">
                        <ModeIcon name="settings" size={18} strokeWidth={1.75} />
                      </span>
                      <span data-ui="menu-item-text">
                        <span data-ui="menu-item-title">{t("rail.settings")}</span>
                      </span>
                    </Link>
                  </div>

                  <MenuSeparator />

                  <div className="agent-rail-pop-prefs">
                    {footer !== undefined ? (
                      <div className="agent-rail-pop-pref-slot">{footer}</div>
                    ) : (
                      <>
                        <div className="agent-rail-pop-pref-row">
                          <span className="agent-rail-pop-pref-label">{t("rail.account.theme")}</span>
                          <ThemeToggle className="agent-rail-pref-btn" />
                        </div>
                        <div className="agent-rail-pop-pref-row">
                          <span className="agent-rail-pop-pref-label">{t("common.language")}</span>
                          <LanguageToggle className="agent-rail-pref-btn" />
                        </div>
                      </>
                    )}
                  </div>

                  {account?.signedIn && account.onSignOut ? (
                    <>
                      <MenuSeparator />
                      <MenuItem
                        tone="danger"
                        tabIndex={0}
                        icon={<SignOutGlyph size={18} />}
                        disabled={account.signingOut}
                        data-testid="rail-signout"
                        onClick={account.onSignOut}
                      >
                        {account.signingOut ? t("auth.account.signingOut") : t("auth.account.signOut")}
                      </MenuItem>
                    </>
                  ) : null}
                </div>
              )}
            </Popover>

            {collapsed && !menu ? null : (
              <Link
                href="/settings"
                className="agent-rail-settings-btn"
                data-ui="button"
                data-variant="ghost"
                data-icon-only=""
                aria-current={onSettings ? "page" : undefined}
                aria-label={t("rail.settings")}
                title={t("rail.settings")}
                data-testid="settings-link"
                onMouseEnter={onTip(t("rail.settings"), { always: true })}
                onFocus={onTip(t("rail.settings"), { always: true })}
                onMouseLeave={onTipEnd}
                onBlur={onTipEnd}
              >
                <ModeIcon name="settings" size={18} strokeWidth={1.75} />
              </Link>
            )}
          </div>
        </div>
      </div>

      {tip ? (
        <span className="agent-rail-tip" style={{ top: tip.top, left: tip.left }} aria-hidden="true">
          <span>{tip.label}</span>
          {tip.kbd ? <Kbd className="agent-rail-tip-kbd">{tip.kbd}</Kbd> : null}
        </span>
      ) : null}

      {onDismiss && !collapsed ? (
        <button
          type="button"
          className="agent-rail-scrim"
          tabIndex={-1}
          aria-label={t("rail.collapse")}
          data-testid="rail-scrim"
          onClick={onDismiss}
        />
      ) : null}
    </aside>
  );
}

export function AgentRail({ workspaceName: propWorkspaceName }: Props) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const brand = useProductBrand();
  const workspace = useWorkspaceScope();
  const session = useSession();
  const capabilities = useHostCapabilities();
  const { agents, loading } = useUnifiedAgents();
  const { threads: chatSessions } = useChatThreads({ scope: "chat" });
  const phone = useMatchMedia(RAIL_PHONE_QUERY, false);
  const wide = useMatchMedia(RAIL_WIDE_QUERY, true);
  const desk = useRailCollapse(!wide);
  const drawer = useRailDrawer(phone, `${pathname}?${searchParams.toString()}`);
  const agentsDisclosure = useRailAgentsOpen(isAgentsHubPath(pathname));
  const [plan, setPlan] = useState<AccountPlan | null>(null);
  const [signingOut, setSigningOut] = useState(false);

  const collapsed = phone ? !drawer.open : desk.collapsed;
  const activeSlug = activeUnifiedAgentSlug(pathname, searchParams, agents);
  const activeThreadId = searchParams.get("thread");
  const nultronWordmark = usesNultronWordmark(brand);

  useEffect(() => {
    applyRailAttribute(desk.collapsed, phone);
  }, [desk.collapsed, phone]);

  useEffect(() => {
    if (!capabilities.plans) {
      return;
    }
    let live = true;
    void fetchAccountPlan().then((next) => {
      if (live) {
        setPlan(next);
      }
    });
    return () => {
      live = false;
    };
  }, [capabilities.plans]);

  const tier = plan?.enforced && plan.tierId ? findTier(plan.tierId) : null;
  const planLabel = tier ? t(tier.nameKey) : null;
  const quotaPercent = plan?.enforced ? plan.quotaUsedPercent : null;
  const periodEnd = plan?.enforced ? formatPeriodEnd(plan.periodEnd, getLocale()) : null;
  const signedIn = session.status === "signed-in";
  const resolvedWorkspaceName = propWorkspaceName?.trim() || workspace.name || brand.productName;
  const roleLabel = session.identity?.role
    ? session.identity.role.charAt(0).toUpperCase() + session.identity.role.slice(1)
    : undefined;

  const accountSummary: RailAccountSummary = {
    name: resolvedWorkspaceName,
    sub: roleLabel,
    planLabel,
    quotaPercent,
    periodEnd,
    signedIn,
    signingOut,
    onSignOut: signedIn
      ? () => {
          setSigningOut(true);
          void signOutAndLeave(requestSignOut, (url) => window.location.replace(url));
        }
      : undefined,
  };

  return (
    <AgentRailView
      agents={agents}
      loaded={!loading}
      activeSlug={activeSlug}
      sessions={chatSessions}
      activeThreadId={activeThreadId}
      pathname={pathname}
      productName={brand.productName}
      assistantName={assistantNameOf(brand)}
      logoSrc={brand.logoSrc}
      bundledMark={usesBundledMark(brand)}
      nultronWordmark={nultronWordmark}
      account={accountSummary}
      collapsed={collapsed}
      menu={phone}
      agentsOpen={agentsDisclosure.open}
      onToggleAgents={agentsDisclosure.toggle}
      onToggle={phone ? drawer.toggle : desk.toggle}
      onDismiss={phone ? drawer.close : undefined}
    />
  );
}
