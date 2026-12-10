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
  registerTab: (value: string, node: HTMLButtonElement | null) => void;
  getTab: (value: string) => HTMLButtonElement | undefined;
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
  value?: string;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
  children: ReactNode;
};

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
  const tabNodesRef = useRef(new Map<string, HTMLButtonElement>());
  const registerTab = useCallback((tabValue: string, node: HTMLButtonElement | null) => {
    if (node) {
      tabNodesRef.current.set(tabValue, node);
    } else {
      tabNodesRef.current.delete(tabValue);
    }
  }, []);
  const getTab = useCallback((tabValue: string) => tabNodesRef.current.get(tabValue), []);
  return (
    <TabsContext.Provider value={{ value: current, select, baseId, registerTab, getTab }}>{children}</TabsContext.Provider>
  );
}

export type TabListProps = HTMLAttributes<HTMLDivElement> & {
  "aria-label": string;
};

export function TabList({ className, children, onKeyDown, ...rest }: TabListProps) {
  const { value, getTab } = useTabs("TabList");
  const listRef = useRef<HTMLDivElement>(null);
  const indicatorRef = useRef<HTMLSpanElement>(null);
  const placeRef = useRef<() => void>(() => {});

  const place = useCallback(() => {
    const indicator = indicatorRef.current;
    if (!indicator) return;
    const selected = getTab(value);
    if (!selected) {
      indicator.style.setProperty("--ui-ind-w", "0");
      return;
    }
    indicator.style.setProperty("--ui-ind-x", `${selected.offsetLeft}px`);
    indicator.style.setProperty("--ui-ind-w", String(selected.offsetWidth));
  }, [getTab, value]);
  placeRef.current = place;

  useLayoutEffect(() => {
    place();
  }, [place]);

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => placeRef.current());
    observer.observe(list);
    return () => observer.disconnect();
  }, []);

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
  count?: ReactNode;
};

export function Tab({ value, count, className, children, onClick, ...rest }: TabProps) {
  const { value: current, select, baseId, registerTab } = useTabs("Tab");
  const selected = current === value;
  const tabRef = useCallback(
    (node: HTMLButtonElement | null) => registerTab(value, node),
    [registerTab, value],
  );
  return (
    <button
      ref={tabRef}
      type="button"
      role="tab"
      id={tabId(baseId, value)}
      aria-selected={selected}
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
