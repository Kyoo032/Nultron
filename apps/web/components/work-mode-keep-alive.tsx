import { createContext, useContext, useState, type ComponentType, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { productModeLabel, type ProductMode } from "@agentforge/core/product-modes";
import { ChatPage } from "@/src/pages/chat-page";
import { DocumentsStudio } from "@/components/documents-studio";
import { ResearchStudio } from "@/components/research-studio";
import { FinanceStudio } from "@/components/finance-studio";
import { DataStudio } from "@/components/data-studio";
import { MarketStudio } from "@/components/market-studio";
import { ImagesStudio } from "@/components/images-studio";
import { VideosStudio } from "@/components/videos-studio";
import { MusicStudio } from "@/components/music-studio";
import { EditStudio } from "@/components/edit-studio";
import { PresentationsStudio } from "@/components/presentations-studio";
import { EducationStudio } from "@/components/education-studio";
import { LegalStudio } from "@/components/legal-studio";
import { MeetingStudio } from "@/components/meeting-studio";
import { ModeIcon } from "@/components/mode-icons";
import { apiFetch } from "@/lib/api-client";
import { t } from "@/lib/i18n";
import { Link, useRouter } from "@/lib/nav";
import { notifyUnifiedAgentsChanged } from "@/lib/unified-agents";
import { labeled } from "@/lib/ui-copy";
import { useWorkspaceScope } from "@/lib/workspace-scope";
import { deskPaneClass, deskPaneInnerClass, FILL_DESK_PATHS } from "@/components/desk-pane";
import { BOOT_DESK_KEY, nextDeskKey, type DeskKey } from "@/lib/desk-pane-key";

const WORK_MODE_COMPONENTS: Record<string, ComponentType> = {
  "/chat": ChatPage,
  "/documents": DocumentsStudio,
  "/research": ResearchStudio,
  "/finance": FinanceStudio,
  "/data": DataStudio,
  "/market": MarketStudio,
  "/images": ImagesStudio,
  "/videos": VideosStudio,
  "/music": MusicStudio,
  "/edit": EditStudio,
  "/presentations": PresentationsStudio,
  "/education": EducationStudio,
  "/legal": LegalStudio,
  "/meeting": MeetingStudio,
};

const WORK_MODE_PATH_TO_ID: Record<string, ProductMode> = {
  "/chat": "chat",
  "/documents": "documents",
  "/research": "research",
  "/finance": "finance",
  "/data": "data",
  "/market": "market",
  "/images": "images",
  "/videos": "videos",
  "/music": "music",
  "/edit": "edit",
  "/presentations": "presentations",
  "/education": "education",
  "/legal": "legal",
  "/meeting": "meeting",
};

const WORK_MODE_PATHS = Object.keys(WORK_MODE_COMPONENTS);

export type WorkModeGateValue = {
  visibleModes: ProductMode[] | null;
  settled: boolean;
  canAdminister: boolean;
};

const DEFAULT_GATE: WorkModeGateValue = {
  visibleModes: null,
  settled: true,
  canAdminister: true,
};

const WorkModeGateContext = createContext<WorkModeGateValue>(DEFAULT_GATE);

export function WorkModeGateProvider({
  visibleModes,
  settled,
  canAdminister,
  children,
}: {
  visibleModes: ProductMode[];
  settled: boolean;
  canAdminister: boolean;
  children: ReactNode;
}) {
  return (
    <WorkModeGateContext.Provider value={{ visibleModes, settled, canAdminister }}>
      {children}
    </WorkModeGateContext.Provider>
  );
}

/** Shown when someone deep-links a valid built-in mode that is not active on the current desk. */
export function NotOnDeskCard({ mode, canAdminister }: { mode: Exclude<ProductMode, "chat">; canAdminister: boolean }) {
  const router = useRouter();
  const [activating, setActivating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const name = labeled(`agents.name.${mode}`, productModeLabel(mode));
  const tagline = labeled(`agents.tagline.${mode}`, "");

  async function onActivate() {
    if (activating || !canAdminister) {
      return;
    }
    setActivating(true);
    setError(null);
    try {
      const response = await apiFetch("/api/v1/team/hire", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ modes: [mode], bots: [] }),
      });
      if (!response.ok) {
        const data = (await response.json().catch(() => ({}))) as { error?: { message?: string } };
        setError(data.error?.message || t("agents.notOnDesk.error"));
        return;
      }
      notifyUnifiedAgentsChanged();
      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event("agentforge-shell-refresh"));
      }
      router.refresh();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : t("agents.notOnDesk.error"));
    } finally {
      setActivating(false);
    }
  }

  return (
    <div className={deskPaneClass(false)}>
      <div className={deskPaneInnerClass(false)}>
        <main className="mx-auto max-w-lg py-16" data-testid="mode-not-on-desk" data-mode={mode}>
          <section className="rounded-2xl border border-[var(--line)] bg-[var(--surface)] p-6 shadow-sm">
            <div className="flex items-start gap-3">
              <span
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[var(--line)] bg-[var(--accent-soft)] text-[var(--accent-ink)]"
                aria-hidden="true"
              >
                <ModeIcon name={mode} size={20} strokeWidth={1.75} />
              </span>
              <div className="min-w-0 flex-1">
                <h1 className="text-base font-semibold text-[var(--text)]">
                  {t("agents.notOnDesk.title", { name })}
                </h1>
                <p className="mt-1.5 text-sm text-[var(--text-2)]">{t("agents.notOnDesk.body", { name })}</p>
                {tagline ? <p className="mt-2 text-xs text-[var(--text-3)]">{tagline}</p> : null}
              </div>
            </div>

            {error ? (
              <p
                className="mt-4 rounded-lg border border-[var(--line)] bg-[var(--surface)] px-3 py-2 text-xs text-[var(--danger)]"
                role="alert"
                data-testid="mode-not-on-desk-error"
              >
                {error}
              </p>
            ) : null}

            {!canAdminister ? (
              <p className="mt-4 text-xs text-[var(--text-3)]" data-testid="mode-not-on-desk-admin-only">
                {t("agents.notOnDesk.adminOnly")}
              </p>
            ) : null}

            <div className="mt-5 flex flex-wrap items-center gap-2">
              {canAdminister ? (
                <button
                  type="button"
                  className="btn btn-primary h-9 rounded-pill px-4 text-sm"
                  disabled={activating}
                  onClick={() => void onActivate()}
                  data-testid="mode-not-on-desk-activate"
                >
                  {activating ? t("agents.notOnDesk.activating") : t("agents.notOnDesk.activate")}
                </button>
              ) : null}
              <Link
                href="/agents"
                className="btn h-9 rounded-pill px-4 text-sm"
                data-testid="mode-not-on-desk-agents"
              >
                {t("agents.notOnDesk.openAgents")}
              </Link>
              <Link
                href={`/dashboard/${mode}`}
                className="btn h-9 rounded-pill px-4 text-sm"
                data-testid="mode-not-on-desk-dashboard"
              >
                {t("agents.notOnDesk.openDashboard")}
              </Link>
            </div>
          </section>
        </main>
      </div>
    </div>
  );
}

/**
 * Keep visited work-mode pages mounted (hidden when inactive) so in-flight
 * UI/SSE state survives rail switches. No product session cap.
 *
 * Hidden modes (not in `visibleModes`) are never mounted and never fire studio
 * API calls; once the desk's mode list has settled from the host, visiting one
 * renders `NotOnDeskCard` instead of silently bouncing to `/chat`.
 */
export function WorkModeKeepAlive(props: Partial<WorkModeGateValue> = {}) {
  const { id } = useWorkspaceScope();
  const contextGate = useContext(WorkModeGateContext);
  const visibleModes = props.visibleModes !== undefined ? props.visibleModes : contextGate.visibleModes;
  const settled = props.settled !== undefined ? props.settled : contextGate.settled;
  const canAdminister = props.canAdminister !== undefined ? props.canAdminister : contextGate.canAdminister;
  const [desk, setDesk] = useState<DeskKey>(BOOT_DESK_KEY);
  const next = nextDeskKey(desk, id);
  if (next !== desk) {
    setDesk(next);
  }
  return <WorkModePanes key={next.key} visibleModes={visibleModes} settled={settled} canAdminister={canAdminister} />;
}

function isModeAllowed(path: string, visibleModes: ProductMode[] | null): boolean {
  const mode = WORK_MODE_PATH_TO_ID[path];
  if (!mode) {
    return false;
  }
  if (mode === "chat" || visibleModes === null) {
    return true;
  }
  return visibleModes.includes(mode);
}

function WorkModePanes({ visibleModes, settled, canAdminister }: WorkModeGateValue) {
  const { pathname } = useLocation();
  const currentMode = WORK_MODE_PATH_TO_ID[pathname] ?? null;
  const currentAllowed = WORK_MODE_PATHS.includes(pathname) && isModeAllowed(pathname, visibleModes);
  const [visited, setVisited] = useState<string[]>(() => (currentAllowed ? [pathname] : []));

  let shown = visited.filter((path) => isModeAllowed(path, visibleModes));
  if (currentAllowed && !shown.includes(pathname)) {
    shown = [...shown, pathname];
    setVisited(shown);
  } else if (shown.length !== visited.length) {
    setVisited(shown);
  }

  const showNotOnDesk =
    currentMode !== null && currentMode !== "chat" && visibleModes !== null && settled && !visibleModes.includes(currentMode);

  return (
    <>
      {shown.map((path) => {
        const Page = WORK_MODE_COMPONENTS[path];
        if (!Page) {
          return null;
        }
        const active = pathname === path;
        const fill = FILL_DESK_PATHS.has(path);
        return (
          <div key={path} hidden={!active} className={active ? deskPaneClass(fill) : "hidden"} aria-hidden={!active}>
            <div className={deskPaneInnerClass(fill)}>
              <Page />
            </div>
          </div>
        );
      })}
      {showNotOnDesk ? <NotOnDeskCard mode={currentMode} canAdminister={canAdminister} /> : null}
    </>
  );
}
