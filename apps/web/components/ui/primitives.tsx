import {
  type ButtonHTMLAttributes,
  createContext,
  type HTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { cx, flag } from "./cx";

export type SegmentOption<T extends string> = { value: T; label: ReactNode; disabled?: boolean };

export type SegmentedControlProps<T extends string> = {
  "aria-label": string;
  options: readonly SegmentOption<T>[];
  value: T;
  onChange: (value: T) => void;
  size?: "sm" | "md";
  className?: string;
};

export function SegmentedControl<T extends string>({
  "aria-label": label,
  options,
  value,
  onChange,
  size = "md",
  className,
}: SegmentedControlProps<T>) {
  return (
    <span role="group" aria-label={label} data-ui="segmented" data-size={size} className={cx(className)}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={option.value === value}
          disabled={option.disabled}
          onClick={() => {
            if (option.value !== value) onChange(option.value);
          }}
        >
          {option.label}
        </button>
      ))}
    </span>
  );
}

export type SwitchProps = Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "onChange" | "checked"> & {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  label: ReactNode;
};

export function Switch({ checked, onCheckedChange, label, className, ...rest }: SwitchProps) {
  return (
    <label data-ui="switch" className={cx(className)}>
      <input
        type="checkbox"
        role="switch"
        checked={checked}
        aria-checked={checked}
        onChange={(event) => onCheckedChange(event.target.checked)}
        {...rest}
      />
      <span data-ui="switch-track" aria-hidden="true" />
      <span data-ui="switch-label">{label}</span>
    </label>
  );
}

type Tone = "warn" | "danger";

const clampPercent = (value: number, max: number) => Math.max(0, Math.min(100, max > 0 ? (value / max) * 100 : 0));

export type ProgressProps = Omit<HTMLAttributes<HTMLDivElement>, "role"> & {
  value?: number;
  max?: number;
  tone?: Tone;
  "aria-label"?: string;
};

export function Progress({ value, max = 100, tone, className, ...rest }: ProgressProps) {
  const indeterminate = value === undefined;
  const percent = indeterminate ? 0 : clampPercent(value, max);
  return (
    <div
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={max}
      aria-valuenow={indeterminate ? undefined : value}
      data-ui="progress"
      data-tone={tone}
      data-busy={flag(indeterminate)}
      className={cx(className)}
      {...rest}
    >
      <i style={indeterminate ? undefined : { width: `${percent}%` }} />
    </div>
  );
}

export type MeterPart = { id: string; value: number; label: ReactNode; detail?: ReactNode };

export type MeterProps = {
  parts: readonly MeterPart[];
  max: number;
  "aria-label": string;
  legend?: boolean;
  format?: (value: number) => ReactNode;
  className?: string;
};

export function Meter({ parts, max, "aria-label": label, legend, format = String, className }: MeterProps) {
  const total = parts.reduce((sum, part) => sum + part.value, 0);
  return (
    <div data-ui="meter-wrap" className={cx(className)}>
      <div
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={max}
        aria-valuenow={total}
        data-ui="meter"
      >
        {parts.map((part, i) => (
          <i key={part.id} data-part={i + 1} style={{ width: `${clampPercent(part.value, max)}%` }} />
        ))}
      </div>
      {legend ? (
        <dl data-ui="meter-legend">
          {parts.map((part, i) => (
            <div key={part.id}>
              <dt>
                <span data-ui="meter-swatch" data-part={i + 1} aria-hidden="true" />
                {part.label}
                {part.detail ? <small>{part.detail}</small> : null}
              </dt>
              <dd>{format(part.value)}</dd>
            </div>
          ))}
        </dl>
      ) : null}
    </div>
  );
}

const RING_R = 8;
const RING_C = 2 * Math.PI * RING_R;

export type RingProps = {
  value: number;
  "aria-label": string;
  tone?: Tone;
  size?: number;
  className?: string;
};

export function Ring({ value, "aria-label": label, tone, size = 22, className }: RingProps) {
  const percent = Math.max(0, Math.min(100, value));
  const arc = (percent / 100) * RING_C;
  return (
    <svg
      role="img"
      aria-label={label}
      viewBox="0 0 20 20"
      width={size}
      height={size}
      data-ui="ring"
      data-tone={tone}
      className={cx(className)}
    >
      <circle data-ui="ring-track" cx="10" cy="10" r={RING_R} />
      {percent > 0 ? (
        <circle
          data-ui="ring-arc"
          cx="10"
          cy="10"
          r={RING_R}
          strokeDasharray={`${arc.toFixed(2)} ${RING_C.toFixed(2)}`}
        />
      ) : null}
    </svg>
  );
}

export type ChipProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onToggle"> & {
  icon?: ReactNode;
  pressed?: boolean;
  onPressedChange?: (pressed: boolean) => void;
  onRemove?: () => void;
  removeLabel?: string;
};

export function Chip({
  icon,
  pressed,
  onPressedChange,
  onRemove,
  removeLabel,
  className,
  children,
  onClick,
  ...rest
}: ChipProps) {
  if (onRemove) {
    return (
      <span data-ui="chip" className={cx(className)}>
        {icon ? <span aria-hidden="true">{icon}</span> : null}
        <span>{children}</span>
        <button type="button" data-ui="chip-x" aria-label={removeLabel} onClick={onRemove}>
          <svg data-ui="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
            <path d="M7 7l10 10M17 7 7 17" />
          </svg>
        </button>
      </span>
    );
  }
  return (
    <button
      type="button"
      data-ui="chip"
      aria-pressed={pressed}
      className={cx(className)}
      onClick={(event) => {
        onClick?.(event);
        if (pressed !== undefined && !event.defaultPrevented) onPressedChange?.(!pressed);
      }}
      {...rest}
    >
      {icon ? <span aria-hidden="true">{icon}</span> : null}
      {children}
    </button>
  );
}

export type AvatarProps = HTMLAttributes<HTMLSpanElement> & {
  initials: string;
  size?: "sm" | "md" | "lg" | "xl";
  status?: "online" | "away" | "busy";
  ink?: boolean;
  "aria-label"?: string;
};

export function Avatar({ initials, size = "md", status, ink, className, ...rest }: AvatarProps) {
  const named = rest["aria-label"] !== undefined;
  return (
    <span
      data-ui="avatar"
      data-size={size}
      data-status={status}
      data-ink={flag(ink)}
      role={named ? "img" : undefined}
      aria-hidden={named ? undefined : true}
      className={cx(className)}
      {...rest}
    >
      {initials}
    </span>
  );
}

export function AvatarStack({ className, ...rest }: HTMLAttributes<HTMLSpanElement>) {
  return <span data-ui="avatar-stack" className={cx(className)} {...rest} />;
}

export type IconTileProps = HTMLAttributes<HTMLSpanElement> & {
  size?: "sm" | "md" | "lg";
  solid?: boolean;
};

export function IconTile({ size = "md", solid, className, ...rest }: IconTileProps) {
  return (
    <span
      data-ui="icon-tile"
      data-size={size}
      data-solid={flag(solid)}
      aria-hidden="true"
      className={cx(className)}
      {...rest}
    />
  );
}

export type PageHeaderProps = Omit<HTMLAttributes<HTMLElement>, "title"> & {
  crumbs?: ReactNode;
  crumbsLabel?: string;
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
};

export function PageHeader({ crumbs, crumbsLabel, title, description, actions, className, ...rest }: PageHeaderProps) {
  return (
    <header data-ui="page-header" className={cx(className)} {...rest}>
      {crumbs ? (
        <nav data-ui="crumbs" aria-label={crumbsLabel}>
          {crumbs}
        </nav>
      ) : null}
      <div data-ui="page-header-row">
        <div data-ui="page-header-text">
          <h1 data-ui="page-title">{title}</h1>
          {description ? <p data-ui="page-desc">{description}</p> : null}
        </div>
        {actions ? <div data-ui="page-actions">{actions}</div> : null}
      </div>
    </header>
  );
}

export type StepState = "done" | "current" | "todo";

export type StepperStep = { id: string; label: ReactNode; sub?: ReactNode; state: StepState };

export type StepperProps = {
  steps: readonly StepperStep[];
  orientation?: "horizontal" | "vertical";
  "aria-label"?: string;
  className?: string;
};

export function Stepper({ steps, orientation = "horizontal", "aria-label": label, className }: StepperProps) {
  return (
    <ol data-ui="stepper" data-orientation={orientation} aria-label={label} className={cx(className)}>
      {steps.map((step, i) => (
        <li key={step.id} data-ui="step" data-state={step.state} aria-current={step.state === "current" ? "step" : undefined}>
          <span data-ui="step-dot" aria-hidden="true">
            {step.state === "done" ? (
              <svg data-ui="icon" viewBox="0 0 24 24" focusable="false">
                <path d="m5 12 5 5 9-10" />
              </svg>
            ) : (
              i + 1
            )}
          </span>
          <span data-ui="step-text">
            <b>{step.label}</b>
            {step.sub ? <span>{step.sub}</span> : null}
          </span>
        </li>
      ))}
    </ol>
  );
}

export type EmptyStateProps = Omit<HTMLAttributes<HTMLDivElement>, "title"> & {
  art?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  level?: 2 | 3;
};

export function EmptyState({ art, title, description, actions, level = 2, className, ...rest }: EmptyStateProps) {
  const Heading = `h${level}` as const;
  return (
    <div data-ui="empty-state" className={cx(className)} {...rest}>
      {art ? <div data-ui="empty-art">{art}</div> : null}
      <Heading data-ui="empty-title">{title}</Heading>
      {description ? <p data-ui="empty-desc">{description}</p> : null}
      {actions ? <div data-ui="empty-actions">{actions}</div> : null}
    </div>
  );
}

export type SkeletonProps = HTMLAttributes<HTMLSpanElement> & {
  shape?: "block" | "text" | "circle";
  width?: number | string;
  height?: number | string;
};

export function Skeleton({ shape = "block", width, height, className, style, ...rest }: SkeletonProps) {
  return (
    <span
      data-ui="skeleton"
      data-shape={shape}
      data-busy=""
      aria-hidden="true"
      className={cx(className)}
      style={{ width, height, ...style }}
      {...rest}
    />
  );
}

export function Kbd({ className, ...rest }: HTMLAttributes<HTMLElement>) {
  return <kbd data-ui="kbd" className={cx(className)} {...rest} />;
}

export type ToastTone = "neutral" | "ok" | "warn" | "danger" | "info";

export type ToastOptions = {
  text: ReactNode;
  tone?: ToastTone;
  action?: { label: ReactNode; onClick: () => void };
  timeout?: number;
};

type ToastEntry = ToastOptions & { id: string; leaving: boolean };

type ToastApi = { show: (toast: ToastOptions) => string; dismiss: (id: string) => void };

const ToastContext = createContext<ToastApi | null>(null);

const DEFAULT_TIMEOUT = 5000;
const LEAVE_MS = 200;

export type ToastProviderProps = {
  children: ReactNode;
  label: string;
  dismissLabel: string;
};

export function ToastProvider({ children, label, dismissLabel }: ToastProviderProps) {
  const [toasts, setToasts] = useState<ToastEntry[]>([]);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const prefix = useId();
  const counter = useRef(0);

  const dismiss = useCallback((id: string) => {
    const timer = timers.current.get(id);
    if (timer) clearTimeout(timer);
    setToasts((all) => all.map((toast) => (toast.id === id ? { ...toast, leaving: true } : toast)));
    timers.current.set(
      id,
      setTimeout(() => {
        timers.current.delete(id);
        setToasts((all) => all.filter((toast) => toast.id !== id));
      }, LEAVE_MS),
    );
  }, []);

  const show = useCallback(
    (toast: ToastOptions) => {
      counter.current += 1;
      const id = `${prefix}-${counter.current}`;
      setToasts((all) => [...all, { ...toast, id, leaving: false }]);
      const timeout = toast.timeout ?? DEFAULT_TIMEOUT;
      if (timeout > 0) timers.current.set(id, setTimeout(() => dismiss(id), timeout));
      return id;
    },
    [dismiss, prefix],
  );

  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const timer of pending.values()) clearTimeout(timer);
      pending.clear();
    };
  }, []);

  const api = useMemo(() => ({ show, dismiss }), [show, dismiss]);

  return (
    <ToastContext.Provider value={api}>
      {children}
      <section data-ui="toasts" aria-label={label} aria-live="polite">
        {toasts.map((toast) => (
          <div
            key={toast.id}
            data-ui="toast"
            data-tone={toast.tone ?? "neutral"}
            data-leaving={flag(toast.leaving)}
            role={toast.tone === "danger" ? "alert" : undefined}
          >
            <svg data-ui="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              {toast.tone === "danger" || toast.tone === "warn" ? (
                <path d="M12 8v5M12 16.5v.5M12 3 2 20h20L12 3Z" />
              ) : toast.tone === "ok" ? (
                <path d="m5 12 5 5 9-10" />
              ) : (
                <path d="M12 11v6M12 7.5v.5M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z" />
              )}
            </svg>
            <span data-ui="toast-text">{toast.text}</span>
            {toast.action ? (
              <button
                type="button"
                data-ui="button"
                data-variant="ghost"
                data-size="sm"
                onClick={() => {
                  toast.action?.onClick();
                  dismiss(toast.id);
                }}
              >
                {toast.action.label}
              </button>
            ) : null}
            <button
              type="button"
              data-ui="button"
              data-variant="ghost"
              data-size="sm"
              data-icon-only=""
              aria-label={dismissLabel}
              onClick={() => dismiss(toast.id)}
            >
              <svg data-ui="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                <path d="M7 7l10 10M17 7 7 17" />
              </svg>
            </button>
          </div>
        ))}
      </section>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastApi {
  const api = useContext(ToastContext);
  if (!api) throw new Error("useToast must be used inside <ToastProvider>");
  return api;
}
