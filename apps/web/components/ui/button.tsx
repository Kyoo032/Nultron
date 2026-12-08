import { type ButtonHTMLAttributes, forwardRef } from "react";
import { cx, flag } from "./cx";

export type ButtonVariant = "primary" | "secondary" | "ghost";
export type ButtonSize = "sm" | "md" | "lg";

/**
 * Destructive actions are a secondary or ghost button in the danger tone, always behind a confirm.
 * The primary button has no tone: it is the one blue action of a view.
 */
type ButtonTone = { variant: "primary"; tone?: never } | { variant?: "secondary" | "ghost"; tone?: "danger" };

export type ButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "type"> &
  ButtonTone & {
    type?: "button" | "submit" | "reset";
    size?: ButtonSize;
    /** A square button holding only an icon. It still needs an `aria-label`. */
    iconOnly?: boolean;
    /** Full width. */
    block?: boolean;
    /** Work is running: a spinner replaces the label and clicks are ignored. */
    busy?: boolean;
  };

/**
 * The one button recipe: primary, secondary or ghost; sm 32, md 40, lg 48.
 * Styled by `ui.css` through `data-ui="button"`, so it never collides with the legacy `.btn` classes.
 */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = "secondary", size = "md", tone, iconOnly, block, busy, type = "button", className, onClick, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      data-ui="button"
      data-variant={variant}
      data-size={size}
      data-tone={tone}
      data-icon-only={flag(iconOnly)}
      data-block={flag(block)}
      data-busy={flag(busy)}
      aria-busy={busy || undefined}
      className={cx(className)}
      onClick={busy ? undefined : onClick}
      {...rest}
    />
  );
});
