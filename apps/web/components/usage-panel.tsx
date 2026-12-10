"use client";

import { Link } from "@/lib/nav";
import { t } from "@/lib/i18n";
import { DEFAULT_PRODUCT_BRAND, useProductBrand } from "@/lib/product-brand";
import { Badge, Progress } from "@/components/ui";

export type ThisKeyErrorCode = "usage_forbidden" | "gateway_unreachable" | "usage_read_failed";

/**
 * The key's quota as the host reports it to a customer: a whole percentage used, never money
 * (DFIND-230). `usedPercent` is `null` when the gateway reports no limit to divide by.
 */
export type ThisKeyStatus =
  | { status: "needs_key" }
  | { status: "ok"; data: { usedPercent: number | null; unlimited: boolean } }
  | { status: "error"; message: string; code?: ThisKeyErrorCode };

export type DeskModelRow = {
  model: string;
  runCount: number;
  inputTokens: number;
  outputTokens: number;
};

export type DeskTokens = {
  runCount: number;
  modelCount: number;
  inputTokens: number;
  outputTokens: number;
  byModel: DeskModelRow[];
};

/** Settings / chat chip payload (subset; may omit range fields). */
export type AccountUsage = {
  thisKey?: ThisKeyStatus;
  desk?: Partial<DeskTokens>;
};

export type UsageRange = "day" | "week" | "month";

export type RangeUsage = {
  range: UsageRange;
  thisKey: ThisKeyStatus;
  desk: DeskTokens;
  buckets: Array<{
    key: string;
    label: string;
    models: DeskModelRow[];
  }>;
};

/** v3 non-violet chart series tokens: brand blue, sky, mint, sun, slate inks. */
export const BAR_COLORS = [
  "var(--accent)",
  "var(--sky)",
  "var(--mint)",
  "var(--sun)",
  "var(--ink-2)",
  "var(--ink-3)",
];

export function thisKeyLine(usage: { thisKey?: ThisKeyStatus } | null, gatewayName?: string): string {
  const thisKey = usage?.thisKey;
  if (!thisKey || thisKey.status === "needs_key") {
    return t("usage.thisKey.needsKey");
  }
  if (thisKey.status === "error") {
    const activeGateway = gatewayName?.trim() || DEFAULT_PRODUCT_BRAND.gatewayName;
    if (thisKey.code === "usage_forbidden" || /^This key could not read usage\./i.test(thisKey.message)) {
      return t("usage.thisKey.forbidden", { gatewayName: activeGateway });
    }
    if (thisKey.code === "gateway_unreachable" || /^Gateway unreachable\./i.test(thisKey.message)) {
      return t("usage.thisKey.unreachable");
    }
    return thisKey.message;
  }
  if (thisKey.data.unlimited) {
    return t("usage.thisKey.unlimited");
  }
  const percent = clampPercent(thisKey.data.usedPercent);
  return percent === null ? t("usage.thisKey.unknown") : t("usage.thisKey.metered", { percent });
}

/** A whole percentage in 0–100, or `null` for anything that is not a finite number. */
export function clampPercent(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(100, Math.max(0, Math.round(value))) : null;
}

export function tokenLabel(count: number): string {
  return new Intl.NumberFormat("en-US").format(count);
}

/** Total tokens of one row or of the desk. */
export function totalTokens(row: { inputTokens?: number; outputTokens?: number } | undefined): number {
  return Math.max(0, row?.inputTokens ?? 0) + Math.max(0, row?.outputTokens ?? 0);
}

/** Compact summary of desk token use in EN/ID, or `null` when nothing ran. */
export function deskTokensLine(desk: AccountUsage["desk"] | undefined): string | null {
  const runs = Math.max(0, desk?.runCount ?? 0);
  if (!desk || runs === 0) {
    return null;
  }
  return t(runs === 1 ? "usage.desk.tokensOne" : "usage.desk.tokens", {
    tokens: tokenLabel(totalTokens(desk)),
    count: runs,
  });
}

export function quotaTone(percent: number | null): "warn" | "danger" | undefined {
  if (percent === null) {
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

export function KeyQuotaMeter({ usage, className }: { usage: { thisKey?: ThisKeyStatus } | null; className?: string }) {
  const thisKey = usage?.thisKey;
  if (thisKey?.status !== "ok" || thisKey.data.unlimited) {
    return null;
  }
  const percent = clampPercent(thisKey.data.usedPercent);
  if (percent === null) {
    return null;
  }
  return (
    <div className={className ?? "mt-3"} data-testid="usage-key-meter">
      <Progress
        value={percent}
        max={100}
        tone={quotaTone(percent)}
        aria-label={t("usage.thisKey.meter", { percent })}
      />
    </div>
  );
}

/** Compact Settings strip: this key's quota as a percentage, desk token use, and Open Usage. */
export function UsagePanel({ usage }: { usage: AccountUsage | null }) {
  const { gatewayName } = useProductBrand();
  const deskSummary = deskTokensLine(usage?.desk);
  const thisKey = usage?.thisKey;
  const status = thisKey?.status;
  const percent =
    thisKey?.status === "ok" && !thisKey.data.unlimited ? clampPercent(thisKey.data.usedPercent) : null;
  const badgeTone = status === "error" ? "danger" : quotaTone(percent) ?? (status === "ok" ? "ok" : "neutral");

  return (
    <div
      data-testid="usage-panel"
      className="rounded-[var(--r-sm)] border border-[var(--line)] bg-[var(--wash)] p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-label font-semibold uppercase tracking-[0.06em] text-[var(--ink-3)]">{t("usage.title")}</p>
        {percent !== null ? (
          <Badge tone={badgeTone} size="sm" className="tabular-nums">
            {percent}%
          </Badge>
        ) : null}
      </div>
      <p className="mt-2 text-control font-medium text-[var(--ink)] tabular-nums" data-testid="usage-this-key">
        {t("usage.thisKey.label")}: {thisKeyLine(usage, gatewayName)}
      </p>
      <KeyQuotaMeter usage={usage} />
      {deskSummary ? (
        <p className="mt-2 text-label text-[var(--ink-2)] tabular-nums" data-testid="usage-desk-summary">
          {t("usage.desk.label")}: {deskSummary}
        </p>
      ) : null}
      <p className="mt-3">
        <Link
          href="/usage"
          className="text-control font-semibold text-[var(--accent-ink)] underline underline-offset-2 hover:opacity-80"
          data-testid="usage-open"
        >
          {t("workspaces.open")} {t("usage.title")}
        </Link>
      </p>
    </div>
  );
}
