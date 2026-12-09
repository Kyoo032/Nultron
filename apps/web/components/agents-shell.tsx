"use client";

import type { ReactNode } from "react";
import { TabHeader } from "@/components/shell/tab-header";
import { t } from "@/lib/i18n";
import { usePathname } from "@/lib/nav";

export type AgentsTab = {
  readonly id: "agents";
  readonly href: string;
  readonly labelKey: string;
  readonly testId: string;
};

export const AGENTS_TABS: readonly AgentsTab[] = [
  { id: "agents", href: "/agents", labelKey: "agents.tabs.agents", testId: "agents-tab-agents" },
];

export const AGENTS_HUB_PATHS: readonly string[] = ["/agents"];

/** True when `pathname` belongs to the unified Agents hub, including its legacy redirects. */
export function isAgentsHubPath(pathname: string): boolean {
  return ["/agents", "/workspaces", "/team"].some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

export function AgentsShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();

  return (
    <div className="flex min-h-full w-full flex-col text-[var(--ink)]" data-testid="agents-shell">
      <TabHeader
        title={t("rail.agents")}
        pathname={pathname}
        tabsAriaLabel={t("agents.tabs.aria")}
        tabsTestId="agents-tabs"
        tabs={AGENTS_TABS.map((tab) => ({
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
