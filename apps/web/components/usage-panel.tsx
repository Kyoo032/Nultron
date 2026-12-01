"use client";

import { formatUsd } from "@agentforge/core/gateway";
import { Link } from "@/lib/nav";
import { t } from "@/lib/i18n";
import { DEFAULT_PRODUCT_BRAND, useProductBrand } from "@/lib/product-brand";

export type ThisKeyErrorCode = "usage_forbidden" | "gateway_unreachable" | "usage_read_failed";

export type ThisKeyStatus =
  | { status: "needs_key" }
  | { status: "ok"; data: { usedUsd: number; remainingUsd: number | null; unlimited: boolean } }
  | { status: "error"; message: string; code?: ThisKeyErrorCode };

export type DeskModelRow = {
  model: string;
  usd: number;
  display: string;
  runCount: number;
  inputTokens: number;
  outputTokens: number;
  unknown: boolean;
  estimated?: boolean;
};

/** Settings / chat chip payload (subset; may omit range fields). */
export type AccountUsage = {
  thisKey?: ThisKeyStatus;
  desk?: {
    usd: number;
    display: string;
    unknownCount: number;
    pricedCount: number;
    modelCount?: number;
    byModel?: DeskModelRow[];
    error?: string;
  };
};

export type UsageRange = "day" | "week" | "month";

export type RangeUsage = {
  range: UsageRange;
  thisKey: ThisKeyStatus;
  desk: {
    usd: number;
    display: string;
    unknownCount: number;
    pricedCount: number;
    modelCount: number;
    byModel: DeskModelRow[];
  };
  buckets: Array<{
    key: string;
    label: string;
    usd: number;
    models: Array<{
      model: string;
      usd: number;
      runCount: number;
      inputTokens: number;
      outputTokens: number;
    }>;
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
  const used = formatUsd(thisKey.data.usedUsd);
  if (thisKey.data.unlimited) {
    return t("usage.thisKey.unlimited", { used });
  }
  const left = thisKey.data.remainingUsd == null ? "—" : formatUsd(thisKey.data.remainingUsd);
  return t("usage.thisKey.metered", { used, left });
}

export function tokenLabel(count: number): string {
  return new Intl.NumberFormat("en-US").format(count);
}

/** Compact summary of desk spend, clearly surfacing estimated vs unpriced runs in EN/ID. */
export function deskPricingLine(desk: AccountUsage["desk"] | undefined): string | null {
  if (!desk) {
    return null;
  }
  const priced = Math.max(0, desk.pricedCount);
  const unknown = Math.max(0, desk.unknownCount);
  if (priced === 0 && unknown === 0) {
    return null;
  }
  if (priced === 0) {
    return t(unknown === 1 ? "usage.desk.unpricedOnlyOne" : "usage.desk.unpricedOnly", { count: unknown });
  }
  if (unknown > 0) {
    return t(unknown === 1 ? "usage.desk.estimatedWithUnpricedOne" : "usage.desk.estimatedWithUnpriced", {
      display: desk.display,
      count: unknown,
    });
  }
  return t("usage.desk.estimated", { display: desk.display });
}

/** Clean EN/ID display label for one desk model row, including unpriced and estimated rows. */
export function deskModelRowLabel(row: DeskModelRow): string {
  if (row.unknown) {
    return t(row.runCount === 1 ? "usage.byModel.unpricedOne" : "usage.byModel.unpriced", {
      model: row.model,
      runs: row.runCount,
    });
  }
  if (row.estimated) {
    return t(row.runCount === 1 ? "usage.byModel.estimatedOne" : "usage.byModel.estimated", {
      model: row.model,
      display: row.display,
      runs: row.runCount,
    });
  }
  return t(row.runCount === 1 ? "usage.byModel.unpricedKnownOne" : "usage.byModel.unpricedKnown", {
    model: row.model,
    display: row.display,
    runs: row.runCount,
  });
}

export function KeyQuotaMeter({ usage }: { usage: { thisKey?: ThisKeyStatus } | null }) {
  const thisKey = usage?.thisKey;
  if (thisKey?.status !== "ok") {
    return null;
  }
  const used = Math.max(0, thisKey.data.usedUsd);
  const remaining = thisKey.data.unlimited ? null : thisKey.data.remainingUsd;
  const total = remaining == null ? Math.max(used, 1) : used + Math.max(0, remaining);
  const usedPct = thisKey.data.unlimited ? 8 : total <= 0 ? 0 : Math.min(100, (used / total) * 100);
  return (
    <div className="mt-2" data-testid="usage-key-meter">
      <div
        className="h-2.5 overflow-hidden rounded-full bg-mist"
        role="img"
        aria-label={
          thisKey.data.unlimited
            ? t("usage.thisKey.meterUnlimited", { used: formatUsd(used) })
            : t("usage.thisKey.meterLimited", { used: formatUsd(used), total: formatUsd(total) })
        }
      >
        <div className="h-full rounded-full bg-accent" style={{ width: `${usedPct}%` }} />
      </div>
    </div>
  );
}

/** Compact Settings strip: this-key + desk spend status + Open Usage. */
export function UsagePanel({ usage }: { usage: AccountUsage | null }) {
  const { gatewayName } = useProductBrand();
  const deskSummary = deskPricingLine(usage?.desk);
  const notableRows = (usage?.desk?.byModel ?? []).filter((row) => row.unknown || row.estimated);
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
      {notableRows.length > 0 ? (
        <ul className="mt-1.5 space-y-1 text-xs text-[var(--text-3)]" data-testid="usage-unpriced-rows">
          {notableRows.slice(0, 3).map((row) => (
            <li key={row.model}>
              {deskModelRowLabel(row)}{" "}
              <span className="rounded bg-[var(--line)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-2)]">
                {row.unknown ? t("usage.byModel.unpricedLabel") : t("usage.byModel.estimatedLabel")}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      <p className="mt-3">
        <Link href="/usage" className="text-sm text-accent-800 underline underline-offset-2" data-testid="usage-open">
          {t("workspaces.open")} {t("usage.title")}
        </Link>
      </p>
    </div>
  );
}
