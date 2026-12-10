"use client";

import { useEffect, useState } from "react";
import { apiFetch } from "@/lib/api-client";
import {
  BAR_COLORS,
  clampPercent,
  KeyQuotaMeter,
  quotaTone,
  thisKeyLine,
  tokenLabel,
  totalTokens,
  type RangeUsage,
  type UsageRange,
} from "./usage-panel";
import { UsageRangeChart } from "./usage-range-chart";
import { UsageWindowLabel } from "./usage-window-label";
import { t } from "@/lib/i18n";
import { useProductBrand } from "@/lib/product-brand";
import { Badge, Card, CardBody, CardHead, Meter, PageHeader, Skeleton } from "@/components/ui";

function rangeLabel(id: UsageRange): string {
  return t(`usage.range.${id}`);
}

function emptyDesk(): RangeUsage["desk"] {
  return { runCount: 0, modelCount: 0, inputTokens: 0, outputTokens: 0, byModel: [] };
}

function parseUsage(payload: unknown, range: UsageRange): RangeUsage | null {
  if (!payload || typeof payload !== "object") {
    return null;
  }
  const row = payload as Partial<RangeUsage>;
  const thisKey = row.thisKey;
  if (!thisKey || typeof thisKey !== "object" || !("status" in thisKey)) {
    return null;
  }
  return {
    range: row.range === "week" || row.range === "month" || row.range === "day" ? row.range : range,
    thisKey: thisKey as RangeUsage["thisKey"],
    desk:
      row.desk && typeof row.desk === "object"
        ? { ...emptyDesk(), ...row.desk, byModel: row.desk.byModel ?? [] }
        : emptyDesk(),
    buckets: Array.isArray(row.buckets) ? row.buckets : [],
  };
}

/** What one range load came back with: the usage, or the sentence to show instead. */
export type RangeUsageLoad = { usage: RangeUsage | null; error: string | null };

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

/**
 * Load one range's usage. Answers `null` once `signal` is aborted, before or after the request
 * settles, and the page drops a `null`: the range it was for is no longer the one on screen, and
 * letting it land would put one range's numbers under another range's button.
 */
export async function fetchRangeUsage(
  range: UsageRange,
  signal: AbortSignal,
  fetcher: (input: string, init: RequestInit) => Promise<Response> = apiFetch,
): Promise<RangeUsageLoad | null> {
  if (signal.aborted) {
    return null;
  }
  try {
    const res = await fetcher(`/api/v1/usage?range=${range}`, { signal });
    if (signal.aborted) {
      return null;
    }
    if (!res.ok) {
      return {
        usage: null,
        error: res.status === 404 ? t("usage.errors.unavailable") : t("usage.errors.loadStatus", { status: res.status }),
      };
    }
    const parsed = parseUsage(await res.json(), range);
    if (signal.aborted) {
      return null;
    }
    return parsed ? { usage: parsed, error: null } : { usage: null, error: t("usage.errors.incomplete") };
  } catch (error) {
    if (signal.aborted || isAbort(error)) {
      return null;
    }
    return { usage: null, error: t("usage.errors.load") };
  }
}

function chartMinKeep(range: UsageRange): number {
  if (range === "week") {
    return 4;
  }
  if (range === "month") {
    return 4;
  }
  return 7;
}

const TH =
  "sticky top-0 z-[1] border-b border-[var(--line)] bg-[var(--surface)] px-4 py-2.5 text-left text-label font-bold whitespace-nowrap text-[var(--ink-3)]";
const TH_NUM = `${TH} text-right tabular-nums`;
const TD = "border-b border-[var(--line)] px-4 py-3 align-middle text-control text-[var(--ink-2)] group-last:border-b-0";
const TD_NUM = `${TD} text-right font-mono tabular-nums`;

export function UsagePage() {
  const { productName, gatewayName } = useProductBrand();
  const [range, setRange] = useState<UsageRange>("day");
  const [usage, setUsage] = useState<RangeUsage | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  // One request per range. Switching ranges aborts the one in flight, so a slow answer for the
  // previous range can never land after, and over, the range now on screen.
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setLoadError(null);
    void fetchRangeUsage(range, controller.signal).then((result) => {
      if (!result) {
        return;
      }
      setUsage(result.usage);
      setLoadError(result.error);
      setLoading(false);
    });
    return () => controller.abort();
  }, [range]);

  const ready = usage != null;
  const desk = usage?.desk ?? emptyDesk();
  const byModel = desk.byModel ?? [];
  const deskTotal = totalTokens(desk);
  const thisKey = usage?.thisKey;
  const keyStatus = thisKey?.status;
  const usedPercent =
    thisKey?.status === "ok" && !thisKey.data.unlimited ? clampPercent(thisKey.data.usedPercent) : null;
  const keyBadgeTone =
    keyStatus === "error" ? "danger" : quotaTone(usedPercent) ?? (keyStatus === "ok" ? "ok" : "neutral");

  const splitParts =
    deskTotal > 0
      ? [
          { id: "input", value: desk.inputTokens, label: t("usage.desk.inputTokens") },
          { id: "output", value: desk.outputTokens, label: t("usage.desk.outputTokens") },
        ]
      : [];

  return (
    <main
      className="mx-auto w-full max-w-page px-6 py-8 text-[var(--ink)]"
      data-testid="usage-page"
      data-mode="usage"
    >
      <PageHeader
        title={t("usage.title")}
        description={<span data-testid="usage-intro">{t("usage.intro")}</span>}
        actions={
          <span
            role="group"
            aria-label={t("usage.rangeAria")}
            data-ui="segmented"
            data-testid="usage-range"
          >
            {(["day", "week", "month"] as const).map((id) => {
              const active = range === id;
              return (
                <button
                  key={id}
                  type="button"
                  aria-pressed={active}
                  data-on={active ? "true" : "false"}
                  data-testid={`usage-range-${id}`}
                  onClick={() => setRange(id)}
                >
                  {rangeLabel(id)}
                </button>
              );
            })}
          </span>
        }
      />

      {loadError ? (
        <div
          role="alert"
          className="mb-5 rounded-card border border-[var(--danger)]/30 bg-[var(--danger-soft)] px-4 py-3 text-control text-[var(--danger)]"
        >
          {loadError}
        </div>
      ) : null}

      <div className="grid gap-5 md:grid-cols-2">
        <Card as="section" padded>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-label font-bold uppercase tracking-[0.06em] text-[var(--ink-3)]">
              {t("usage.thisKey.label")}
            </p>
            {ready && usedPercent !== null ? (
              <Badge tone={keyBadgeTone} dot className="tabular-nums">
                {usedPercent}%
              </Badge>
            ) : null}
          </div>
          <p
            className="mt-2 text-heading font-bold tracking-[var(--track-tight)] text-[var(--ink)] tabular-nums"
            data-testid="usage-this-key"
          >
            {loading && !ready ? t("usage.loading") : thisKeyLine(usage, gatewayName)}
          </p>
          <KeyQuotaMeter usage={usage} className="mt-4" />
        </Card>

        <Card as="section" padded>
          <p className="text-label font-bold uppercase tracking-[0.06em] text-[var(--ink-3)]">
            {t("usage.desk.label")}
          </p>
          <p
            className="mt-2 text-title font-bold tracking-[var(--track-snug)] text-[var(--ink)] tabular-nums"
            data-testid="usage-desk-range"
          >
            {loading && !ready
              ? t("usage.loading")
              : t(desk.modelCount === 1 ? "usage.desk.summaryOne" : "usage.desk.summary", {
                  tokens: tokenLabel(deskTotal),
                  count: desk.modelCount,
                })}
          </p>
          <p className="mt-1 text-control text-[var(--ink-2)]">
            {ready
              ? t(desk.runCount === 1 ? "usage.desk.runsOne" : "usage.desk.runs", { count: desk.runCount })
              : t("usage.desk.fetching")}
          </p>
          {ready && splitParts.length > 0 ? (
            <Meter
              className="mt-4"
              parts={splitParts}
              max={deskTotal}
              aria-label={t("usage.desk.splitAria")}
              legend
              format={(value) => `${Math.round((value / deskTotal) * 100)}% (${tokenLabel(value)})`}
            />
          ) : null}
        </Card>
      </div>

      <Card as="section" className="mt-5">
        <CardHead
          level={2}
          title={t("usage.chart.label")}
          sub={<UsageWindowLabel usage={usage} />}
        />
        <CardBody>
          {loading && !ready ? (
            <div className="space-y-3 py-4">
              <Skeleton height={180} />
              <p className="text-control text-[var(--ink-2)]">{t("usage.loading")}</p>
            </div>
          ) : (
            <UsageRangeChart
              buckets={usage?.buckets ?? []}
              productName={productName}
              minKeep={chartMinKeep(range)}
            />
          )}
        </CardBody>
      </Card>

      <Card as="section" className="mt-5 overflow-hidden" data-testid="usage-by-model">
        <CardHead level={2} title={t("usage.byModel.label")} />
        {!ready && loading ? (
          <CardBody>
            <p className="text-control text-[var(--ink-2)]">{t("usage.loading")}</p>
          </CardBody>
        ) : byModel.length === 0 ? (
          <CardBody>
            <p className="text-control text-[var(--ink-2)]">{t("usage.byModel.empty", { productName })}</p>
          </CardBody>
        ) : (
          <div className="mt-3 overflow-x-auto">
            <table className="w-full border-separate border-spacing-0 text-control">
              <thead>
                <tr>
                  <th className={TH}>{t("usage.byModel.columns.model")}</th>
                  <th className={TH_NUM}>{t("usage.byModel.columns.runs")}</th>
                  <th className={TH_NUM}>{t("usage.byModel.columns.input")}</th>
                  <th className={TH_NUM}>{t("usage.byModel.columns.output")}</th>
                  <th className={TH_NUM}>{t("usage.byModel.columns.total")}</th>
                  <th className={TH_NUM}>{t("usage.byModel.columns.share")}</th>
                </tr>
              </thead>
              <tbody>
                {byModel.map((row, index) => {
                  const rowTotal = totalTokens(row);
                  const share = deskTotal > 0 ? Math.round((rowTotal / deskTotal) * 100) : 0;
                  return (
                    <tr
                      key={row.model}
                      className="group transition-colors hover:bg-[color-mix(in_srgb,var(--wash)_60%,transparent)]"
                      data-testid={`usage-model-row-${row.model}`}
                    >
                      <td className={`${TD} text-[var(--ink)]`}>
                        <div className="flex items-center gap-2.5">
                          <span
                            className="inline-block h-2.5 w-2.5 shrink-0 rounded-[var(--r-xs)]"
                            style={{ backgroundColor: BAR_COLORS[index % BAR_COLORS.length] }}
                            aria-hidden
                          />
                          <div className="min-w-0">
                            <span className="block truncate font-mono font-semibold text-[var(--ink)]" title={row.model}>
                              {row.model}
                            </span>
                            <span className="block text-label text-[var(--ink-3)]">
                              {t(row.runCount === 1 ? "usage.byModel.rowOne" : "usage.byModel.row", {
                                runs: row.runCount,
                                input: tokenLabel(row.inputTokens),
                                output: tokenLabel(row.outputTokens),
                              })}
                            </span>
                          </div>
                        </div>
                      </td>
                      <td className={TD_NUM}>{tokenLabel(row.runCount)}</td>
                      <td className={TD_NUM}>{tokenLabel(row.inputTokens)}</td>
                      <td className={TD_NUM}>{tokenLabel(row.outputTokens)}</td>
                      <td className={`${TD_NUM} font-semibold text-[var(--ink)]`}>
                        {t("usage.byModel.total", { tokens: tokenLabel(rowTotal) })}
                      </td>
                      <td className={TD_NUM}>{share}%</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <p className="mt-4 text-label text-[var(--ink-3)]">{t("usage.footer", { productName, gatewayName })}</p>
    </main>
  );
}
