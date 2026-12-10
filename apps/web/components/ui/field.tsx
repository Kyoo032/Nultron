import {
  createContext,
  forwardRef,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
  useContext,
  useId,
} from "react";
import { cx } from "./cx";

type FieldWiring = { controlId: string; describedBy: string | undefined; invalid: boolean };

const FieldContext = createContext<FieldWiring | null>(null);

export type FieldProps = {
  label: ReactNode;
  /** One line under the control saying what goes in it. */
  hint?: ReactNode;
  /** The error under the control; its presence marks the control `aria-invalid`. */
  error?: ReactNode;
  /** The control's id, when the caller needs a fixed one. Generated otherwise. */
  htmlFor?: string;
  className?: string;
  children: ReactNode;
};

/**
 * Label above, hint below, error under the control. The `Input`, `Textarea`, `Select` or
 * `SearchInput` inside takes its id, `aria-describedby` and `aria-invalid` from here.
 */
export function Field({ label, hint, error, htmlFor, className, children }: FieldProps) {
  const generated = useId();
  const controlId = htmlFor ?? `${generated}-control`;
  const hintId = hint ? `${generated}-hint` : undefined;
  const errorId = error ? `${generated}-error` : undefined;
  const describedBy = [hintId, errorId].filter(Boolean).join(" ") || undefined;
  return (
    <div data-ui="field" className={cx(className)}>
      <label data-ui="field-label" htmlFor={controlId}>
        {label}
      </label>
      <FieldContext.Provider value={{ controlId, describedBy, invalid: Boolean(error) }}>{children}</FieldContext.Provider>
      {hint ? (
        <span data-ui="field-hint" id={hintId}>
          {hint}
        </span>
      ) : null}
      {error ? (
        <span data-ui="field-error" id={errorId}>
          {error}
        </span>
      ) : null}
    </div>
  );
}

type Wired = { id?: string; "aria-describedby"?: string; "aria-invalid"?: InputHTMLAttributes<HTMLInputElement>["aria-invalid"] };

/** The id and ARIA a control gets from its `Field`; its own props win. */
function useFieldWiring(props: Wired) {
  const field = useContext(FieldContext);
  const describedBy = [field?.describedBy, props["aria-describedby"]].filter(Boolean).join(" ") || undefined;
  return {
    id: props.id ?? field?.controlId,
    "aria-describedby": describedBy,
    "aria-invalid": props["aria-invalid"] ?? (field?.invalid ? true : undefined),
  };
}

export type InputProps = InputHTMLAttributes<HTMLInputElement>;

/** A 40px text control at 16px, so iOS does not zoom on focus. */
export const Input = forwardRef<HTMLInputElement, InputProps>(function Input({ className, ...rest }, ref) {
  const wiring = useFieldWiring(rest);
  return <input ref={ref} data-ui="input" className={cx(className)} {...rest} {...wiring} />;
});

export type TextareaProps = TextareaHTMLAttributes<HTMLTextAreaElement>;

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(function Textarea({ className, ...rest }, ref) {
  const wiring = useFieldWiring(rest);
  return <textarea ref={ref} data-ui="textarea" className={cx(className)} {...rest} {...wiring} />;
});

export type SelectProps = SelectHTMLAttributes<HTMLSelectElement>;

/** A native select in a wrapper that draws the chevron. For a picker with descriptions, use a `Popover` listbox. */
export const Select = forwardRef<HTMLSelectElement, SelectProps>(function Select({ className, ...rest }, ref) {
  const wiring = useFieldWiring(rest);
  return (
    <span data-ui="select" className={cx(className)}>
      <select ref={ref} {...rest} {...wiring} />
    </span>
  );
});

export type SearchInputProps = Omit<InputHTMLAttributes<HTMLInputElement>, "type"> & {
  /** A key hint shown at the end, such as the shortcut that focuses the box. */
  kbd?: ReactNode;
  /** Class for the wrapper. */
  className?: string;
};

/** A search box: icon, input and an optional key hint. Name it with a `Field` label or an `aria-label`. */
export const SearchInput = forwardRef<HTMLInputElement, SearchInputProps>(function SearchInput(
  { kbd, className, ...rest },
  ref,
) {
  const wiring = useFieldWiring(rest);
  return (
    <span data-ui="search" className={cx(className)}>
      <svg data-ui="search-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <circle cx="11" cy="11" r="7" />
        <path d="m20 20-3.5-3.5" />
      </svg>
      <input ref={ref} type="search" {...rest} {...wiring} />
      {kbd ? <kbd data-ui="kbd">{kbd}</kbd> : null}
    </span>
  );
});
