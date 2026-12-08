import { type AnchorHTMLAttributes, forwardRef, type HTMLAttributes, type ReactNode } from "react";
import { cx, flag } from "./cx";

type CardElement = "div" | "section" | "article" | "li";

export type CardProps = HTMLAttributes<HTMLElement> & {
  as?: CardElement;
  /** Pads the whole card (20px) instead of using head / body / foot. */
  padded?: boolean;
  /** Lifts 2px and takes an accent-tinged border on hover, for a card that opens something. */
  interactive?: boolean;
};

/**
 * The one card recipe: card ground, 1px line, radius 14, resting elevation. One level deep: a card
 * inside a card must be a surface panel, not another card.
 */
export const Card = forwardRef<HTMLElement, CardProps>(function Card(
  { as: Tag = "div", padded, interactive, className, ...rest },
  ref,
) {
  return (
    <Tag
      // A union of intrinsic tags cannot share one ref type; every option is an HTMLElement.
      ref={ref as never}
      data-ui="card"
      data-padded={flag(padded)}
      data-interactive={flag(interactive)}
      className={cx(className)}
      {...rest}
    />
  );
});

export type CardLinkProps = AnchorHTMLAttributes<HTMLAnchorElement> & { padded?: boolean };

/** A whole card that is a link. With React Router, put `data-ui="card" data-interactive` on a `<Link>` instead. */
export const CardLink = forwardRef<HTMLAnchorElement, CardLinkProps>(function CardLink(
  { padded, className, ...rest },
  ref,
) {
  return (
    <a
      ref={ref}
      data-ui="card"
      data-interactive=""
      data-padded={flag(padded)}
      className={cx(className)}
      {...rest}
    />
  );
});

export type CardHeadProps = Omit<HTMLAttributes<HTMLDivElement>, "title"> & {
  title: ReactNode;
  sub?: ReactNode;
  /** Right-aligned actions (ghost or secondary buttons). */
  actions?: ReactNode;
  /** Heading level of the title; cards inside a page section are usually h3. */
  level?: 2 | 3 | 4;
};

export function CardHead({ title, sub, actions, level = 3, className, ...rest }: CardHeadProps) {
  const Heading = `h${level}` as const;
  return (
    <div data-ui="card-head" className={cx(className)} {...rest}>
      <div data-ui="card-head-text">
        <Heading data-ui="card-title">{title}</Heading>
        {sub ? <p data-ui="card-sub">{sub}</p> : null}
      </div>
      {actions ? <div data-ui="card-actions">{actions}</div> : null}
    </div>
  );
}

export type CardBodyProps = HTMLAttributes<HTMLDivElement>;

export function CardBody({ className, ...rest }: CardBodyProps) {
  return <div data-ui="card-body" className={cx(className)} {...rest} />;
}

export function CardFoot({ className, ...rest }: CardBodyProps) {
  return <div data-ui="card-foot" className={cx(className)} {...rest} />;
}
