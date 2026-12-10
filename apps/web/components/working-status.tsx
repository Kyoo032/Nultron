import { t } from "@/lib/i18n";

export type WorkingStatusProps = {
  label: string;
  testId?: string;
  steps?: number;
  elapsedSeconds?: number;
};

/**
 * In-flight status as one v3 pill: pulsing dots, shimmer label while busy, and optional step count
 * and tabular-nums elapsed timer. Studios pass `{ label, testId }` directly.
 */
export function WorkingStatus({ label, testId, steps, elapsedSeconds }: WorkingStatusProps) {
  return (
    <span className="chat-working-pill" data-ui="working-status" data-busy="" data-testid={testId}>
      <span className="pulse-dots" aria-hidden="true">
        <span />
        <span />
        <span />
      </span>
      <span className="chat-thinking-shimmer">{label}</span>
      {steps && steps > 0 ? (
        <span className="chat-thinking-meta">
          · {steps === 1 ? t("chat.turn.stepOne") : t("chat.turn.stepsCount", { n: steps })}
        </span>
      ) : null}
      {typeof elapsedSeconds === "number" ? (
        <span className="chat-thinking-timer">
          · {t("chat.turn.elapsedSeconds", { seconds: elapsedSeconds.toFixed(1) })}
        </span>
      ) : null}
    </span>
  );
}
