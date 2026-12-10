"use client";

import type { ReactNode, Ref } from "react";
import { ModeHeader } from "@/components/mode-header";
import { ModeIcon, type ModeIconName } from "@/components/mode-icons";
import { IconTile } from "@/components/ui";
import "@/components/studio.css";

export type StudioFrameWidth = "wide" | "stage" | "read" | "full";
export type StudioHeaderVariant = "compact" | "mode";

export type StudioFrameProps = {
  mode: ModeIconName;
  title: ReactNode;
  outcome?: ReactNode;
  outcomeTestId?: string;
  /** Actions on the right of the header (Download, Reopen saved, Templates toggle). */
  actions?: ReactNode;
  /** Optional status badge shown beside the title in compact header mode. */
  statusBadge?: ReactNode;
  /**
   * "compact" draws the streamlined v3 studio header (`IconTile` + title + outcome + actions);
   * "mode" draws `ModeHeader` (preserving header art / `BuddyStage` where studios expect it).
   */
  headerVariant?: StudioHeaderVariant;
  /** Passed through to `ModeHeader` when `headerVariant="mode"`. */
  headerShapes?: boolean;
  /** Container width recipe. `"full"` is reserved for full-height timeline workbenches (Edit). */
  width?: StudioFrameWidth;
  /** Alert / error / cost-confirm banners rendered directly beneath the header. */
  alerts?: ReactNode;
  /** Optional guardrail or scope note at the end of the studio. */
  guardrail?: ReactNode;
  /** Forwarded ref to `<main>` (used by Edit for pane-visibility shortcut gating). */
  ref?: Ref<HTMLElement>;
  mainRef?: Ref<HTMLElement>;
  testId?: string;
  dataScreen?: string;
  className?: string;
  children: ReactNode;
};

const WIDTH_CLASS: Record<StudioFrameWidth, string> = {
  wide: "studio-shell",
  stage: "studio-shell studio-shell-stage",
  read: "studio-shell studio-shell-read",
  full: "studio-shell studio-shell-full",
};

/**
 * Shared v3 Direction C studio shell for all 13 built-in studios.
 *
 * Sets `data-ui="studio-frame"` on `<main>` so every studio inherits the v3 semantic palette
 * (including `--warn` / `--warn-soft`) without leaking onto unmigrated surfaces, keeps one
 * scrollport per pane, and unifies header, alerts, prompt-first body, and guardrail copy.
 */
export function StudioFrame({
  mode,
  title,
  outcome,
  outcomeTestId = "expected-inputs",
  actions,
  statusBadge,
  headerVariant = "compact",
  headerShapes = true,
  width = "wide",
  alerts,
  guardrail,
  ref,
  mainRef,
  testId,
  dataScreen,
  className,
  children,
}: StudioFrameProps) {
  const rootClass = className ? `${WIDTH_CLASS[width]} ${className}` : WIDTH_CLASS[width];
  return (
    <main
      ref={ref ?? mainRef}
      data-ui="studio-frame"
      data-mode={mode}
      data-testid={testId ?? `${mode}-studio`}
      data-screen={dataScreen}
      className={rootClass}
    >
      {headerVariant === "mode" ? (
        width === "full" ? (
          <div className="shrink-0 border-b border-[var(--line)] bg-[var(--card)] px-4 py-3">
            <ModeHeader
              icon={mode}
              title={title}
              outcome={outcome}
              outcomeTestId={outcomeTestId}
              actions={actions}
              shapes={headerShapes}
            />
          </div>
        ) : (
          <ModeHeader
            icon={mode}
            title={title}
            outcome={outcome}
            outcomeTestId={outcomeTestId}
            actions={actions}
            shapes={headerShapes}
          />
        )
      ) : (
        <header className="studio-head">
          <div className="studio-head-main">
            <IconTile size="md">
              <ModeIcon name={mode} size={18} strokeWidth={1.85} />
            </IconTile>
            <div className="min-w-0">
              <div className="studio-head-title-row">
                <h1 className="studio-head-title">{title}</h1>
                {statusBadge}
              </div>
              {outcome ? (
                <p className="studio-head-sub" data-testid={outcomeTestId}>
                  {outcome}
                </p>
              ) : null}
            </div>
          </div>
          {actions ? <div className="studio-head-actions">{actions}</div> : null}
        </header>
      )}
      {alerts}
      {children}
      {guardrail ? <p className="studio-guardrail">{guardrail}</p> : null}
    </main>
  );
}

export type StudioAlertTone = "danger" | "warn" | "info" | "neutral";

const ALERT_TONE_CLASS: Record<StudioAlertTone, string> = {
  danger: "studio-alert studio-alert-danger",
  warn: "studio-alert studio-alert-warn",
  info: "studio-alert studio-alert-info",
  neutral: "studio-alert",
};

/** Inline alert banner for studio errors, cost confirmations, and notices. */
export function StudioAlert({
  tone = "neutral",
  role = "alert",
  testId,
  actions,
  children,
}: {
  tone?: StudioAlertTone;
  role?: "alert" | "status";
  testId?: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className={ALERT_TONE_CLASS[tone]} role={role} data-testid={testId}>
      <div className="min-w-0 flex-1">{children}</div>
      {actions ? <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
  );
}

/** Collapsible disclosure for secondary studio controls so upfront setup forms stay hidden by default. */
export function StudioDisclosure({
  summary,
  summaryTestId,
  testId,
  open,
  onToggle,
  className,
  children,
}: {
  summary: ReactNode;
  summaryTestId?: string;
  testId?: string;
  open?: boolean;
  onToggle?: (open: boolean) => void;
  className?: string;
  children: ReactNode;
}) {
  return (
    <details
      className={className ? `studio-details ${className}` : "studio-details"}
      open={open}
      onToggle={onToggle ? (event) => onToggle(event.currentTarget.open) : undefined}
      data-testid={testId}
    >
      <summary className="studio-details-summary" data-testid={summaryTestId}>
        <span>{summary}</span>
      </summary>
      <div className="studio-details-body">{children}</div>
    </details>
  );
}
