"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { BrandMark } from "@/components/brand-mark";
import { apiFetch } from "@/lib/api-client";
import { t } from "@/lib/i18n";
import { Link, useRouter } from "@/lib/nav";
import { notifyThreadsChanged } from "@/lib/threads-events";

type Workspace = { id: string; name: string; slug: string };

type Props = {
  workspaceName: string;
  compact?: boolean;
  logoSrc?: string;
  /** The product name, so the mark is announced rather than skipped. Never a hard-coded brand. */
  logoAlt?: string;
};

export function WorkspaceSwitcher({ workspaceName, compact = false, logoSrc = "", logoAlt = "" }: Props) {
  const router = useRouter();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number; width: number } | null>(null);

  useEffect(() => {
    void apiFetch("/api/v1/workspaces")
      .then((res) => res.json())
      .then((payload) => {
        setWorkspaces(payload.workspaces ?? []);
        setCurrentId(payload.currentWorkspaceId ?? null);
      });
  }, [workspaceName]);

  useEffect(() => {
    if (!open) {
      return;
    }
    function place() {
      const el = triggerRef.current;
      if (!el) {
        return;
      }
      const rect = el.getBoundingClientRect();
      if (compact) {
        setMenuPos({ top: rect.top, left: rect.right + 6, width: 208 });
        return;
      }
      setMenuPos({ top: rect.bottom + 4, left: rect.left, width: Math.max(rect.width, 196) });
    }
    place();
    function onPointerDown(event: PointerEvent) {
      const target = event.target as Node | null;
      if (!target) {
        return;
      }
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setOpen(false);
      }
    }
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, compact]);

  async function openWorkspace(id: string) {
    await apiFetch(`/api/v1/workspaces/${id}/select`, { method: "POST" });
    // Sessions are per desk: tell every session list to reload before the route settles.
    notifyThreadsChanged();
    setOpen(false);
    router.push("/chat");
    router.refresh();
  }

  /*
   * The trigger sits on the rail (`--rail-*`), while the portalled dropdown floats over the page on
   * v3 card tokens (`--card`, `--ink`, `--wash`, `--e3`).
   */
  const triggerClass = compact
    ? "wash flex h-8 w-8 items-center justify-center rounded-control text-control font-medium text-[var(--rail-text)] hover:bg-[var(--rail-hover)]"
    : "wash flex w-full items-center gap-1 truncate rounded-control py-0 text-left text-label text-[var(--rail-text-3)] hover:text-[var(--rail-text)]";

  const menu =
    open && menuPos
      ? createPortal(
          <div
            ref={menuRef}
            className="raise fixed z-[80] rounded-card border border-[var(--line)] bg-[var(--card)] p-1.5 shadow-[var(--e3)]"
            role="listbox"
            style={{ top: menuPos.top, left: menuPos.left, width: menuPos.width }}
          >
            {workspaces.map((workspace) => (
              <button
                key={workspace.id}
                type="button"
                role="option"
                aria-selected={workspace.id === currentId}
                data-ui="menu-item"
                onClick={() => void openWorkspace(workspace.id)}
                data-testid="open-workspace"
              >
                <span data-ui="menu-item-text">
                  <span data-ui="menu-item-title">
                    {workspace.name}
                    {workspace.id === currentId ? ` · ${t("workspaces.currentSuffix")}` : ""}
                  </span>
                </span>
              </button>
            ))}
            <div data-ui="menu-sep" role="separator" />
            <Link
              href="/workspaces"
              data-ui="menu-item"
              className="text-[var(--accent-ink)]"
              data-testid="workspace-new-link"
              onClick={() => setOpen(false)}
            >
              <span data-ui="menu-item-title">{t("workspaces.newWorkspace")}</span>
            </Link>
          </div>,
          document.body,
        )
      : null;

  return (
    <div className="relative" data-testid="workspaces-switcher">
      <button
        ref={triggerRef}
        type="button"
        className={triggerClass}
        aria-expanded={open}
        aria-haspopup="listbox"
        title={workspaceName}
        aria-label={t("workspaces.deskLabel", { name: workspaceName })}
        onClick={() => {
          if (open) {
            setOpen(false);
            return;
          }
          const el = triggerRef.current;
          if (el) {
            const rect = el.getBoundingClientRect();
            if (compact) {
              setMenuPos({ top: rect.top, left: rect.right + 6, width: 208 });
            } else {
              setMenuPos({ top: rect.bottom + 4, left: rect.left, width: Math.max(rect.width, 196) });
            }
          }
          setOpen(true);
        }}
      >
        {compact ? (
          logoSrc ? (
            <img src={logoSrc} alt={logoAlt} className="h-5 w-5 object-contain" data-testid="product-logo" />
          ) : (
            <BrandMark size={24} alt={logoAlt} testId="product-logo" />
          )
        ) : (
          <span className="min-w-0 flex-1 truncate">{t("workspaces.deskLabel", { name: workspaceName })}</span>
        )}
        {compact ? null : (
          <svg
            width="14"
            height="14"
            viewBox="0 0 12 12"
            fill="none"
            aria-hidden="true"
            className="shrink-0 text-[var(--rail-accent)]"
          >
            <path
              d="M3 4.5 6 8l3-3.5"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        )}
      </button>
      {menu}
    </div>
  );
}
