import {
  type ButtonHTMLAttributes,
  createContext,
  type HTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { cx } from "./cx";

type TabsState = {
  value: string;
  select: (value: string) => void;
  baseId: string;
};

const TabsContext = createContext<TabsState | null>(null);

function useTabs(part: string): TabsState {
  const state = useContext(TabsContext);
  if (!state) throw new Error(`<${part}> must sit inside <Tabs>`);
  return state;
}

const tabId = (baseId: string, value: string) => `${baseId}-tab-${value}`;
const panelId = (baseId: string, value: string) => `${baseId}-panel-${value}`;

export type TabsProps = {
  /** Controlled value. */
  value?: string;
  /** Uncontrolled starting value. */
  defaultValue?: string;
  onValueChange?: (value: string) => void;
  children: ReactNode;
};

/** Tabs follow a page header: 44px tabs, a 2px indicator that slides, counts as pills, arrow keys. */
export function Tabs({ value, defaultValue = "", onValueChange, children }: TabsProps) {
  const [own, setOwn] = useState(defaultValue);
  const baseId = useId();
  const current = value ?? own;
  const select = useCallback(
    (next: string) => {
      if (value === undefined) setOwn(next);
      onValueChange?.(next);
    },
    [value, onValueChange],
  );
  return <TabsContext.Provider value={{ value: current, select, baseId }}>{children}</TabsContext.Provider>;
}

export type TabListProps = HTMLAttributes<HTMLDivElement> & {
  /** Names the set of tabs for assistive tech. */
  "aria-label": string;
};

export function TabList({ className, children, onKeyDown, ...rest }: TabListProps) {
  const { value } = useTabs("TabList");
  const listRef = useRef<HTMLDivElement>(null);
  const indicatorRef = useRef<HTMLSpanElement>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `value` is the trigger; the selected tab is read from the DOM
  useLayoutEffect(() => {
    const list = listRef.current;
    const indicator = indicatorRef.current;
    if (!list || !indicator) return;
    const place = () => {
      const selected = list.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
      if (!selected) {
        indicator.style.setProperty("--ui-ind-w", "0");
        return;
      }
      indicator.style.setProperty("--ui-ind-x", `${selected.offsetLeft}px`);
      indicator.style.setProperty("--ui-ind-w", String(selected.offsetWidth));
    };
    place();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(place);
    observer.observe(list);
    return () => observer.disconnect();
  }, [value]);

  const onKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    onKeyDown?.(event);
    if (event.defaultPrevented) return;
    const tabs = [...(listRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]:not(:disabled)') ?? [])];
    const at = tabs.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) return;
    const target =
      event.key === "ArrowRight"
        ? tabs[(at + 1) % tabs.length]
        : event.key === "ArrowLeft"
          ? tabs[(at - 1 + tabs.length) % tabs.length]
          : event.key === "Home"
            ? tabs[0]
            : event.key === "End"
              ? tabs[tabs.length - 1]
              : undefined;
    if (!target) return;
    event.preventDefault();
    target.focus();
    target.click();
  };

  return (
    <div ref={listRef} role="tablist" data-ui="tabs" className={cx(className)} onKeyDown={onKeys} {...rest}>
      {children}
      <span ref={indicatorRef} data-ui="tabs-indicator" aria-hidden="true" />
    </div>
  );
}

export type TabProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "value"> & {
  value: string;
  /** A count shown as a pill after the label. */
  count?: ReactNode;
};

export function Tab({ value, count, className, children, onClick, ...rest }: TabProps) {
  const { value: current, select, baseId } = useTabs("Tab");
  const selected = current === value;
  return (
    <button
      type="button"
      role="tab"
      id={tabId(baseId, value)}
      aria-selected={selected}
      // Only the shown panel is certain to be in the document (others unmount unless `keepMounted`).
      aria-controls={selected ? panelId(baseId, value) : undefined}
      tabIndex={selected ? 0 : -1}
      data-ui="tab"
      className={cx(className)}
      onClick={(event) => {
        onClick?.(event);
        if (!event.defaultPrevented) select(value);
      }}
      {...rest}
    >
      {children}
      {count !== undefined && count !== null ? <span data-ui="tab-count">{count}</span> : null}
    </button>
  );
}

export type TabPanelProps = HTMLAttributes<HTMLDivElement> & {
  value: string;
  /** Keep the panel's content mounted while another tab is shown (it is hidden, not removed). */
  keepMounted?: boolean;
};

export function TabPanel({ value, keepMounted, className, children, ...rest }: TabPanelProps) {
  const { value: current, baseId } = useTabs("TabPanel");
  const selected = current === value;
  if (!selected && !keepMounted) return null;
  return (
    <div
      role="tabpanel"
      id={panelId(baseId, value)}
      aria-labelledby={tabId(baseId, value)}
      hidden={!selected}
      tabIndex={0}
      data-ui="tab-panel"
      className={cx(className)}
      {...rest}
    >
      {children}
    </div>
  );
}
