import type { HTMLAttributes, MouseEventHandler, ReactNode } from "react";
import { cx } from "./cx";

export type ListProps = HTMLAttributes<HTMLUListElement>;

/** A list of rows. Inside a `Card` it is a boxed list; rows are divided by a hairline. */
export function List({ className, ...rest }: ListProps) {
  return <ul data-ui="list" className={cx(className)} {...rest} />;
}

export type ListRowProps = Omit<HTMLAttributes<HTMLLIElement>, "title" | "onSelect"> & {
  /** Avatar or icon tile. */
  lead?: ReactNode;
  title: ReactNode;
  sub?: ReactNode;
  /** Right-hand meta: time, count, a badge. */
  meta?: ReactNode;
  /** Ghost icon buttons; shown on hover and focus, always on touch. */
  actions?: ReactNode;
  /** Makes the row open something: the row's main area becomes one link. */
  href?: string;
  /** Makes the row do something: the row's main area becomes one button. */
  onSelect?: MouseEventHandler<HTMLButtonElement>;
  /** Marks the current row (`aria-current`). */
  current?: boolean;
};

/**
 * One row, 56px minimum: lead, title and sub line, meta, hover actions. A row that opens something is
 * one link or button covering lead, text and meta; the actions stay separate controls beside it.
 */
export function ListRow({
  lead,
  title,
  sub,
  meta,
  actions,
  href,
  onSelect,
  current,
  className,
  ...rest
}: ListRowProps) {
  const body = (
    <>
      {lead ? <span data-ui="list-row-lead">{lead}</span> : null}
      <span data-ui="list-row-main">
        <span data-ui="list-row-title">{title}</span>
        {sub ? <span data-ui="list-row-sub">{sub}</span> : null}
      </span>
      {meta ? <span data-ui="list-row-meta">{meta}</span> : null}
    </>
  );
  const interactive = href !== undefined || onSelect !== undefined;
  return (
    <li data-ui="list-row" data-interactive={interactive ? "" : undefined} className={cx(className)} {...rest}>
      {href !== undefined ? (
        <a data-ui="list-row-hit" href={href} aria-current={current ? "page" : undefined}>
          {body}
        </a>
      ) : onSelect ? (
        <button type="button" data-ui="list-row-hit" onClick={onSelect} aria-current={current || undefined}>
          {body}
        </button>
      ) : (
        <span data-ui="list-row-hit">{body}</span>
      )}
      {actions ? <span data-ui="list-row-actions">{actions}</span> : null}
    </li>
  );
}
