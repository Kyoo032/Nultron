import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type FunctionComponent, createElement as h, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import config from "../tailwind.config";
import * as ui from "@/components/ui";
import { applyTheme, THEME_STORAGE_KEY } from "./theme";
import { themeBootScript } from "./theme-boot-script";

/**
 * The v3 design-system contract (docs/internal/ui-haul/v3/design-system.md, tokens.json beside it): one
 * type scale with a 13px floor, one 4px spacing scale, one radius family, one set of control heights,
 * one motion set, and primitives (`components/ui/`) that read nothing else. Phase 7 flipped the desk
 * palette tokens to the live v3 warm-paper / deep-blue palette and bound legacy aliases to them.
 */

const webRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (...parts: string[]) => readFileSync(join(webRoot, ...parts), "utf8").replace(/\r\n/g, "\n");
const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");

const globals = read("app", "globals.css");
const uiCss = stripComments(read("components", "ui", "ui.css"));

/** The body of the first top-level rule whose selector is exactly `selector`. */
function rule(css: string, selector: string): string {
  const start = css.indexOf(`\n${selector} {`);
  expect(start, `${selector} rule missing`).toBeGreaterThan(-1);
  return css.slice(start, css.indexOf("\n}", start));
}

/** The text of a block, brace-matched from the `{` after `marker`. */
function blockAfter(css: string, marker: string): string {
  const at = css.indexOf(marker);
  expect(at, `${marker} missing`).toBeGreaterThan(-1);
  const open = css.indexOf("{", at);
  let depth = 0;
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === "{") depth += 1;
    else if (css[i] === "}") {
      depth -= 1;
      if (depth === 0) return css.slice(open + 1, i);
    }
  }
  throw new Error(`${marker} is unterminated`);
}

function tokens(body: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const match of stripComments(body).matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
    out.set(match[1], match[2].trim().replace(/\s+/g, " "));
  }
  return out;
}

const root = tokens(rule(globals, ":root"));
const dark = tokens(rule(globals, ".dark"));
const phone = tokens(blockAfter(stripComments(globals), "@media (max-width: 768px)"));

/** `var(--x)` chains resolved against `scope`, for the aliases. */
function resolveVar(value: string, scope: ReadonlyMap<string, string>): string {
  return value.replace(/var\(\s*(--[\w-]+)\s*\)/g, (_, name: string) => {
    const next = scope.get(name);
    expect(next, `${name} is not defined`).toBeDefined();
    return resolveVar(next as string, scope);
  });
}

const px = (value: string) => {
  const match = /^(\d+(?:\.\d+)?)px$/.exec(value);
  expect(match, `"${value}" is not a px length`).not.toBeNull();
  return Number(match?.[1]);
};

// --- The contract, from docs/internal/ui-haul/v3/tokens.json ------------------------------------

const TYPE = {
  "--t-xs": "13px",
  "--lh-xs": "20px",
  "--t-sm": "14px",
  "--lh-sm": "22px",
  "--t-md": "16px",
  "--lh-md": "26px",
  "--t-lg": "18px",
  "--lh-lg": "28px",
  "--t-xl": "20px",
  "--lh-xl": "30px",
  "--t-2xl": "24px",
  "--lh-2xl": "32px",
  "--t-3xl": "30px",
  "--lh-3xl": "38px",
  "--t-4xl": "38px",
  "--lh-4xl": "46px",
  "--track-tight": "-0.022em",
  "--track-snug": "-0.012em",
} as const;
const TYPE_STEPS = ["xs", "sm", "md", "lg", "xl", "2xl", "3xl", "4xl"] as const;

const SPACE = { s1: 4, s2: 8, s3: 12, s4: 16, s5: 20, s6: 24, s7: 28, s8: 32, s10: 40, s12: 48, s16: 64 } as const;

const RADIUS = { "--r-xs": "6px", "--r-sm": "10px", "--r-md": "14px", "--r-lg": "20px", "--r-pill": "999px" } as const;

const CONTROLS = { "--ctl": "40px", "--ctl-sm": "32px", "--ctl-lg": "48px" } as const;

const SHELL = {
  "--rail-x": "272px",
  "--rail-c": "72px",
  "--rail-w": "var(--rail-x)",
  "--bar-h": "60px",
  "--page-max": "1200px",
  "--read-max": "780px",
  "--gutter": "32px",
} as const;

const MOTION = {
  "--dur-1": "120ms",
  "--dur-2": "200ms",
  "--dur-3": "320ms",
  "--dur-4": "520ms",
  "--ease": "cubic-bezier(0.2, 0.7, 0.2, 1)",
  "--ease-in-out": "cubic-bezier(0.65, 0, 0.35, 1)",
  "--spring": "cubic-bezier(0.34, 1.56, 0.64, 1)",
} as const;

const BRAND = {
  "--blue": "#1559ff",
  "--blue-ink": "#0a3bc4",
  "--sun": "#ffb020",
  "--coral": "#ff6a4d",
  "--mint": "#13b385",
  "--sky": "#18b6e0",
} as const;

/** v3 roles the desk did not have before: they carry the v3 value now. */
const LIGHT_ROLES = {
  "--card": "#ffffff",
  "--wash": "#e2e9f3",
  "--line-strong": "#aebcd0",
  "--ink": "#0a0f1c",
  "--ink-2": "#202a3d",
  "--ink-3": "#414e66",
  "--accent-hover": "#0f47e0",
  "--accent-ink": "#0a3bc4",
  "--on-accent": "#ffffff",
  "--bubble": "#13203f",
  "--on-bubble": "#ffffff",
  "--ok-soft": "#def4ee",
  "--ok-fill": "var(--mint)",
  "--warn-soft": "#fff4e0",
  "--warn-fill": "var(--sun)",
  "--danger-soft": "#ffeae6",
  "--danger-fill": "var(--coral)",
  "--info": "#0a6a86",
  "--info-soft": "#dff5fb",
  "--info-fill": "var(--sky)",
  "--skel": "#e3eaf4",
  "--skel-hi": "#f1f5fb",
} as const;

const DARK_ROLES = {
  "--card": "#162138",
  "--wash": "#1c2841",
  "--line-strong": "#445882",
  "--ink": "#f8faff",
  "--ink-2": "#dae2f1",
  "--ink-3": "#a8b5ce",
  "--accent-ink": "#92bbff",
  "--bubble": "#1d2c55",
  "--on-bubble": "#f3f5fa",
  "--ok-soft": "#0f3329",
  "--warn-soft": "#3a2c10",
  "--danger-soft": "#3a1f1a",
  "--info": "#5fd0f0",
  "--info-soft": "#0d2f3d",
  "--skel": "#1b2742",
  "--skel-hi": "#263559",
} as const;

/**
 * The palette tokens flipped in Phase 7 to the live v3 values (`tokens.json`) and refined in QA Round 1
 * to crisp cool slate paper (light) and widened deep slate surfaces (dark).
 * Dark `--accent-hover` is `#3468ff` (4.60:1 against `#ffffff` `--on-accent`, same brightening dark-hover
 * direction as `#4775ff`, which sat at 4.00:1) so primary button hover clears WCAG 1.4.3 (4.5:1).
 */
const V3_PALETTE_TARGETS = {
  light: {
    "--font": '"Plus Jakarta Sans"',
    "--bg": "#f4f6fa",
    "--surface": "#eaf0f7",
    "--surface-2": "#e2e9f3",
    "--line": "#d0dae8",
    "--accent": "#1559ff",
    "--accent-hover": "#0f47e0",
    "--accent-soft": "#e6eeff",
    "--on-accent": "#ffffff",
    "--ok": "#0a7353",
    "--warn": "#8a5300",
    "--danger": "#b8321a",
    "--rail": "#eaf0f7",
    "--rail-text": "#0a0f1c",
    "--rail-accent": "#0a3bc4",
    "--mode-chat": "#1559ff",
  },
  dark: {
    "--bg": "#090e1a",
    "--surface": "#0f172a",
    "--surface-2": "#1c2841",
    "--line": "#2e3e60",
    "--accent": "#2f64ff",
    "--accent-hover": "#3468ff",
    "--accent-soft": "#172952",
    "--on-accent": "#ffffff",
    "--accent-contrast": "#ffffff",
    "--ok": "#3fd3a3",
    "--warn": "#ffc24d",
    "--danger": "#ff8a72",
    "--rail": "#0f172a",
    "--rail-text": "#f8faff",
    "--rail-accent": "#92bbff",
    "--mark": "#92bbff",
  },
} as const;

/** Legacy names every unmigrated screen reads. They must stay defined (and keep their values) in phase 1. */
const LEGACY = [
  "--fs-12",
  "--fs-13",
  "--fs-14",
  "--fs-24",
  "--text",
  "--text-2",
  "--text-3",
  "--surface-2",
  "--muted",
  "--space-1",
  "--space-2",
  "--space-3",
  "--space-4",
  "--space-5",
  "--space-6",
  "--rail",
  "--rail-text",
  "--nultron-blue",
  "--nultron-cyan",
  "--elev-1",
  "--elev-2",
  "--elev-3",
  "--motion-1",
  "--motion-2",
  "--motion-3",
  "--motion-4",
  "--ease-out",
  "--ease-entrance",
  "--ease-spring",
  "--r-nav",
  "--r-card",
  "--r-hero",
  "--font-heading",
  "--font-display",
] as const;

/** What each legacy alias resolves to after the Phase 7 v3 flip. */
const LEGACY_VALUES = {
  "--fs-12": "13px",
  "--fs-13": "15px",
  "--fs-14": "16px",
  "--fs-24": "28px",
  "--space-1": "4px",
  "--space-2": "8px",
  "--space-3": "12px",
  "--space-4": "16px",
  "--space-5": "24px",
  "--space-6": "32px",
  "--r-nav": "10px",
  "--r-card": "18px",
  "--r-hero": "22px",
  "--text": "#0a0f1c",
  "--text-2": "#202a3d",
  "--text-3": "#414e66",
  "--surface-2": "#e2e9f3",
} as const;

// --- Tokens ---------------------------------------------------------------------------------------

describe("v3 tokens in globals.css", () => {
  it("defines the type, radius, control, shell, motion and brand tokens with the contract's values", () => {
    for (const table of [TYPE, RADIUS, CONTROLS, SHELL, MOTION, BRAND]) {
      for (const [name, value] of Object.entries(table)) {
        expect(root.get(name), name).toBe(value);
      }
    }
    expect(root.get("--font")).toMatch(/^"Plus Jakarta Sans",/);
    expect(root.get("--mono")).toMatch(/^"JetBrains Mono",/);
  });

  it("defines the v3 roles for the light and the dark desk", () => {
    for (const [name, value] of Object.entries(LIGHT_ROLES)) expect(root.get(name), `light ${name}`).toBe(value);
    for (const [name, value] of Object.entries(DARK_ROLES)) expect(dark.get(name), `dark ${name}`).toBe(value);
    for (const name of ["--glow", "--e1", "--e2", "--e3", "--e4", "--scrim"]) {
      expect(root.get(name), `light ${name}`).toBeDefined();
      expect(dark.get(name), `dark ${name}`).toBeDefined();
    }
  });

  it("keeps every legacy alias defined on the v3 values, and drops the retired --sidebar token", () => {
    for (const name of LEGACY) expect(root.has(name), name).toBe(true);
    for (const [name, value] of Object.entries(LEGACY_VALUES)) {
      expect(resolveVar(root.get(name) ?? "", root), name).toBe(value);
    }
    expect(root.has("--sidebar"), "--sidebar was retired with AppRail").toBe(false);
  });

  it("paints the live v3 palette values across both themes (Phase 7 flip)", () => {
    for (const [theme, scope] of [
      ["light", root],
      ["dark", new Map([...root, ...dark])],
    ] as const) {
      for (const [name, target] of Object.entries(V3_PALETTE_TARGETS[theme])) {
        expect(scope.has(name), `${theme} ${name}`).toBe(true);
        if (name === "--font") {
          expect(scope.get(name), `${theme} --font`).toContain(target);
          continue;
        }
        expect(resolveVar(scope.get(name) ?? "", scope), `${theme} ${name}`).toBe(target);
      }
    }
  });
});

describe("type scale", () => {
  it("puts nothing under 13px, on a desktop or a phone", () => {
    for (const scope of [root, new Map([...root, ...phone])]) {
      for (const step of TYPE_STEPS) expect(px(scope.get(`--t-${step}`) ?? ""), `--t-${step}`).toBeGreaterThanOrEqual(13);
    }
    for (const name of ["--fs-12", "--fs-13", "--fs-14", "--fs-24"]) {
      expect(px(resolveVar(root.get(name) ?? "", root)), name).toBeGreaterThanOrEqual(13);
    }
  });

  it("grows at every step, and every line is taller than its type", () => {
    for (const scope of [root, new Map([...root, ...phone])]) {
      const sizes = TYPE_STEPS.map((step) => px(scope.get(`--t-${step}`) ?? ""));
      for (let i = 1; i < sizes.length; i += 1) expect(sizes[i], TYPE_STEPS[i]).toBeGreaterThan(sizes[i - 1] as number);
      for (const step of TYPE_STEPS) {
        expect(px(scope.get(`--lh-${step}`) ?? "")).toBeGreaterThan(px(scope.get(`--t-${step}`) ?? ""));
      }
    }
  });

  it("sets body copy at 16 on 26", () => {
    expect(root.get("--t-md")).toBe("16px");
    expect(root.get("--lh-md")).toBe("26px");
  });
});

describe("spacing, radius and control heights", () => {
  it("steps spacing in 4px", () => {
    for (const [step, value] of Object.entries(SPACE)) {
      expect(root.get(`--${step}`), step).toBe(`${value}px`);
      expect(value % 4).toBe(0);
      expect(Number(step.slice(1)) * 4).toBe(value);
    }
  });

  it("has one radius family: xs < sm < md < lg, plus the pill", () => {
    const family = ["--r-xs", "--r-sm", "--r-md", "--r-lg"].map((name) => px(root.get(name) ?? ""));
    for (let i = 1; i < family.length; i += 1) expect(family[i]).toBeGreaterThan(family[i - 1] as number);
    expect(root.get("--r-pill")).toBe("999px");
  });

  it("orders the control heights and gives a phone 44px touch targets", () => {
    expect(px(root.get("--ctl-sm") ?? "")).toBeLessThan(px(root.get("--ctl") ?? ""));
    expect(px(root.get("--ctl") ?? "")).toBeLessThan(px(root.get("--ctl-lg") ?? ""));
    expect(px(phone.get("--ctl") ?? "")).toBeGreaterThanOrEqual(44);
  });

  it("collapses the rail through one token", () => {
    expect(rule(globals, 'html[data-rail="collapsed"]')).toMatch(/--rail-w:\s*var\(--rail-c\);/);
  });
});

describe("fonts", () => {
  const manifest = JSON.parse(read("app", "fonts", "manifest.json")) as Array<{ family: string; file: string }>;

  it.each([
    ["Plus Jakarta Sans", "plus-jakarta-sans", "400 800"],
    ["JetBrains Mono", "jetbrains-mono", "400 700"],
  ])("vendors %s locally, both subsets, as one variable face", (family, slug, weights) => {
    for (const subset of ["latin", "latin-ext"]) {
      const file = `${slug}-${subset}.woff2`;
      expect(existsSync(join(webRoot, "app", "fonts", file)), file).toBe(true);
      expect(manifest.some((entry) => entry.file === file && entry.family === slug), `${file} in manifest`).toBe(true);
      const face = [...globals.matchAll(/@font-face\s*\{([^}]*)\}/g)]
        .map((m) => m[1])
        .find((body) => body.includes(`./fonts/${file}`));
      expect(face, `@font-face for ${file}`).toBeDefined();
      expect(face).toContain(`font-family: "${family}"`);
      expect(face).toContain(`font-weight: ${weights}`);
      expect(face).toContain("font-display: swap");
    }
  });

  it("loads no font from a runtime host", () => {
    expect(globals).not.toMatch(/@import\s+url\(\s*["']?https?:/);
    expect(globals).not.toMatch(/src:\s*url\(\s*["']?https?:/);
  });
});

// --- ui.css: one system --------------------------------------------------------------------------

/** Every `selector { body }` with no nested braces, keyframes dropped. */
function flatRules(css: string): { selectors: string[]; body: string }[] {
  const withoutKeyframes = css.replace(/@keyframes[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, "");
  return [...withoutKeyframes.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
    selectors: m[1]
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s !== "" && !s.startsWith("@")),
    body: m[2],
  }));
}

function declarationsOf(css: string, property: string): string[] {
  return [...css.matchAll(new RegExp(`(?:^|[;{\\s])${property}\\s*:\\s*([^;]+);`, "g"))].map((m) => m[1].trim());
}

describe("components/ui/ui.css", () => {
  const rules = flatRules(uiCss);

  it("reads the rules it audits (guards the checks below)", () => {
    expect(rules.length).toBeGreaterThan(100);
    expect(declarationsOf(uiCss, "font-size").length).toBeGreaterThan(20);
  });

  it("scopes every rule to a data-ui attribute, so no legacy class can be restyled", () => {
    const loose = rules.flatMap(({ selectors }) => selectors).filter((selector) => !selector.includes("[data-ui"));
    expect(loose).toEqual([]);
  });

  it("sets type only from the scale (the 13px floor holds by construction)", () => {
    const off = declarationsOf(uiCss, "font-size").filter((value) => !/^var\(--t-(xs|sm|md|lg|xl|2xl|3xl|4xl)\)$/.test(value));
    expect(off).toEqual([]);
  });

  it("rounds corners only from the radius family, or as a circle", () => {
    const allowed = /^(var\(--r-(xs|sm|md|lg|pill)\)|50%|inherit|0)$/;
    const off = declarationsOf(uiCss, "border-radius").filter((value) =>
      value.split(/\s+/).some((part) => !allowed.test(part)),
    );
    expect(off).toEqual([]);
  });

  it("times every transition and animation with motion tokens", () => {
    const offenders: string[] = [];
    for (const match of uiCss.matchAll(
      /\b(transition(?:-duration|-delay|-timing-function)?|animation(?:-duration|-delay|-timing-function)?)\s*:\s*([^;]+);/g,
    )) {
      const value = match[2].replace(/var\(\s*--[\w-]+\s*\)/g, "");
      if (/(^|[\s,(])\d*\.?\d+m?s\b/.test(value)) offenders.push(`duration: ${match[0]}`);
      if (/\b(ease|ease-in|ease-out|ease-in-out|linear|step-start|step-end)\b|cubic-bezier\(|steps\(/.test(value)) {
        offenders.push(`easing: ${match[0]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("animates only transform and opacity in its keyframes", () => {
    const offenders: string[] = [];
    for (const match of uiCss.matchAll(/@keyframes\s+([\w-]+)\s*\{/g)) {
      expect(match[1], "keyframes are namespaced").toMatch(/^ui-/);
      for (const property of blockAfter(uiCss, match[0]).matchAll(/([a-z-]+)\s*:/g)) {
        if (!["transform", "opacity"].includes(property[1] as string)) offenders.push(`${match[1]}: ${property[1]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("loops only as status, and switches every loop off by name under reduced motion", () => {
    const reduced = blockAfter(uiCss, "@media (prefers-reduced-motion: reduce)");
    const loops = rules.filter(({ body }) => /\binfinite\b/.test(body)).flatMap(({ selectors }) => selectors);
    expect(loops.length).toBeGreaterThan(2);
    for (const selector of loops) {
      expect(selector, "a loop is status").toContain("[data-busy]");
      expect(reduced, `${selector} under reduced motion`).toContain(selector);
    }
  });

  it("sends every hover lift back to rest under reduced motion", () => {
    const reduced = blockAfter(uiCss, "@media (prefers-reduced-motion: reduce)");
    const lifts = rules
      .filter(({ body }) => /(^|[\s;])transform\s*:\s*(?!none)/.test(body))
      .flatMap(({ selectors }) => selectors)
      .filter((selector) => /:(hover|active|focus-visible)/.test(selector));
    expect(lifts.length).toBeGreaterThan(3);
    for (const selector of lifts) expect(reduced, selector).toContain(selector);
  });

  it("is imported once, right after globals.css and before App", () => {
    const main = read("src", "main.tsx");
    const globalsAt = main.indexOf('import "../app/globals.css";');
    const uiAt = main.indexOf('import "@/components/ui/ui.css";');
    const appAt = main.indexOf('import { App } from "./App";');
    expect(globalsAt).toBeGreaterThan(-1);
    expect(uiAt).toBeGreaterThan(globalsAt);
    expect(appAt).toBeGreaterThan(uiAt);
    expect(main.match(/ui\/ui\.css/g)).toHaveLength(1);
  });
});

// --- Tailwind -------------------------------------------------------------------------------------

describe("tailwind.config mapping", () => {
  const extend = config.theme?.extend ?? {};
  const fontSize = (extend.fontSize ?? {}) as Record<string, [string, { lineHeight: string }]>;

  it("keeps the numbered type steps at today's values", () => {
    const today = {
      xs: "13px",
      sm: "16px",
      base: "16px",
      lg: "18px",
      xl: "20px",
      "2xl": "28px",
      "3xl": "32px",
      "4xl": "40px",
      "5xl": "48px",
    };
    for (const [key, value] of Object.entries(today)) expect(fontSize[key]?.[0], key).toBe(value);
  });

  it("adds the semantic type steps on the v3 tokens", () => {
    const semantic = {
      label: "xs",
      control: "sm",
      body: "md",
      lead: "lg",
      title: "xl",
      heading: "2xl",
      "page-title": "3xl",
      display: "4xl",
    };
    for (const [key, step] of Object.entries(semantic)) {
      expect(fontSize[key]?.[0], key).toBe(`var(--t-${step})`);
      expect(fontSize[key]?.[1].lineHeight, key).toBe(`var(--lh-${step})`);
    }
  });

  it("maps the radius family, control heights and page widths, and drops dead accent-100..900 scales", () => {
    const radius = (extend.borderRadius ?? {}) as Record<string, string>;
    expect(radius).toMatchObject({ chip: "var(--r-xs)", control: "var(--r-sm)", card: "var(--r-md)", sheet: "var(--r-lg)" });
    const spacing = (extend.spacing ?? {}) as Record<string, string>;
    expect(spacing).toMatchObject({ ctl: "var(--ctl)", "ctl-sm": "var(--ctl-sm)", "ctl-lg": "var(--ctl-lg)" });
    expect(extend.maxWidth).toMatchObject({ page: "var(--page-max)", read: "var(--read-max)" });
    const colors = (extend.colors ?? {}) as { accent?: Record<string, string> };
    expect(colors.accent?.DEFAULT).toBe("var(--accent)");
    expect(colors.accent?.ink).toBe("var(--accent-ink)");
    for (const dead of ["100", "200", "300", "400", "500", "600", "700", "800", "900"]) {
      expect(colors.accent?.[dead], `accent-${dead} retired`).toBeUndefined();
    }
  });
});

// --- Primitives -----------------------------------------------------------------------------------

/** `createElement` with children as arguments, for primitives whose props type requires them. */
const el = (type: unknown, props: Record<string, unknown> | null, ...children: ReactNode[]) =>
  h(type as FunctionComponent<Record<string, unknown>>, props, ...children);

describe("components/ui primitives", () => {
  it("exports the whole set from one index", () => {
    for (const name of [
      "Button",
      "Card",
      "CardHead",
      "CardBody",
      "CardFoot",
      "Field",
      "Input",
      "Textarea",
      "Select",
      "SearchInput",
      "Tabs",
      "TabList",
      "Tab",
      "TabPanel",
      "Badge",
      "List",
      "ListRow",
      "Popover",
      "MenuItem",
      "MenuOption",
      "StatCard",
      "SegmentedControl",
      "Switch",
      "Progress",
      "Meter",
      "Ring",
      "Chip",
      "Avatar",
      "IconTile",
      "PageHeader",
      "Stepper",
      "EmptyState",
      "Skeleton",
      "Kbd",
      "ToastProvider",
      "useToast",
    ]) {
      // A forwardRef component is an object; everything else is a function.
      expect(["function", "object"], name).toContain(typeof (ui as Record<string, unknown>)[name]);
      expect((ui as Record<string, unknown>)[name], name).toBeTruthy();
    }
  });

  it("marks a busy button for assistive tech and the busy loop", () => {
    const html = renderToStaticMarkup(h(ui.Button, { variant: "primary", busy: true }, "Save"));
    expect(html).toContain('data-ui="button"');
    expect(html).toContain('data-variant="primary"');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('data-busy=""');
    expect(html).toContain('type="button"');
  });

  it("wires a field's label, hint and error to its control", () => {
    const html = renderToStaticMarkup(
      el(ui.Field, { label: "Name", hint: "As it appears on invoices", error: "Required" }, h(ui.Input, {})),
    );
    const labelFor = /<label[^>]*\sfor="([^"]+)"/.exec(html)?.[1];
    const inputId = /<input[^>]*\sid="([^"]+)"/.exec(html)?.[1];
    expect(labelFor).toBeDefined();
    expect(inputId).toBe(labelFor);
    expect(html).toMatch(/<input[^>]*aria-invalid="true"/);
    const describedBy = /<input[^>]*aria-describedby="([^"]+)"/.exec(html)?.[1]?.split(" ") ?? [];
    expect(describedBy).toHaveLength(2);
    for (const id of describedBy) expect(html).toContain(` id="${id}"`);
  });

  it("renders tabs with roles, one tab stop and the panel linked to its tab", () => {
    const html = renderToStaticMarkup(
      el(
        ui.Tabs,
        { defaultValue: "b" },
        h(ui.TabList, { "aria-label": "Sections" }, h(ui.Tab, { value: "a" }, "A"), h(ui.Tab, { value: "b", count: 4 }, "B")),
        h(ui.TabPanel, { value: "a" }, "Panel A"),
        h(ui.TabPanel, { value: "b" }, "Panel B"),
      ),
    );
    expect(html).toContain('role="tablist"');
    expect(html.match(/role="tab"/g)).toHaveLength(2);
    expect(html.match(/tabindex="0"/g)?.length).toBe(2); // the selected tab and its panel
    expect(html).toMatch(/aria-selected="true"[^>]*tabindex="0"/);
    expect(html).not.toContain("Panel A");
    const panelLabel = /role="tabpanel"[^>]*aria-labelledby="([^"]+)"/.exec(html)?.[1];
    expect(html).toContain(`id="${panelLabel}"`);
    expect(html).toContain('data-ui="tab-count"');
  });

  it("renders a closed popover as its trigger only, with the popup state on it", () => {
    const html = renderToStaticMarkup(
      el(
        ui.Popover,
        {
          role: "menu",
          trigger: (props: ui.PopoverTriggerProps) => h("button", { type: "button", ...props, ref: undefined }, "Open"),
        },
        h(ui.MenuItem, {}, "Rename"),
      ),
    );
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("Rename");
  });

  it("gives a live badge a dot and the busy loop, and keeps badges to the six tones", () => {
    const html = renderToStaticMarkup(h(ui.Badge, { tone: "ok", live: true }, "Live"));
    expect(html).toContain('data-tone="ok"');
    expect(html).toContain('data-busy=""');
    expect(html).toContain('data-ui="badge-dot"');
    for (const tone of ["accent", "ok", "warn", "danger", "info"]) {
      expect(uiCss, tone).toContain(`[data-ui="badge"][data-tone="${tone}"]`);
    }
  });

  it("draws a sparkline that spans the box", () => {
    const path = ui.sparkPath([3, 9, 4, 12]);
    expect(path.startsWith("M0.00 ")).toBe(true);
    expect(path).toContain("L100.00 ");
  });

  it("names the switch as a switch", () => {
    const html = renderToStaticMarkup(h(ui.Switch, { checked: true, onCheckedChange: () => {}, label: "Alerts" }));
    expect(html).toContain('role="switch"');
    expect(html).toContain("checked");
  });
});

// --- Theme attribute ------------------------------------------------------------------------------

describe("theme attribute for v3 selectors", () => {
  const original = (globalThis as { document?: unknown }).document;
  afterEach(() => {
    (globalThis as { document?: unknown }).document = original;
  });

  it("keeps `data-theme` in step with the `.light` / `.dark` classes", () => {
    const classes = new Set<string>();
    const attributes = new Map<string, string>();
    (globalThis as { document?: unknown }).document = {
      documentElement: {
        classList: { toggle: (name: string, on: boolean) => (on ? classes.add(name) : classes.delete(name)) },
        setAttribute: (name: string, value: string) => attributes.set(name, value),
      },
    };
    applyTheme("dark");
    expect([...classes]).toEqual(["dark"]);
    expect(attributes.get("data-theme")).toBe("dark");
    applyTheme("light");
    expect([...classes]).toEqual(["light"]);
    expect(attributes.get("data-theme")).toBe("light");
  });

  it("writes `data-theme` in the boot script alongside `.light` / `.dark`", () => {
    for (const [stored, expected] of [
      ["dark", "dark"],
      ["light", "light"],
      [null, "light"],
    ] as const) {
      const classes = new Set<string>();
      const attributes = new Map<string, string>();
      const doc = {
        documentElement: {
          classList: { toggle: (name: string, on: boolean) => (on ? classes.add(name) : classes.delete(name)) },
          setAttribute: (name: string, value: string) => attributes.set(name, value),
        },
      };
      const storage = { getItem: (key: string) => (key === THEME_STORAGE_KEY ? stored : null) };
      new Function("document", "localStorage", themeBootScript(THEME_STORAGE_KEY))(doc, storage);
      expect([...classes]).toEqual([expected]);
      expect(attributes.get("data-theme")).toBe(expected);
    }
  });
});
