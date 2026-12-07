import type { ComponentType, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import type { ProductMode } from "@agentforge/core/product-modes";
import { DEFAULT_PRODUCT_BRAND, type ProductBrand, WEB_LOGO_SRC } from "./product-brand";
import type { UnifiedAgentView } from "@agentforge/core";
import { defaultAgentFixture, unifiedAgentFixture } from "./unified-agent-fixtures";

type ViewProps = {
  agents: readonly UnifiedAgentView[];
  loaded: boolean;
  activeSlug: string | null;
  pathname: string;
  productName: string;
  logoSrc: string;
  bundledMark: boolean;
  footer?: ReactNode;
  collapsed?: boolean;
  onToggle?: () => void;
  onDismiss?: () => void;
};

type ShellProps = { workspaceName: string; visibleModes: ProductMode[]; children: ReactNode };

export type RailImplementation = {
  AgentRailView: ComponentType<ViewProps>;
  AgentRail: ComponentType<{ visibleModes: ProductMode[] }>;
  AppShell: ComponentType<ShellProps>;
};

const AGENTS = [
  defaultAgentFixture(),
  unifiedAgentFixture({ slug: "va-research", mode: "research" }),
  unifiedAgentFixture({ slug: "docs-agent", mode: "documents" }),
];

const noop = () => undefined;

const VIEW_BASE: ViewProps = {
  agents: AGENTS,
  loaded: true,
  activeSlug: "va-research",
  pathname: "/chat",
  productName: "Acme Desk",
  logoSrc: "",
  bundledMark: false,
  footer: <span data-testid="footer-slot" />,
  collapsed: true,
};

const WEB_BRAND: ProductBrand = { ...DEFAULT_PRODUCT_BRAND, logoSrc: WEB_LOGO_SRC };

function inRouter(path: string, node: ReactNode): string {
  return renderToStaticMarkup(<MemoryRouter initialEntries={[path]}>{node}</MemoryRouter>);
}

export function renderOpcCases(impl: RailImplementation): Record<string, string> {
  const { AgentRailView, AgentRail, AppShell } = impl;
  const page = <div data-testid="page">page</div>;
  return {
    "view-collapsed": inRouter("/chat", <AgentRailView {...VIEW_BASE} />),
    "view-collapsed-toggle": inRouter("/chat", <AgentRailView {...VIEW_BASE} onToggle={noop} />),
    "view-expanded": inRouter("/chat", <AgentRailView {...VIEW_BASE} collapsed={false} onToggle={noop} />),
    "view-drawer": inRouter(
      "/chat",
      <AgentRailView {...VIEW_BASE} collapsed={false} onToggle={noop} onDismiss={noop} />,
    ),
    "view-waiting": inRouter("/chat", <AgentRailView {...VIEW_BASE} agents={[]} loaded={false} />),
    "view-bundled-mark": inRouter(
      "/chat",
      <AgentRailView {...VIEW_BASE} productName={WEB_BRAND.productName} logoSrc={WEB_LOGO_SRC} bundledMark />,
    ),
    "rail-no-shell": inRouter("/chat", <AgentRail visibleModes={[]} />),
    "rail-opc-shell": inRouter("/chat", <AgentRail visibleModes={[]} />),
    "rail-agent-path": inRouter("/agents/agent-va-research", <AgentRail visibleModes={[]} />),
    "shell-no-shell": inRouter(
      "/chat",
      <AppShell workspaceName="Desk" visibleModes={[]}>
        {page}
      </AppShell>,
    ),
    "shell-opc-shell": inRouter(
      "/chat",
      <AppShell workspaceName="Desk" visibleModes={[]}>
        {page}
      </AppShell>,
    ),
  };
}
