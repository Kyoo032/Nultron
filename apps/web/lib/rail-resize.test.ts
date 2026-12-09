/**
 * Shared panel resize handle and width clamp contracts, plus the v3 fixed dual-state rail tokens
 * (`--rail-x: 272px` expanded, `--rail-c: 72px` collapsed) after `AppRail` retirement.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import en from "../locales/en/rail.json";
import id from "../locales/id/rail.json";
import { clampPanelWidth, RAIL_WIDTH, RAIL_WIDTH_KEY } from "./panel-width";

const web = join(dirname(fileURLToPath(import.meta.url)), "..");

function source(relative: string): string {
  return readFileSync(join(web, relative), "utf8");
}

const agentRailCss = source("components/agent-rail.css");
const handle = source("components/panel-resize-handle.tsx");
const specialists = source("components/rail-submenu.tsx");

describe("panel resize handle contract", () => {
  it("keeps the localized resize label in both catalogs", () => {
    expect(en.resize.length).toBeGreaterThan(0);
    expect(id.resize.length).toBeGreaterThan(0);
    expect(id.resize).not.toBe(en.resize);
  });

  it("is an 8px strip on the edge, above any scrollbar, with a 2px lit line", () => {
    expect(handle).toContain("absolute inset-y-0 right-0");
    expect(handle).toContain("z-10");
    expect(handle).toContain("w-2 cursor-col-resize");
    expect(handle).toContain("w-0.5 -translate-x-1/2");
    expect(handle).not.toContain("w-1.5 cursor-col-resize");
  });

  it("shows itself with --accent on hover, focus and drag", () => {
    expect(handle).toContain("group-hover:bg-[color-mix(in_srgb,var(--accent)_70%,transparent)]");
    expect(handle).toContain("group-focus-visible:bg-[var(--accent)]");
    expect(handle).toContain('data-dragging={dragging ? "true" : "false"}');
    expect(handle).toContain('const LINE_LIT = "bg-[var(--accent)]"');
  });

  it("keeps the separator semantics and the keyboard resize", () => {
    expect(handle).toContain('role="separator"');
    expect(handle).toContain('aria-orientation="vertical"');
    expect(handle).toContain("aria-valuenow={Math.round(width)}");
    expect(handle).toContain("tabIndex={0}");
    expect(handle).toContain('if (event.key === "ArrowLeft")');
    expect(handle).toContain('if (event.key === "ArrowRight")');
  });
});

describe("v3 dual-state rail widths and scroll helpers", () => {
  it("drives expanded and collapsed rail widths from the v3 tokens", () => {
    expect(agentRailCss).toContain("width: var(--rail-x);");
    expect(agentRailCss).toContain("width: var(--rail-c);");
  });

  it("parks the specialist sub-list's scrollbar inside the branch", () => {
    expect(specialists).toContain("mr-1 overflow-y-auto");
    expect(specialists).not.toContain("linear-gradient");
  });

  it("keeps the shared panel-width clamp helpers intact", () => {
    expect(RAIL_WIDTH_KEY).toBe("agentforge-rail-width");
    expect(RAIL_WIDTH.min).toBe(168);
    expect(RAIL_WIDTH.default).toBe(232);
    expect(RAIL_WIDTH.collapsed).toBe(68);
    expect(clampPanelWidth(RAIL_WIDTH.min - 40, RAIL_WIDTH.min, RAIL_WIDTH.max)).toBe(RAIL_WIDTH.min);
    expect(clampPanelWidth(RAIL_WIDTH.max + 40, RAIL_WIDTH.min, RAIL_WIDTH.max)).toBe(RAIL_WIDTH.max);
    expect(specialists).toContain('<span className="truncate">{row.label}</span>');
  });
});
