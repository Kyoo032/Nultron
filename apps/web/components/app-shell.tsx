import type { ReactNode } from "react";
import type { ProductMode } from "@agentforge/core/product-modes";
import { AgentRail } from "@/components/agent-rail";
import { DeskBackdrop } from "@/components/desk-backdrop";
import { DeskBuddyReactions } from "@/components/desk-buddy-reactions";
import { ModeRedirect } from "@/components/mode-redirect";
import { WorkModeGateProvider } from "@/components/work-mode-keep-alive";
import { useMayDeleteDesk } from "@/lib/desk-delete-access";
import { modeRedirectAllowed, type ShellModesSource } from "@/lib/shell-modes";

type Props = {
  workspaceName: string;
  visibleModes: ProductMode[];
  /** Where `visibleModes` came from (`lib/shell-modes.ts`); the host's answer is the default. */
  modesSource?: ShellModesSource;
  children: ReactNode;
};

export function productMonogram(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) {
    return "A";
  }
  const parts = trimmed.split(/\s+/);
  if (parts.length >= 2) {
    return `${parts[0]?.[0] ?? ""}${parts[1]?.[0] ?? ""}`.toUpperCase();
  }
  return trimmed.slice(0, 1).toUpperCase();
}

export function AppShell({ workspaceName, visibleModes, modesSource = "host", children }: Props) {
  const settled = modeRedirectAllowed(modesSource);
  const canAdminister = useMayDeleteDesk();
  return (
    <div className="flex h-full min-h-0 overflow-hidden bg-[var(--surface)] text-[var(--ink)]" data-ui="app-shell">
      {/* A remembered or unknown list is only good for the first frame: nobody is redirected on it. */}
      <ModeRedirect visibleModes={visibleModes} settled={modeRedirectAllowed(modesSource)} />
      <AgentRail workspaceName={workspaceName} visibleModes={visibleModes} modesSource={modesSource} />
      {/* Draws nothing and keeps shell-level reactions wired. */}
      <DeskBuddyReactions />
      <div
        className="desk-canvas app-shell-pane flex min-h-0 min-w-0 flex-1 flex-col overflow-clip"
        data-testid="app-main-panel"
      >
        <DeskBackdrop />
        {/* Not a scroller, and not keyed on the route. Each desk page owns one
            scrollport (`DeskPane`). Keying this slot remounted every page on
            navigation, which dropped scroll position and the kept-alive modes. */}
        <div className="relative min-h-0 flex-1 overflow-hidden">
          <WorkModeGateProvider visibleModes={visibleModes} settled={settled} canAdminister={canAdminister}>
            {children}
          </WorkModeGateProvider>
        </div>
      </div>
    </div>
  );
}
