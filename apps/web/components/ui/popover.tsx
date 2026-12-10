import {
  type ButtonHTMLAttributes,
  createContext,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { cx, flag } from "./cx";

export type PopoverPlacement = "below" | "below-start" | "above" | "rail" | "rail-end" | "side" | "center";
export type PopoverSize = "sm" | "md" | "lg";
export type PopoverRole = "dialog" | "menu" | "listbox";

export type PopoverTriggerProps = {
  ref: (node: HTMLElement | null) => void;
  onClick: (event: MouseEvent<HTMLElement>) => void;
  "aria-haspopup": PopoverRole;
  "aria-expanded": boolean;
  "aria-controls": string;
};

type PopoverApi = { close: (restoreFocus?: boolean) => void };

const PopoverContext = createContext<PopoverApi | null>(null);

export function usePopover(): PopoverApi | null {
  return useContext(PopoverContext);
}

let closeActive: (() => void) | null = null;

const GAP = 6;
const RAIL_GAP = 8;
const EDGE = 12;
const FOCUSABLE =
  'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';
const ITEMS = '[role="menuitem"]:not(:disabled), [role="option"]:not(:disabled)';

export type PopoverProps = {
  trigger: (props: PopoverTriggerProps) => ReactNode;
  children: ReactNode | ((api: PopoverApi) => ReactNode);
  placement?: PopoverPlacement;
  size?: PopoverSize;
  role?: PopoverRole;
  "aria-label"?: string;
  title?: ReactNode;
  closeLabel?: string;
  footer?: ReactNode;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  className?: string;
};

export function Popover({
  trigger,
  children,
  placement = "below",
  size,
  role = "dialog",
  "aria-label": ariaLabel,
  title,
  closeLabel,
  footer,
  open: controlled,
  defaultOpen = false,
  onOpenChange,
  className,
}: PopoverProps) {
  const [own, setOwn] = useState(defaultOpen);
  const open = controlled ?? own;
  const [mounted, setMounted] = useState(open);
  const [shown, setShown] = useState(false);
  const triggerRef = useRef<HTMLElement | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const baseId = useId();
  const panelId = `${baseId}-panel`;
  const titleId = `${baseId}-title`;
  const modal = placement === "side" || placement === "center";

  const setOpen = useCallback(
    (next: boolean) => {
      if (controlled === undefined) setOwn(next);
      onOpenChange?.(next);
    },
    [controlled, onOpenChange],
  );

  const close = useCallback(
    (restoreFocus = true) => {
      const panel = panelRef.current;
      const active = document.activeElement;
      if (restoreFocus && (!active || active === document.body || panel?.contains(active))) {
        triggerRef.current?.focus();
      }
      setOpen(false);
    },
    [setOpen],
  );

  const closeRef = useRef(close);
  closeRef.current = close;
  const closeFromOutside = useRef(() => closeRef.current(false)).current;

  useEffect(() => {
    if (!open) return;
    setMounted(true);
    if (closeActive && closeActive !== closeFromOutside) closeActive();
    closeActive = closeFromOutside;
    return () => {
      if (closeActive === closeFromOutside) closeActive = null;
    };
  }, [open, closeFromOutside]);

  useEffect(() => {
    if (!open || !mounted) {
      setShown(false);
      return;
    }
    const frame = requestAnimationFrame(() => setShown(true));
    return () => cancelAnimationFrame(frame);
  }, [open, mounted]);

  useLayoutEffect(() => {
    if (!open || !mounted || modal) return;
    const place = () => {
      const anchor = triggerRef.current?.getBoundingClientRect();
      const panel = panelRef.current;
      if (!anchor || !panel) return;
      const width = panel.offsetWidth;
      const height = panel.offsetHeight;
      const at: Record<Exclude<PopoverPlacement, "side" | "center">, [number, number]> = {
        below: [anchor.right - width, anchor.bottom + GAP],
        "below-start": [anchor.left, anchor.bottom + GAP],
        above: [anchor.left, anchor.top - GAP - height],
        rail: [anchor.right + RAIL_GAP, anchor.top],
        "rail-end": [anchor.right + RAIL_GAP, anchor.bottom - height],
      };
      const [x, y] = at[placement as keyof typeof at];
      const left = Math.max(EDGE, Math.min(x, window.innerWidth - width - EDGE));
      const top = Math.max(EDGE, Math.min(y, window.innerHeight - height - EDGE));
      panel.style.setProperty("--ui-pop-x", `${Math.round(left)}px`);
      panel.style.setProperty("--ui-pop-y", `${Math.round(top)}px`);
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, mounted, modal, placement]);

  useEffect(() => {
    if (!shown) return;
    const panel = panelRef.current;
    if (!panel) return;
    const target =
      panel.querySelector<HTMLElement>("[autofocus]") ??
      (role === "dialog"
        ? null
        : (panel.querySelector<HTMLElement>('[role="option"][aria-selected="true"]') ??
          panel.querySelector<HTMLElement>(ITEMS))) ??
      panel;
    target.focus();
  }, [shown, role]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      closeRef.current(true);
    };
    const onPress = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (panelRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      if (modal) return;
      closeRef.current(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPress, true);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPress, true);
    };
  }, [open, modal]);

  const onPanelKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    const panel = panelRef.current;
    if (!panel) return;
    if (role !== "dialog" && ["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      const items = [...panel.querySelectorAll<HTMLElement>(ITEMS)];
      if (items.length === 0) return;
      event.preventDefault();
      const at = items.indexOf(document.activeElement as HTMLElement);
      const next =
        event.key === "Home"
          ? 0
          : event.key === "End"
            ? items.length - 1
            : event.key === "ArrowDown"
              ? (at + 1) % items.length
              : (at - 1 + items.length) % items.length;
      items[next]?.focus();
      return;
    }
    if (modal && event.key === "Tab") {
      const focusable = [...panel.querySelectorAll<HTMLElement>(FOCUSABLE)];
      if (focusable.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    }
  };

  const api: PopoverApi = { close };
  const body = typeof children === "function" ? children(api) : children;

  const panel = (
    <>
      {modal ? (
        <div data-ui="scrim" data-open={flag(shown)} aria-hidden="true" onClick={() => closeRef.current(true)} />
      ) : null}
      <div
        ref={panelRef}
        id={panelId}
        role={role}
        aria-modal={modal && role === "dialog" ? true : undefined}
        aria-label={title ? undefined : ariaLabel}
        aria-labelledby={title ? titleId : undefined}
        tabIndex={-1}
        inert={!open}
        data-ui="popover"
        data-place={placement}
        data-size={size}
        data-open={flag(shown)}
        className={cx(className)}
        onKeyDown={onPanelKeys}
      >
        <span data-ui="sheet-grab" aria-hidden="true" />
        {title || closeLabel ? (
          <div data-ui="popover-head">
            {title ? (
              <h2 data-ui="popover-title" id={titleId}>
                {title}
              </h2>
            ) : (
              <span />
            )}
            {closeLabel ? (
              <button
                type="button"
                data-ui="button"
                data-variant="ghost"
                data-size="sm"
                data-icon-only=""
                aria-label={closeLabel}
                onClick={() => close(true)}
              >
                <svg data-ui="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                  <path d="M6 6l12 12M18 6 6 18" />
                </svg>
              </button>
            ) : null}
          </div>
        ) : null}
        <div data-ui="popover-body">{body}</div>
        {footer ? <div data-ui="popover-foot">{footer}</div> : null}
      </div>
    </>
  );

  return (
    <PopoverContext.Provider value={api}>
      {trigger({
        ref: (node) => {
          triggerRef.current = node;
        },
        onClick: () => (open ? close(true) : setOpen(true)),
        "aria-haspopup": role,
        "aria-expanded": open,
        "aria-controls": panelId,
      })}
      {mounted && typeof document !== "undefined" ? createPortal(panel, document.body) : null}
    </PopoverContext.Provider>
  );
}

export type MenuItemProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  icon?: ReactNode;
  description?: ReactNode;
  meta?: ReactNode;
  tone?: "danger";
  current?: boolean;
  keepOpen?: boolean;
};

export function MenuItem({
  icon,
  description,
  meta,
  tone,
  current,
  keepOpen,
  className,
  children,
  onClick,
  ...rest
}: MenuItemProps) {
  const popover = usePopover();
  return (
    <button
      type="button"
      role="menuitem"
      tabIndex={-1}
      data-ui="menu-item"
      data-tone={tone}
      aria-current={current ? "page" : undefined}
      className={cx(className)}
      onClick={(event) => {
        onClick?.(event);
        if (!keepOpen && !event.defaultPrevented) popover?.close(true);
      }}
      {...rest}
    >
      {icon ? (
        <span data-ui="menu-item-icon" aria-hidden="true">
          {icon}
        </span>
      ) : null}
      <span data-ui="menu-item-text">
        <span data-ui="menu-item-title">{children}</span>
        {description ? <span data-ui="menu-item-desc">{description}</span> : null}
      </span>
      {meta ? <span data-ui="menu-item-meta">{meta}</span> : null}
    </button>
  );
}

export type MenuOptionProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onSelect"> & {
  selected: boolean;
  onSelect: () => void;
  description?: ReactNode;
  keepOpen?: boolean;
};

export function MenuOption({
  selected,
  onSelect,
  description,
  keepOpen,
  className,
  children,
  ...rest
}: MenuOptionProps) {
  const popover = usePopover();
  return (
    <button
      type="button"
      role="option"
      tabIndex={-1}
      aria-selected={selected}
      data-ui="menu-item"
      data-option=""
      className={cx(className)}
      onClick={() => {
        onSelect();
        if (!keepOpen) popover?.close(true);
      }}
      {...rest}
    >
      <span data-ui="menu-item-text">
        <span data-ui="menu-item-title">{children}</span>
        {description ? <span data-ui="menu-item-desc">{description}</span> : null}
      </span>
      <svg data-ui="menu-check" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path d="m5 12 5 5 9-10" />
      </svg>
    </button>
  );
}

export function MenuSeparator() {
  return <div role="separator" data-ui="menu-sep" />;
}

export function MenuGroupLabel({ children }: { children: ReactNode }) {
  return (
    <div data-ui="menu-group" role="presentation">
      {children}
    </div>
  );
}
