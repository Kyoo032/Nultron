import { type ButtonHTMLAttributes, forwardRef } from "react";
import { cx, flag } from "./cx";

export type ButtonVariant = "primary" | "secondary" | "ghost";
export type ButtonSize = "sm" | "md" | "lg";

type ButtonTone = { variant: "primary"; tone?: never } | { variant?: "secondary" | "ghost"; tone?: "danger" };

export type ButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "type"> &
  ButtonTone & {
    type?: "button" | "submit" | "reset";
    size?: ButtonSize;
    iconOnly?: boolean;
    block?: boolean;
    busy?: boolean;
  };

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
