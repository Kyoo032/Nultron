import type { HTMLAttributes } from "react";
import { cx, flag } from "./cx";

export type BadgeTone = "neutral" | "accent" | "ok" | "warn" | "danger" | "info";

export type BadgeProps = HTMLAttributes<HTMLSpanElement> & {
  tone?: BadgeTone;
  dot?: boolean;
  live?: boolean;
  size?: "sm" | "md";
};

export function Badge({ tone = "neutral", dot, live, size = "md", className, children, ...rest }: BadgeProps) {
  return (
    <span
      data-ui="badge"
      data-tone={tone}
      data-size={size}
      data-busy={flag(live)}
      className={cx(className)}
      {...rest}
    >
      {dot || live ? <i data-ui="badge-dot" aria-hidden="true" /> : null}
      {children}
    </span>
  );
}
