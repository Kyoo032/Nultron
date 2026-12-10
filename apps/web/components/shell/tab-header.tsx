"use client";

import type { ReactNode } from "react";
import { Link } from "@/lib/nav";

export type TabHeaderItem = {
  readonly id: string;
  readonly href: string;
  readonly label: string;
  readonly testId: string;
  readonly count?: number;
};

export type TabHeaderProps = {
  title: string;
  description?: string;
  tabs: readonly TabHeaderItem[];
  pathname: string;
  tabsAriaLabel: string;
  tabsTestId: string;
  actions?: ReactNode;
};

/**
 * Shared sticky hub header with v3 typography, hairline divider, solid opaque surface, and horizontal route
 * tabs carrying a 2px brand-blue active indicator (`design-system.md` §5 Tabs / §6 Shell).
 */
export function TabHeader({
  title,
  description,
  tabs,
  pathname,
  tabsAriaLabel,
  tabsTestId,
  actions,
}: TabHeaderProps) {
  return (
    <header
      className="sticky top-0 z-10 border-b border-[var(--line)] bg-[var(--bg)]"
      data-ui="tab-header"
    >
      <div className="mx-auto flex w-full max-w-[var(--page-max)] flex-col gap-2 px-6 pt-5">
        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0">
            <h1 className="font-heading text-lead font-bold tracking-[var(--track-snug)] text-[var(--ink)]">{title}</h1>
            {description ? <p className="mt-1 text-control text-[var(--ink-2)]">{description}</p> : null}
          </div>
          {actions ? <div className="flex shrink-0 items-center gap-2">{actions}</div> : null}
        </div>
        <nav
          className="-mb-px flex items-center gap-1 overflow-x-auto"
          aria-label={tabsAriaLabel}
          data-testid={tabsTestId}
          data-ui="tabs-nav"
        >
          {tabs.map((tab) => {
            const active = pathname === tab.href || pathname.startsWith(`${tab.href}/`);
            return (
              <Link
                key={tab.id}
                href={tab.href}
                aria-current={active ? "page" : undefined}
                data-testid={tab.testId}
                data-ui="tab-link"
                className={
                  active
                    ? "relative inline-flex h-[44px] shrink-0 items-center gap-2 whitespace-nowrap border-b-2 border-[var(--accent)] px-3 text-control font-semibold text-[var(--ink)]"
                    : "relative inline-flex h-[44px] shrink-0 items-center gap-2 whitespace-nowrap border-b-2 border-transparent px-3 text-control font-semibold text-[var(--ink-3)] transition-colors hover:text-[var(--ink)]"
                }
              >
                <span>{tab.label}</span>
                {tab.count !== undefined ? <span data-ui="tab-count">{tab.count}</span> : null}
              </Link>
            );
          })}
        </nav>
      </div>
    </header>
  );
}
