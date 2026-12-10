import type { ReactNode } from "react";
import { Card, type CardProps } from "./card";

export type StatDelta = {
  /** The change as written, e.g. "+12%". */
  value: ReactNode;
  dir: "up" | "down" | "flat";
  /** When falling is the good direction (cost, errors), pass "down". */
  good?: "up" | "down";
};

export type StatCardProps = Omit<CardProps, "children"> & {
  label: ReactNode;
  icon?: ReactNode;
  /** The figure, already formatted for the locale. */
  value: ReactNode;
  unit?: ReactNode;
  delta?: StatDelta;
  /** Text after the delta, e.g. "vs last week". */
  foot?: ReactNode;
  /** Points for a sparkline (2px accent stroke); drawn only with two or more points. */
  spark?: readonly number[];
};

const SPARK_W = 100;
const SPARK_H = 40;

/** A polyline through `points`, scaled into the sparkline's box with a pixel of headroom. */
export function sparkPath(points: readonly number[]): string {
  const min = Math.min(...points);
  const max = Math.max(...points);
  const span = max - min || 1;
  const step = points.length > 1 ? SPARK_W / (points.length - 1) : 0;
  return points
    .map((point, i) => {
      const x = i * step;
      const y = SPARK_H - 1 - ((point - min) / span) * (SPARK_H - 2);
      return `${i === 0 ? "M" : "L"}${x.toFixed(2)} ${y.toFixed(2)}`;
    })
    .join(" ");
}

/** Label, a tabular value with an optional unit, a delta, an optional sparkline. */
export function StatCard({ label, icon, value, unit, delta, foot, spark, ...rest }: StatCardProps) {
  const line = spark && spark.length > 1 ? sparkPath(spark) : null;
  return (
    <Card data-stat="" {...rest}>
      <p data-ui="stat-label">
        {icon ? <span aria-hidden="true">{icon}</span> : null}
        {label}
      </p>
      <p data-ui="stat-value">
        {value}
        {unit ? <small data-ui="stat-unit">{unit}</small> : null}
      </p>
      {delta || foot ? (
        <p data-ui="stat-foot">
          {delta ? (
            <span data-ui="stat-delta" data-dir={delta.dir} data-good={delta.good}>
              {delta.value}
            </span>
          ) : null}
          {foot}
        </p>
      ) : null}
      {line ? (
        <svg
          data-ui="stat-spark"
          viewBox={`0 0 ${SPARK_W} ${SPARK_H}`}
          preserveAspectRatio="none"
          aria-hidden="true"
          focusable="false"
        >
          <path d={line} />
        </svg>
      ) : null}
    </Card>
  );
}
