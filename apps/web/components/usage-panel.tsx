"use client";

import { Link } from "@/lib/nav";
import { t } from "@/lib/i18n";
import { DEFAULT_PRODUCT_BRAND, useProductBrand } from "@/lib/product-brand";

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

/** Token-safe series only: accent, ok, danger, text-2, text-3, text. */
export const BAR_COLORS = [
  "var(--accent)",
  "var(--teal)",
  "var(--danger)",
  "var(--text-2)",
  "var(--text-3)",
  "var(--mark)",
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

export function KeyQuotaMeter({ usage }: { usage: { thisKey?: ThisKeyStatus } | null }) {
  const thisKey = usage?.thisKey;
  if (thisKey?.status !== "ok" || thisKey.data.unlimited) {
    return null;
  }
  const percent = clampPercent(thisKey.data.usedPercent);
  if (percent === null) {
    return null;
  }
  return (
    <div className="mt-2" data-testid="usage-key-meter">
      <div
        className="h-2.5 overflow-hidden rounded-full bg-mist"
        role="img"
        aria-label={t("usage.thisKey.meter", { percent })}
      >
        <div className="h-full rounded-full bg-accent" style={{ width: `${percent}%` }} />
      </div>
    </div>
  );
}

/** Compact Settings strip: this key's quota as a percentage, desk token use, and Open Usage. */
export function UsagePanel({ usage }: { usage: AccountUsage | null }) {
  const { gatewayName } = useProductBrand();
  const deskSummary = deskTokensLine(usage?.desk);
  return (
    <div className="raise rounded-xl border border-[var(--line)] bg-[var(--surface)] p-4" data-testid="usage-panel">
      <p className="panel-label">{t("usage.title")}</p>
      <p className="mt-2 text-sm text-inkbase" data-testid="usage-this-key">
        {t("usage.thisKey.label")}: {thisKeyLine(usage, gatewayName)}
      </p>
      <KeyQuotaMeter usage={usage} />
      {deskSummary ? (
        <p className="mt-2 text-xs text-[var(--text-2)]" data-testid="usage-desk-summary">
          {t("usage.desk.label")}: {deskSummary}
        </p>
      ) : null}
      <p className="mt-3">
        <Link href="/usage" className="text-sm text-accent-800 underline underline-offset-2" data-testid="usage-open">
          {t("workspaces.open")} {t("usage.title")}
        </Link>
      </p>
    </div>
  );
}
