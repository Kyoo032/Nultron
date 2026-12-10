import type { HTMLAttributes, MouseEventHandler, ReactNode } from "react";
import { cx } from "./cx";

export type ListProps = HTMLAttributes<HTMLUListElement>;

export function List({ className, ...rest }: ListProps) {
  return <ul data-ui="list" className={cx(className)} {...rest} />;
}

export type ListRowProps = Omit<HTMLAttributes<HTMLLIElement>, "title" | "onSelect"> & {
  lead?: ReactNode;
  title: ReactNode;
  sub?: ReactNode;
  meta?: ReactNode;
  actions?: ReactNode;
  href?: string;
  onSelect?: MouseEventHandler<HTMLButtonElement>;
  current?: boolean;
};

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
