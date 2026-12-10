"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { TabHeader } from "@/components/shell/tab-header";
import { t } from "@/lib/i18n";
import { usePathname } from "@/lib/nav";

export type SettingsTab = {
  readonly id: "general" | "users" | "channels" | "customers" | "activity" | "mcp" | "data-sources";
  readonly href: string;
  readonly labelKey: string;
  readonly testId: string;
};

export const SETTINGS_TABS: readonly SettingsTab[] = [
  { id: "general", href: "/settings", labelKey: "settings.tabs.general", testId: "settings-tab-general" },
  { id: "users", href: "/users", labelKey: "settings.tabs.users", testId: "settings-tab-users" },
  { id: "channels", href: "/channels", labelKey: "settings.tabs.channels", testId: "settings-tab-channels" },
  { id: "customers", href: "/customers", labelKey: "settings.tabs.customers", testId: "settings-tab-customers" },
  { id: "activity", href: "/activity", labelKey: "settings.tabs.activity", testId: "settings-tab-activity" },
  { id: "mcp", href: "/mcp", labelKey: "settings.tabs.mcp", testId: "settings-tab-mcp" },
  {
    id: "data-sources",
    href: "/data-sources",
    labelKey: "settings.tabs.dataSources",
    testId: "settings-tab-data-sources",
  },
];

export const SETTINGS_HUB_PATHS: readonly string[] = SETTINGS_TABS.map((tab) => tab.href);

/** True when `pathname` belongs to any section hosted inside the unified Settings hub. */
export function isSettingsHubPath(pathname: string): boolean {
  return SETTINGS_HUB_PATHS.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

export function SettingsShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    void pathname;
    const pane = rootRef.current?.closest<HTMLElement>('[data-desk-pane="scroll"]');
    if (pane) {
      pane.scrollTop = 0;
    }
  }, [pathname]);

  return (
    <div ref={rootRef} className="flex min-h-full w-full flex-col text-[var(--ink)]" data-testid="settings-shell">
      <TabHeader
        title={t("settings.title")}
        pathname={pathname}
        tabsAriaLabel={t("settings.tabs.aria")}
        tabsTestId="settings-tabs"
        tabs={SETTINGS_TABS.map((tab) => ({
          id: tab.id,
          href: tab.href,
          label: t(tab.labelKey),
          testId: tab.testId,
        }))}
      />
      <div className="min-h-0 flex-1">{children}</div>
    </div>
  );
}
