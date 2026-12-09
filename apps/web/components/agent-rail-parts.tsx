"use client";

import type { MouseEvent, ReactNode, SyntheticEvent } from "react";
import type { VirtualAgentConversation } from "@agentforge/core";
import { Avatar, Ring } from "@/components/ui";
import { t } from "@/lib/i18n";
import { Link } from "@/lib/nav";

export const RAIL_PANEL_ID = "agent-rail-panel";

export type Tip = { label: string; kbd?: string; top: number; left: number };

export type TipHandler = (
  label: string,
  options?: { kbd?: string; always?: boolean },
) => (event: SyntheticEvent<HTMLElement>) => void;

export type RailLinkProps = {
  href: string;
  label: string;
  testId: string;
  mode: string;
  active: boolean;
  collapsed: boolean;
  children: ReactNode;
  className?: string;
  /** Trailing badge, preview tiles, or meta count rendered when expanded. */
  trailing?: ReactNode;
  conversation?: VirtualAgentConversation;
  tabIndex?: number;
  onClick?: (event: MouseEvent<HTMLAnchorElement>) => void;
  onTip: TipHandler;
  onTipEnd: () => void;
};

export function RailLink({
  href,
  label,
  testId,
  mode,
  active,
  collapsed,
  children,
  className,
  trailing,
  conversation,
  tabIndex,
  onClick,
  onTip,
  onTipEnd,
}: RailLinkProps) {
  const showTip = onTip(label);
  return (
    <Link
      href={href}
      className={`agent-rail-link${className ? ` ${className}` : ""}`}
      aria-current={active ? "page" : undefined}
      aria-label={label}
      title={collapsed ? label : undefined}
      tabIndex={tabIndex}
      data-testid={testId}
      data-mode={mode}
      data-active={active ? "true" : undefined}
      data-conversation={conversation}
      onClick={onClick}
      onMouseEnter={showTip}
      onFocus={showTip}
      onMouseLeave={onTipEnd}
      onBlur={onTipEnd}
    >
      {children}
      {collapsed ? null : (
        <>
          <span className="agent-rail-label">{label}</span>
          {trailing}
        </>
      )}
    </Link>
  );
}

type SvgProps = { size?: number; className?: string };

function Glyph({ size = 18, className, children }: SvgProps & { children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      {children}
    </svg>
  );
}

export function PanelGlyph(props: SvgProps) {
  return (
    <Glyph {...props}>
      <rect x="3.5" y="4.5" width="17" height="15" rx="3" />
      <path d="M9.5 4.5v15" />
    </Glyph>
  );
}

export function MenuGlyph(props: SvgProps) {
  return (
    <Glyph size={props.size ?? 20} className={props.className}>
      <path d="M4 7h16M4 12h16M4 17h10" />
    </Glyph>
  );
}

export function PlusGlyph(props: SvgProps) {
  return (
    <Glyph size={props.size ?? 18} className={props.className}>
      <path d="M12 5v14M5 12h14" />
    </Glyph>
  );
}

export function SearchGlyph(props: SvgProps) {
  return (
    <Glyph size={props.size ?? 18} className={props.className}>
      <circle cx="11" cy="11" r="6.5" />
      <path d="m20 20-4.2-4.2" />
    </Glyph>
  );
}

export function ChevronDownGlyph(props: SvgProps) {
  return (
    <Glyph size={props.size ?? 16} className={props.className}>
      <path d="m6 9 6 6 6-6" />
    </Glyph>
  );
}

export function UpDownGlyph(props: SvgProps) {
  return (
    <Glyph size={props.size ?? 16} className={props.className}>
      <path d="m8 9 4-4 4 4M8 15l4 4 4-4" />
    </Glyph>
  );
}

export function ClockGlyph(props: SvgProps) {
  return (
    <Glyph {...props}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 2" />
    </Glyph>
  );
}

export function BotGlyph(props: SvgProps) {
  return (
    <Glyph {...props}>
      <rect x="4.5" y="8" width="15" height="11.5" rx="4" />
      <path d="M12 4.5V8M9.5 13.2v.6M14.5 13.2v.6M2.5 13v2M21.5 13v2" />
      <circle cx="12" cy="3.6" r="1" />
    </Glyph>
  );
}

export function TeamGlyph(props: SvgProps) {
  return (
    <Glyph {...props}>
      <circle cx="9" cy="8.5" r="3.5" />
      <path d="M3 20a6 6 0 0 1 12 0" />
      <path d="M16 5.2a3.5 3.5 0 0 1 0 6.6M18 14.5a6 6 0 0 1 3 5.5" />
    </Glyph>
  );
}

export function PlugGlyph(props: SvgProps) {
  return (
    <Glyph {...props}>
      <path d="M9 3v5M15 3v5M7 8h10v3a5 5 0 0 1-10 0zM12 16v5" />
    </Glyph>
  );
}

export function DatabaseGlyph(props: SvgProps) {
  return (
    <Glyph {...props}>
      <ellipse cx="12" cy="6" rx="7" ry="2.8" />
      <path d="M5 6v6c0 1.5 3.1 2.8 7 2.8s7-1.3 7-2.8V6M5 12v6c0 1.5 3.1 2.8 7 2.8s7-1.3 7-2.8v-6" />
    </Glyph>
  );
}

export function ActivityGlyph(props: SvgProps) {
  return (
    <Glyph {...props}>
      <path d="M3 12h4l2.5-6 5 12 2.5-6H21" />
    </Glyph>
  );
}

export function SignOutGlyph(props: SvgProps) {
  return (
    <Glyph {...props}>
      <path d="M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4M10 16l-4-4 4-4M6 12h10" />
    </Glyph>
  );
}

export function ArrowRightGlyph(props: SvgProps) {
  return (
    <Glyph size={props.size ?? 16} className={props.className}>
      <path d="M5 12h14M13 6l6 6-6 6" />
    </Glyph>
  );
}

export function quotaToneFor(percent: number | null | undefined): "warn" | "danger" | undefined {
  if (percent === null || percent === undefined) {
    return undefined;
  }
  if (percent >= 90) {
    return "danger";
  }
  if (percent >= 75) {
    return "warn";
  }
  return undefined;
}

export function QuotaAvatar({
  initials,
  percent,
  label,
}: {
  initials: string;
  percent: number | null;
  label: string;
}) {
  return (
    <span className="agent-rail-quota-ring">
      <Ring
        value={percent ?? 0}
        size={44}
        tone={quotaToneFor(percent)}
        aria-label={label}
        className="agent-rail-ring"
      />
      <Avatar initials={initials} ink className="agent-rail-avatar" />
    </span>
  );
}

export function RailMenuButton({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const label = open ? t("rail.collapse") : t("rail.menu");
  return (
    <button
      type="button"
      className="agent-rail-menu"
      data-ui="button"
      data-variant="ghost"
      data-icon-only=""
      aria-expanded={open}
      aria-controls={RAIL_PANEL_ID}
      aria-label={label}
      title={label}
      data-testid="rail-menu"
      onClick={onToggle}
    >
      <MenuGlyph />
    </button>
  );
}

export function RailToggle({
  collapsed,
  onToggle,
  onTip,
  onTipEnd,
}: {
  collapsed: boolean;
  onToggle: () => void;
  onTip?: TipHandler;
  onTipEnd?: () => void;
}) {
  const label = collapsed ? t("rail.expand") : t("rail.collapse");
  const showTip = onTip ? onTip(label, { always: true }) : undefined;
  return (
    <button
      type="button"
      className="agent-rail-toggle"
      data-ui="button"
      data-variant="ghost"
      data-size="sm"
      data-icon-only=""
      aria-expanded={!collapsed}
      aria-controls={RAIL_PANEL_ID}
      aria-label={label}
      title={label}
      data-testid={collapsed ? "rail-expand" : "rail-collapse"}
      onClick={onToggle}
      onMouseEnter={showTip}
      onFocus={showTip}
      onMouseLeave={onTipEnd}
      onBlur={onTipEnd}
    >
      <PanelGlyph />
    </button>
  );
}
