import type { ReactNode } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { firstVisibleHref, SHELL_LAYOUT, WORK_PRODUCT_MODES, type ProductMode } from "@agentforge/core/product-modes";
import { HOME_WORKSPACE_NAME } from "@agentforge/core/local-owner";
import { AppShell } from "@/components/app-shell";
import { ComponentSetupSilent } from "@/components/component-setup";
import { GuideTour } from "@/components/guide-tour";
import { apiFetch } from "@/lib/api-client";
import { hydrateGuide } from "@/lib/guide-store";
import { readSettings } from "@/lib/settings-read";
import {
  browserShellModesStore,
  initialShellModes,
  readShellModesCache,
  shellModesCacheKey,
  shellModesFromHost,
  writeShellModesCache,
  type ShellModes,
} from "@/lib/shell-modes";
import { Navigate, Route, Routes, useLocation, useParams } from "react-router-dom";
import { AgentsShell } from "@/components/agents-shell";
import { DashboardPage, DashboardStudioKeepAlive, isDashboardStudioId } from "@/components/dashboard-page";
import { SettingsPage } from "@/components/settings-page";
import { SettingsShell } from "@/components/settings-shell";
import { UsersRolesPage } from "@/components/settings-users-roles";
import { UsagePage } from "@/components/usage-page";
import { VirtualAgentsPage } from "@/components/virtual-agents-page";
import { TeamPage } from "@/components/team-page";
import { WorkspacesPage } from "@/components/workspaces-page";
import { KnowledgePage } from "@/components/knowledge-page";
import { ChannelsPage } from "@/components/channels-page";
import { CustomersPage } from "@/components/customers-page";
import { ActivityLogPage } from "@/components/activity-log-page";
import { McpPage } from "@/components/mcp-page";
import { DataSourcesPage } from "@/components/data-sources-page";
import { DeskPane } from "@/components/desk-pane";
import { WorkModeKeepAlive } from "@/components/work-mode-keep-alive";
import { OnboardingScreen } from "@/components/onboarding-screen";
import { publishGate } from "@/lib/gate-state";
import {
  GATE_EVENT,
  NO_KEY_DEFERRAL,
  parseGatewayGate,
  readGateEvent,
  resolveGate,
  type GatewayGatePayload,
  type GateView,
  type KeyDeferral,
} from "@/lib/gateway-gate";
import { isHostedBuild } from "@/lib/hosted-build";
import { canOfferKeyLater, deskDeferral, recordKeyLater } from "@/lib/key-later";
import { applyLocale, freezeLocale, t } from "@/lib/i18n";
import { LocaleProvider, useLocaleEpoch } from "@/lib/locale-context";
import { useAmbientMotion } from "@/lib/use-ambient-motion";
import { resetSessionBrand, useProductBrand } from "@/lib/product-brand";
import { WorkspaceScope } from "@/lib/workspace-scope";
import { PlanBlockBoundary } from "@/components/plan-blocked-screen";
import { PricingPage } from "@/components/pricing-page";
import { SignInScreen } from "@/components/sign-in-screen";
import { AuthCallbackPage } from "@/src/pages/auth-callback-page";
import { bootView, SessionProvider, useSession, type BootView } from "@/lib/session";

export type ShellWorkspace = {
  readonly id: string;
  readonly name: string;
  readonly productModes: ProductMode[] | undefined;
};

/**
 * The desk a `GET /api/v1/workspaces` answer names, or null to leave the shell where it is.
 *
 * Every work mode is keyed on this id (`WorkModeKeepAlive`), so a different id — `null` included —
 * unmounts and remounts all of them: a live Meeting recording ends and every job pane loses its
 * in-flight state. The shell asks again on every navigation, and it used to read the body without
 * looking at the status, so a refusal (a 401 as a session lapsed, a 5xx, a proxy's error page) read
 * as "no desks" and did exactly that. Only an answer that names a desk may change it.
 */
export function shellWorkspaceFrom(ok: boolean, payload: unknown): ShellWorkspace | null {
  if (!ok || !payload || typeof payload !== "object") {
    return null;
  }
  const body = payload as { currentWorkspaceId?: unknown; workspaces?: unknown };
  const rows = (Array.isArray(body.workspaces) ? body.workspaces : []).filter(
    (row): row is { id: string; name?: unknown; productModes?: ProductMode[] } =>
      Boolean(row && typeof row === "object" && typeof (row as { id?: unknown }).id === "string"),
  );
  const current = rows.find((row) => row.id === body.currentWorkspaceId) ?? rows[0];
  if (!current) {
    return null;
  }
  return {
    id: current.id,
    name: typeof current.name === "string" && current.name ? current.name : HOME_WORKSPACE_NAME,
    productModes: current.productModes,
  };
}

function Shell({ children }: { children: ReactNode }) {
  const location = useLocation();
  const session = useSession();
  // Per tenant on the hosted app, so one account never sees another's remembered modes; one key on a
  // Personal desk, where the session has no identity.
  const modesCacheKey = shellModesCacheKey(session.identity?.tenantId);
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);
  const [workspaceName, setWorkspaceName] = useState(HOME_WORKSPACE_NAME);
  // The rail is the desk's modes and only the host says what they are, so the first frames draw what
  // this browser last saw, or, with nothing remembered, Chat and a skeleton. Never every mode: that
  // was a wrong first paint on every fresh install (`lib/shell-modes.ts`).
  const [shellModes, setShellModes] = useState<ShellModes>(() =>
    initialShellModes(readShellModesCache(modesCacheKey, browserShellModesStore())),
  );
  const visibleModes = shellModes.modes;

  const reload = useCallback(() => {
    void apiFetch("/api/v1/workspaces")
      .then(async (res) => shellWorkspaceFrom(res.ok, await res.json().catch(() => null)))
      .then((desk) => {
        if (!desk) {
          return;
        }
        const named = shellModesFromHost(desk.productModes);
        setWorkspaceId(desk.id);
        setWorkspaceName(desk.name);
        setShellModes(named);
        writeShellModesCache(modesCacheKey, named.modes, browserShellModesStore());
      })
      .catch(() => {
        // first boot before SQLite is ready
      });
  }, [modesCacheKey]);

  const lastTriggerRef = useRef<{ path: string; reload: () => void } | null>(null);

  useEffect(() => {
    if (lastTriggerRef.current?.path !== location.pathname || lastTriggerRef.current.reload !== reload) {
      lastTriggerRef.current = { path: location.pathname, reload };
      reload();
    }
  }, [reload, location.pathname]);

  useEffect(() => {
    const onRefresh = () => reload();
    window.addEventListener("agentforge-shell-refresh", onRefresh);
    return () => window.removeEventListener("agentforge-shell-refresh", onRefresh);
  }, [reload]);

  return (
    <WorkspaceScope.Provider value={{ id: workspaceId, name: workspaceName }}>
      <AppShell workspaceName={workspaceName} visibleModes={visibleModes} modesSource={shellModes.source}>
        {children}
      </AppShell>
      {/* The first-run tour. Draws nothing until first-run setup ends or Settings replays it, and
          waits for the desk to load so the rail it points at is the real one. */}
      <GuideTour visibleModes={visibleModes} ready={workspaceId !== null} />
    </WorkspaceScope.Provider>
  );
}

/**
 * Phase 9 lane C — the routes that are reachable before anybody has signed in.
 *
 * They are handled ahead of the gate rather than inside the shell's route table, because the shell
 * is exactly what a signed-out visitor may not have: `/sign-in` is where they are sent, and
 * `/auth/callback` is where the portal drops them on the way back. `/pricing` is here for a third
 * reason: prices come from an imported catalog, so it owes nothing to a session, and it is where a
 * `seat_cap_reached` refusal sends somebody who is signed out by definition.
 *
 * Checked as a set rather than routed through a nested `<Routes>`: a descendant route table under
 * `path="*"` matches on the *remaining* path, which would silently stop matching these absolute
 * paths.
 */
const PUBLIC_PATHS: ReadonlySet<string> = new Set(["/sign-in", "/auth/callback", "/pricing"]);

function normalisePath(pathname: string): string {
  return pathname.length > 1 && pathname.endsWith("/") ? pathname.replace(/\/+$/, "") : pathname;
}

function BootScreen() {
  const { productName } = useProductBrand();
  return (
    <main className="flex h-full min-h-0 items-center justify-center overflow-y-auto bg-app text-inkbase">
      <div className="flex w-[280px] flex-col items-center gap-4">
        <p className="text-sm font-medium tracking-[var(--track)] text-[var(--text)]">
          {t("common.starting", { productName })}
        </p>
        <div className="h-0.5 w-full overflow-hidden bg-[var(--line)]">
          <div className="h-full w-1/3 bg-[var(--accent)]" />
        </div>
      </div>
    </main>
  );
}

/**
 * `/sign-in`: the screen where there is a session to start, and `/chat` everywhere else.
 *
 * Off a hosted deployment this route has nothing to offer, and somebody already signed in has
 * nothing to do here either — both land back on the desk, which is exactly where the catch-all sent
 * `/sign-in` before this route existed.
 */
function SignInRoute({ view }: { view: BootView }) {
  if (view === "loading") {
    return <BootScreen />;
  }
  return view === "sign-in" ? <SignInScreen /> : <Navigate to="/chat" replace />;
}

/**
 * `/auth/callback`: only ever mounted where a sign-in can be completed. A desk that lands here
 * would otherwise POST an authorization code to a route its host does not serve.
 */
function CallbackRoute({ view, signedIn }: { view: BootView; signedIn: boolean }) {
  if (view === "loading") {
    return <BootScreen />;
  }
  return view === "sign-in" || signedIn ? <AuthCallbackPage /> : <Navigate to="/chat" replace />;
}

export function App() {
  // One switch for every looping decoration: paused while the window is hidden, blurred or idle.
  useAmbientMotion();
  return (
    <LocaleProvider>
      <SessionProvider>
        <AppRoutes />
      </SessionProvider>
    </LocaleProvider>
  );
}

/** Exported for the boot tests, which drive it against a known session and no network. */
export function AppRoutes() {
  const location = useLocation();
  const session = useSession();
  const view = bootView(session.status);
  const [gate, setGate] = useState<GateView | "loading">("loading");
  const [gateway, setGateway] = useState<GatewayGatePayload | null>(null);
  const localeEpoch = useLocaleEpoch();
  // Nultron Enterprise only: whether the host says this signed-in person chose "Add it later". Always
  // false off the hosted build, so every Personal path resolves its gate exactly as it did.
  const [keyLater, setKeyLater] = useState(false);
  const hosted = isHostedBuild();
  const canLater = canOfferKeyLater(hosted, session.status);
  // The gate listener below outlives renders; it reads the newest deferral through this.
  const deferralRef = useRef<KeyDeferral>(NO_KEY_DEFERRAL);
  // "Add it later" is recorded fire-and-forget. A settings re-read (a language change, a session refresh)
  // that lands before the host has stored it must not send the person back to the welcome they just left.
  const choseLaterRef = useRef(false);
  deferralRef.current = canLater ? { hasSession: true, later: keyLater } : NO_KEY_DEFERRAL;

  // Settings can hand the app a gate the host just reported (sign out of the
  // gateway). The host still decides; this only re-renders its answer.
  useEffect(() => {
    const onGate = (event: Event) => {
      const reported = readGateEvent(event);
      setGateway(reported);
      publishGate(reported);
      setGate(resolveGate(reported, false, undefined, deferralRef.current));
    };
    window.addEventListener(GATE_EVENT, onGate);
    return () => window.removeEventListener(GATE_EVENT, onGate);
  }, []);

  useEffect(() => {
    if (view === "sign-in") {
      resetSessionBrand();
    }
  }, [view]);

  useEffect(() => {
    if (view !== "app") {
      return;
    }
    // `fresh`: this read decides the gate, so it always asks the host. What it fetches is also what
    // Chat's key pill, usage chip and composer share a moment later (`lib/settings-read.ts`), instead
    // of each making the same round trip.
    void readSettings({ fresh: true })
      .then((answer) => {
        if (!answer.body) {
          throw new Error("settings answer was not a JSON object");
        }
        return answer.body;
      })
      .then((payload) => {
        if (localeEpoch === 0) {
          freezeLocale(payload.locale);
        } else {
          applyLocale(payload.locale);
        }
        // The host owns the decision. The renderer only renders it.
        const reported = parseGatewayGate(payload?.gateway);
        // Whether this person has already been through the first-run tour. The host keeps it beside
        // the language; the tour opens only after first-run setup, and only when this says "not yet".
        hydrateGuide(payload?.guide);
        // Hosted only: the host's record of "Add it later" for this person. Empty off the hosted
        // build and for anyone not signed in, whatever the answer carries (`deskDeferral`).
        const read = deskDeferral(hosted, session.status, payload);
        const deferral = read.hasSession && choseLaterRef.current ? { ...read, later: true } : read;
        setKeyLater(deferral.later);
        setGateway(reported);
        setGate(resolveGate(reported, false, undefined, deferral));
      })
      .catch(() => {
        if (localeEpoch === 0) {
          freezeLocale("en");
        } else {
          applyLocale("en");
        }
        setGateway(null);
        setGate("onboarding");
      });
  }, [localeEpoch, view, hosted, session.status]);

  const path = normalisePath(location.pathname);
  if (PUBLIC_PATHS.has(path)) {
    return (
      <Routes>
        <Route path="/sign-in" element={<SignInRoute view={view} />} />
        <Route
          path="/auth/callback"
          element={<CallbackRoute view={view} signedIn={session.status === "signed-in"} />}
        />
        {/* Prices are public: the catalog is imported, so this page renders in every mode and
            before anybody has signed in. It is the screen a `seat_cap_reached` or a past-due
            refusal sends people to, which they reach while signed out by definition. */}
        <Route path="/pricing" element={<PricingPage />} />
      </Routes>
    );
  }

  if (view === "loading") {
    return <BootScreen />;
  }

  // A hosted visitor with no session sees the one door they have, wherever they aimed. Rendered in
  // place rather than redirected to `/sign-in`, so a session that ends mid-use does not rewrite the
  // address bar under the person. (The portal round trip itself still lands on `/chat`: the
  // `redirect_uri` is fixed at `/auth/callback` and carries no return path — a deep link survives
  // until the button is pressed, not past it.)
  if (view === "sign-in") {
    return <SignInScreen />;
  }

  if (gate === "loading") {
    return (
      <PlanBlockBoundary>
        <BootScreen />
      </PlanBlockBoundary>
    );
  }

  if (gate === "onboarding") {
    return (
      <PlanBlockBoundary>
        <OnboardingScreen
          gateway={gateway}
          onDone={() => {
            // Go straight into Chat without auto-launching the modal tour (still replayable in Settings).
            setGate("app");
          }}
          // Enterprise only. A signed-in person on the hosted build may start without a key; nobody
          // else is handed the callback, so the Personal key step has no way out but a key.
          onLater={
            canLater
              ? () => {
                  // Remembered by the host so the welcome does not come back every load. The screen then
                  // calls onDone, so the desk opens and the tour is offered the one way it always is; the
                  // host still refuses every model call until a key works.
                  void recordKeyLater();
                  choseLaterRef.current = true;
                  setKeyLater(true);
                }
              : undefined
          }
        />
      </PlanBlockBoundary>
    );
  }

  return (
    /*
     * Phase 9 lane G's boundary. It is around everything behind a session — the desk, and the two
     * screens on the way to it — and around **nothing** a signed-out visitor can reach.
     *
     * Outside it, deliberately: `/pricing`, because that is where this very screen's "see plans"
     * button points and a boundary round it would answer the button with itself; `/sign-in` and
     * `/auth/callback`, because a paywall in front of the door is a door that cannot open.
     *
     * Inside it, also deliberately: the gateway onboarding screen. A blocked tenant must never end
     * up there (`docs/internal/web-phase5-plans-billing-decisions.md` §3(b)) — they hold no gateway
     * key, so its only exits are not theirs — and wrapping it makes that true by construction
     * rather than by the refusal happening to arrive at the right moment.
     */
    <PlanBlockBoundary>
      <Shell>
        <div className="relative h-full min-h-0 overflow-hidden">
          {/* An owner who onboarded long ago never sees the setup panel; this runs it with no UI. */}
          <ComponentSetupSilent />
          <WorkModeKeepAlive />
          <DashboardStudioKeepAlive />
          <Routes>
            <Route path="/" element={<HomeRedirect />} />
            {/* Work modes render via WorkModeKeepAlive — null here avoids double-mount. */}
            <Route path="/chat" element={null} />
            <Route path="/documents" element={null} />
            <Route path="/research" element={null} />
            <Route path="/finance" element={null} />
            <Route path="/data" element={null} />
            <Route path="/market" element={null} />
            <Route path="/images" element={null} />
            <Route path="/videos" element={null} />
            <Route path="/music" element={null} />
            <Route path="/edit" element={null} />
            <Route path="/presentations" element={null} />
            <Route path="/education" element={null} />
            <Route path="/legal" element={null} />
            <Route path="/meeting" element={null} />
            <Route
              path="/dashboard"
              element={
                <DeskPane>
                  <DashboardPage />
                </DeskPane>
              }
            />
            <Route path="/dashboard/:studio" element={<DashboardStudioRoute />} />
            <Route
              path="/settings"
              element={
                <DeskPane>
                  <SettingsShell>
                    <SettingsPage />
                  </SettingsShell>
                </DeskPane>
              }
            />
            <Route
              path="/usage"
              element={
                <DeskPane>
                  <UsagePage />
                </DeskPane>
              }
            />
            <Route
              path="/workspaces"
              element={
                <DeskPane>
                  {SHELL_LAYOUT === "chat-first" ? (
                    <AgentsShell>
                      <VirtualAgentsPage />
                    </AgentsShell>
                  ) : (
                    <WorkspacesPage />
                  )}
                </DeskPane>
              }
            />
            <Route
              path="/team"
              element={
                <DeskPane>
                  {SHELL_LAYOUT === "chat-first" ? (
                    <AgentsShell>
                      <TeamPage />
                    </AgentsShell>
                  ) : (
                    <Navigate to="/workspaces" replace />
                  )}
                </DeskPane>
              }
            />
            <Route
              path="/knowledge"
              element={
                <DeskPane>
                  <KnowledgePage />
                </DeskPane>
              }
            />
            <Route
              path="/users"
              element={
                <DeskPane>
                  <SettingsShell>
                    <UsersRolesPage />
                  </SettingsShell>
                </DeskPane>
              }
            />
            <Route
              path="/channels"
              element={
                <DeskPane>
                  <SettingsShell>
                    <ChannelsPage />
                  </SettingsShell>
                </DeskPane>
              }
            />
            <Route
              path="/customers"
              element={
                <DeskPane>
                  <SettingsShell>
                    <CustomersPage />
                  </SettingsShell>
                </DeskPane>
              }
            />
            <Route
              path="/activity"
              element={
                <DeskPane>
                  <SettingsShell>
                    <ActivityLogPage />
                  </SettingsShell>
                </DeskPane>
              }
            />
            <Route
              path="/mcp"
              element={
                <DeskPane>
                  <SettingsShell>
                    <McpPage />
                  </SettingsShell>
                </DeskPane>
              }
            />
            <Route
              path="/data-sources"
              element={
                <DeskPane>
                  <SettingsShell>
                    <DataSourcesPage />
                  </SettingsShell>
                </DeskPane>
              }
            />
            <Route path="/studio/*" element={<Navigate to="/chat" replace />} />
            <Route path="/agents/*" element={<Navigate to="/chat" replace />} />
            <Route path="/workspace" element={<Navigate to="/chat" replace />} />
            <Route path="*" element={<Navigate to="/chat" replace />} />
          </Routes>
        </div>
      </Shell>
    </PlanBlockBoundary>
  );
}

function DashboardStudioRoute() {
  const { studio } = useParams<{ studio?: string }>();
  if (isDashboardStudioId(studio)) {
    return null;
  }
  return <Navigate to="/dashboard" replace />;
}

function HomeRedirect() {
  return <Navigate to={firstVisibleHref([...WORK_PRODUCT_MODES])} replace />;
}
