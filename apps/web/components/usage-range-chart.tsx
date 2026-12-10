"use client";

import { BAR_COLORS, tokenLabel, totalTokens, type RangeUsage } from "./usage-panel";
import { t } from "@/lib/i18n";

type Props = {
  buckets: RangeUsage["buckets"];
  productName?: string;
  minKeep?: number;
};

const CHART_W = 640;
const CHART_H = 220;
const PAD_L = 46;
const PAD_R = 10;
const PAD_T = 14;
const PAD_B = 32;

export function trimLeadingEmptyBuckets<T extends { models: unknown[] }>(buckets: T[], minKeep: number): T[] {
  if (buckets.length <= minKeep) {
    return buckets;
  }
  let first = 0;
  while (first < buckets.length - minKeep) {
    const bucket = buckets[first];
    if (!bucket || bucket.models.length > 0) {
      break;
    }
    first += 1;
  }
  return buckets.slice(first);
}

/** Compact axis label for a token count: 0, 950, 12K, 3.4M. Never money (DFIND-230). */
export function axisTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) {
    return "0";
  }
  return new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(value);
}

/** Hand-rolled stacked bars of tokens by bucket × model. No chart library. */
export function UsageRangeChart({ buckets, productName = "Nultron", minKeep = 7 }: Props) {
  const visible = trimLeadingEmptyBuckets(buckets, minKeep);
  // Two different empty states (Devin Review on #314): no runs at all, versus runs the gateway
  // reported with zero tokens — a voice reply can record a run whose usage report carries no
  // counts. The desk summary still counts that run, so the chart must not say none happened.
  const hasRuns = visible.some((bucket) => bucket.models.length > 0);
  if (visible.length === 0 || !hasRuns) {
    return (
      <p className="py-6 text-center text-control text-[var(--ink-2)]" data-testid="usage-range-empty">
        {t("usage.chart.empty", { productName })}
      </p>
    );
  }
  const hasTokens = visible.some((bucket) => bucket.models.some((row) => totalTokens(row) > 0));
  if (!hasTokens) {
    return (
      <p className="py-6 text-center text-control text-[var(--ink-2)]" data-testid="usage-range-empty">
        {t("usage.chart.noTokens", { productName })}
      </p>
    );
  }

  const modelOrder: string[] = [];
  for (const bucket of visible) {
    for (const row of bucket.models) {
      if (!modelOrder.includes(row.model)) {
        modelOrder.push(row.model);
      }
    }
  }

  const bucketTotal = (bucket: (typeof visible)[number]) =>
    bucket.models.reduce((sum, row) => sum + totalTokens(row), 0);
  const maxTokens = visible.reduce((max, bucket) => Math.max(max, bucketTotal(bucket)), 0);
  const plotW = CHART_W - PAD_L - PAD_R;
  const plotH = CHART_H - PAD_T - PAD_B;
  const gap = visible.length > 10 ? 6 : 10;
  const barW = Math.max(10, (plotW - gap * (visible.length - 1)) / visible.length);
  const ticks = [maxTokens, maxTokens / 2, 0];
  const labelEvery = visible.length > 8 ? 2 : 1;

  return (
    <div className="overflow-x-auto" data-testid="usage-range-chart">
      <svg
        viewBox={`0 0 ${CHART_W} ${CHART_H}`}
        className="h-auto w-full text-[var(--ink)]"
        role="img"
        aria-label={t("usage.chart.aria")}
      >
        {ticks.map((tick) => {
          const y = PAD_T + (maxTokens > 0 ? (1 - tick / maxTokens) * plotH : plotH);
          return (
            <g key={`tick-${tick}`}>
              <line x1={PAD_L} x2={CHART_W - PAD_R} y1={y} y2={y} stroke="var(--line)" strokeWidth="1" />
              <text
                x={PAD_L - 8}
                y={y + 4}
                textAnchor="end"
                fill="var(--ink-3)"
                style={{ fontSize: 13, fontFamily: "var(--mono)" }}
              >
                {axisTokens(tick)}
              </text>
            </g>
          );
        })}
        {visible.map((bucket, i) => {
          const x = PAD_L + i * (barW + gap);
          let y = PAD_T + plotH;
          const segments = modelOrder
            .map((model) => {
              const row = bucket.models.find((item) => item.model === model);
              return { model, tokens: totalTokens(row) };
            })
            .filter((seg) => seg.tokens > 0);
          const showLabel = i === visible.length - 1 || i % labelEvery === 0;

          return (
            <g key={bucket.key}>
              <line
                x1={x + barW / 2}
                x2={x + barW / 2}
                y1={PAD_T + plotH}
                y2={PAD_T + plotH + 4}
                stroke="var(--line-strong)"
              />
              {segments.map((seg, segIndex) => {
                const h = maxTokens > 0 ? (seg.tokens / maxTokens) * plotH : 0;
                y -= h;
                const colorIndex = modelOrder.indexOf(seg.model);
                const isTop = segIndex === segments.length - 1;
                return (
                  <rect
                    key={seg.model}
                    x={x}
                    y={y}
                    width={barW}
                    height={Math.max(h, 0)}
                    rx={isTop && h >= 6 ? 4 : 0}
                    fill={BAR_COLORS[colorIndex % BAR_COLORS.length]}
                  >
                    <title>
                      {t("usage.chart.barTitle", {
                        label: bucket.label,
                        model: seg.model,
                        tokens: tokenLabel(seg.tokens),
                      })}
                    </title>
                  </rect>
                );
              })}
              {showLabel ? (
                <text
                  x={x + barW / 2}
                  y={CHART_H - 8}
                  textAnchor="middle"
                  fill="var(--ink-3)"
                  style={{ fontSize: 13, fontFamily: "var(--font)" }}
                >
                  {bucket.label}
                </text>
              ) : null}
            </g>
          );
        })}
      </svg>
      {modelOrder.length > 0 ? (
        <ul className="mt-4 flex flex-wrap gap-x-4 gap-y-1.5 text-label text-[var(--ink-2)]">
          {modelOrder.map((model, index) => (
            <li key={model} className="flex items-center gap-2">
              <span
                className="inline-block h-2.5 w-2.5 shrink-0 rounded-[var(--r-xs)]"
                style={{ backgroundColor: BAR_COLORS[index % BAR_COLORS.length] }}
                aria-hidden
              />
              <span className="truncate font-mono" title={model}>
                {model}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
