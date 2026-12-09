import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Colour-contrast gate for the warm-desk palette in `app/globals.css` (0.15.0).
 *
 * Every label in the app is painted from a token, so the tokens are the cheapest place to
 * catch a contrast regression. This parses the theme blocks, resolves `var()` and
 * `color-mix(in srgb, …)` the way a browser does (a mix with `transparent` is composited over
 * the surface it sits on), and fails any pair below the WCAG 2.1 threshold.
 *
 * Thresholds (WCAG 2.1):
 *  - 1.4.3 Contrast (Minimum): 4.5:1 for text. Every pair here is held to 4.5:1, including
 *    the 28px headings, so no pair leans on the large-text exemption.
 *  - 1.4.11 Non-text Contrast: 3:1 for affordances a person must see to operate a control:
 *    the focus ring, the composer's focus border, the active rail icon.
 *
 * Pairs come from where the tokens are actually painted (`text-[var(--…)]` on
 * `bg-[var(--…)]` in `components/` and `src/`), plus the two places 0.15.0 fixed bugs in:
 * the rail footer (dark-on-dark icons) and the composer (invisible prompt box).
 *
 * Exempt, with the reason, rather than held to a lower threshold:
 *  - `--line` as a divider or border: decorative, carries no state (1.4.11 exempts it).
 *  - `text-[var(--line)]` in `finance-phase-strip.tsx`: an `aria-hidden` separator glyph.
 *  - The disabled composer send button (`--text-3` on `--line`): 1.4.3 exempts inactive
 *    controls. It is still reported by the last test so a change to it is visible.
 */

// Normalise line endings: the checkout may carry CRLF, and the rule lookups match on LF.
const globalsCss = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "..", "app", "globals.css"),
  "utf8",
).replace(/\r\n/g, "\n");

// --- CSS parsing ------------------------------------------------------------

/**
 * The body of the first top-level rule whose whole selector list is exactly `selector`.
 * An occurrence that closes a longer list (`.formatted-md p,\n.formatted-md blockquote {`)
 * is skipped: the previous line ending in a comma means it is not the rule we asked for.
 */
function rule(selector: string): string {
  const needle = `\n${selector} {`;
  let start = globalsCss.indexOf(needle);
  while (start > -1 && globalsCss.slice(0, start).trimEnd().endsWith(",")) {
    start = globalsCss.indexOf(needle, start + 1);
  }
  expect(start, `${selector} rule missing from globals.css`).toBeGreaterThan(-1);
  const end = globalsCss.indexOf("\n}", start);
  expect(end, `${selector} rule is unterminated`).toBeGreaterThan(start);
  return globalsCss.slice(start, end);
}

function declarations(body: string, pattern = /(--[\w-]+)\s*:\s*([^;]+);/g): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  for (const match of body.matchAll(pattern)) out.set(match[1], match[2].trim());
  return out;
}

/** A plain property (`color`, `background`) declared in a rule. */
function property(selector: string, name: string): string {
  const value = declarations(rule(selector), /(?:^|\n)\s*([\w-]+)\s*:\s*([^;]+);/g).get(name);
  expect(value, `${selector} has no ${name}`).toBeDefined();
  return value as string;
}

// --- Colour maths -----------------------------------------------------------

type Rgb = readonly [number, number, number];

function parseHex(value: string): Rgb | null {
  const match = /^#([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(value.trim());
  if (!match) return null;
  const hex =
    match[1].length === 3
      ? match[1]
          .split("")
          .map((c) => c + c)
          .join("")
      : match[1];
  return [
    Number.parseInt(hex.slice(0, 2), 16),
    Number.parseInt(hex.slice(2, 4), 16),
    Number.parseInt(hex.slice(4, 6), 16),
  ];
}

function splitMix(value: string): { first: string; percent: number; second: string } | null {
  const match = /^color-mix\(\s*in\s+srgb\s*,\s*(.+)\)$/i.exec(value.trim());
  if (!match) return null;
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const char of match[1]) {
    if (char === "(") depth += 1;
    if (char === ")") depth -= 1;
    if (char === "," && depth === 0) {
      parts.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  parts.push(current);
  if (parts.length !== 2) return null;
  const withPercent = /^(.*)\s+([\d.]+)%$/.exec(parts[0].trim());
  if (!withPercent) return null;
  return { first: withPercent[1].trim(), percent: Number(withPercent[2]), second: parts[1].trim() };
}

const lerp = (a: Rgb, b: Rgb, weightOfA: number): Rgb =>
  [0, 1, 2].map((i) => Math.round(a[i] * weightOfA + b[i] * (1 - weightOfA))) as unknown as Rgb;

/**
 * Resolve a colour to opaque sRGB. `backdrop` is what a translucent colour is composited over:
 * `color-mix(in srgb, X 62%, transparent)` is X at 62% alpha, which over B paints `lerp(X, B)`.
 */
function resolve(value: string, tokens: ReadonlyMap<string, string>, backdrop?: Rgb, seen = new Set<string>()): Rgb {
  const trimmed = value.trim();

  const hex = parseHex(trimmed);
  if (hex) return hex;

  const varMatch = /^var\(\s*(--[\w-]+)\s*\)$/.exec(trimmed);
  if (varMatch) {
    const name = varMatch[1];
    if (seen.has(name)) throw new Error(`circular token reference at ${name}`);
    const next = tokens.get(name);
    if (next === undefined) throw new Error(`token ${name} is not defined in this theme`);
    return resolve(next, tokens, backdrop, new Set([...seen, name]));
  }

  const mix = splitMix(trimmed);
  if (mix) {
    const w = mix.percent / 100;
    if (mix.second === "transparent") {
      if (!backdrop) throw new Error(`translucent colour needs a backdrop: ${trimmed}`);
      return lerp(resolve(mix.first, tokens, backdrop, seen), backdrop, w);
    }
    if (mix.first === "transparent") throw new Error(`unsupported mix order: ${trimmed}`);
    return lerp(resolve(mix.first, tokens, backdrop, seen), resolve(mix.second, tokens, backdrop, seen), w);
  }

  throw new Error(`unsupported colour syntax: ${trimmed}`);
}

/** WCAG 2.1 relative luminance. */
function luminance([r, g, b]: Rgb): number {
  const channel = (raw: number) => {
    const c = raw / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrast(fg: Rgb, bg: Rgb): number {
  const a = luminance(fg);
  const b = luminance(bg);
  const [hi, lo] = a > b ? [a, b] : [b, a];
  return (hi + 0.05) / (lo + 0.05);
}

const toHex = (rgb: Rgb) => `#${rgb.map((c) => c.toString(16).padStart(2, "0")).join("")}`;

// --- Themes -----------------------------------------------------------------

const rootTokens = declarations(rule(":root"));
const lightTokens = new Map([...rootTokens, ...declarations(rule(".light"))]);
// `.dark` overrides a subset; everything else cascades from `:root`.
const darkTokens = new Map([...rootTokens, ...declarations(rule(".dark"))]);

const themes = [
  { name: "light", tokens: lightTokens },
  { name: "dark", tokens: darkTokens },
] as const;

/** A pair is a foreground and the surface it is painted on; either may be any CSS colour. */
type Pair = { readonly fg: string; readonly bg: string; readonly where: string };

const v = (token: string) => `var(${token})`;

function check(pairs: readonly Pair[], tokens: ReadonlyMap<string, string>, min: number): string[] {
  const failures: string[] = [];
  for (const { fg, bg, where } of pairs) {
    const back = resolve(bg, tokens);
    const front = resolve(fg, tokens, back);
    const value = contrast(front, back);
    if (value < min) {
      failures.push(`${where}: ${fg} ${toHex(front)} on ${bg} ${toHex(back)} = ${value.toFixed(2)}:1`);
    }
  }
  return failures;
}

// --- Pairs ------------------------------------------------------------------

/** The desk's four grounds: page, panel/composer, inset fill, accent wash (chips, drag-over). */
const DESK_SURFACES = ["--bg", "--surface", "--surface-2", "--accent-soft"] as const;

const BODY_TEXT: readonly Pair[] = ["--text", "--text-2", "--text-3", "--muted"].flatMap((text) =>
  DESK_SURFACES.map((surface) => ({ fg: v(text), bg: v(surface), where: "body text" })),
);

const ACCENT_TEXT: readonly Pair[] = [
  // Links (`.formatted-md a`), `.tag-accent`, `text-[var(--accent-ink)]`, the pressed `.seg-opt`.
  ...DESK_SURFACES.map((surface) => ({ fg: v("--accent-ink"), bg: v(surface), where: "accent as text" })),
  // `.kicker` / `.panel-label`.
  ...["--bg", "--surface", "--surface-2"].map((surface) => ({ fg: v("--mark"), bg: v(surface), where: "kicker" })),
];

/** The page's status copy: errors (`composer-error`, upload lines) and the ok line. */
const STATUS_TEXT: readonly Pair[] = [
  ...["--bg", "--surface", "--surface-2"].map((surface) => ({ fg: v("--danger"), bg: v(surface), where: "danger" })),
  // `settings-reset-card` / workspace delete: `bg-[var(--danger)]/5` over the panel.
  { fg: v("--danger"), bg: "color-mix(in srgb, var(--danger) 5%, var(--surface))", where: "danger on its wash" },
  ...["--bg", "--surface"].map((surface) => ({ fg: v("--ok"), bg: v(surface), where: "ok" })),
  ...["--bg", "--surface"].map((surface) => ({ fg: v("--success"), bg: v(surface), where: "success" })),
];

/** Translucent text in globals.css, composited over the panels it sits on. */
const TRANSLUCENT_TEXT: readonly Pair[] = [
  [".tag-neutral", "color"],
  [".field label,\n.field .label", "color"],
  [".formatted-md blockquote", "color"],
].flatMap(([selector, name]) =>
  ["--bg", "--surface"].map((surface) => ({ fg: property(selector, name), bg: v(surface), where: selector })),
);

/** Text on a filled button. Primary fills carry `--on-accent`; solid danger buttons carry `--surface`. */
const ON_FILL_TEXT: readonly Pair[] = [
  { fg: property(".btn-primary", "color"), bg: property(".btn-primary", "background"), where: ".btn-primary" },
  {
    fg: property(".btn-primary", "color"),
    bg: property(".btn-primary:hover", "background"),
    where: ".btn-primary:hover",
  },
  { fg: v("--on-accent"), bg: v("--accent"), where: "studio run & composer send buttons" },
  // `activity-log-page.tsx`, `data-sources-page.tsx`, `settings-users-roles.tsx` primary actions.
  { fg: v("--accent-contrast"), bg: v("--accent"), where: "accent contrast buttons" },
  // `settings-erase-account.tsx`, `meeting-list-row.tsx`, `file-viewer.tsx` destructive confirm.
  { fg: v("--surface"), bg: v("--danger"), where: "danger confirm" },
];

/** The composer: prompt text and placeholder on the panel, and on the drag-over wash. */
const COMPOSER_TEXT: readonly Pair[] = ["--text", "--text-3"].flatMap((text) =>
  ["--surface", "--accent-soft"].map((surface) => ({ fg: v(text), bg: v(surface), where: "composer" })),
);

/** The rail follows the theme (owner ruling 2026-09-23); its text sits on the rail and its states. */
const RAIL_TEXT: readonly Pair[] = [
  ...["--rail-text", "--rail-text-2", "--rail-text-3"].flatMap((text) =>
    ["--rail", "--rail-hover"].map((surface) => ({ fg: v(text), bg: v(surface), where: "rail" })),
  ),
  ...["--rail-active", "--rail-hover"].map((surface) => ({
    fg: v("--rail-active-text"),
    bg: v(surface),
    where: "rail active",
  })),
  // The footer rules that 0.15.0 added so the footer icons stop rendering dark-on-dark.
  {
    fg: property('[data-testid="rail-footer"] .btn-ghost', "color"),
    bg: v("--rail"),
    where: "rail footer",
  },
  {
    fg: property('[data-testid="rail-footer"] .btn-ghost:hover', "color"),
    bg: property('[data-testid="rail-footer"] .btn-ghost:hover', "background"),
    where: "rail footer hover",
  },
];

/** WCAG 1.4.11: affordances a person needs to see to operate the control. */
const UI_AFFORDANCES: readonly Pair[] = [
  // `:focus-visible` outline and `.composer-shell:focus-within` border.
  ...["--bg", "--surface", "--surface-2"].map((surface) => ({ fg: v("--accent"), bg: v(surface), where: "focus" })),
  // Active rail icon and the brand mark.
  ...["--rail", "--rail-active", "--rail-hover"].map((surface) => ({
    fg: v("--rail-accent"),
    bg: v(surface),
    where: "rail icon",
  })),
];

/**
 * Mode icons (`--mode-*`), WCAG 1.4.11. A rail row's glyph sits on a tile that is its own colour at 14%
 * over the rail (`RailItem`), a card's on the same 14% over the surface (`.icon-orb`), and the current
 * row / `.icon-orb-solid` flips to a solid fill that carries `--on-mode`. Held on both desks: the dark
 * audit found Legal, Research, Education and Channels at 1.9-2.7:1 (dark-on-dark), and the light one
 * (2026-10-01) Documents, Presentation, Edit, Finance, Market and Data at 2.3-3.0:1 on the light rail.
 *
 * Grounds: the rail and the card are the two a tile is drawn on; the hover row (`--rail-hover`) and an
 * inset panel (`--surface-2`) are where the same tile lands when a row is hovered or a card sits in a
 * well, so they are held to the 3:1 floor too.
 */
const MODE_TOKENS = [...rootTokens.keys()].filter((name) => /^--mode-[a-z]+$/.test(name));
const tileOn = (mode: string, ground: string, where: string): Pair => ({
  fg: v(mode),
  bg: `color-mix(in srgb, ${v(mode)} 14%, ${v(ground)})`,
  where: `${mode} on its ${where} tile`,
});
/** The two tiles the design tuned the light set to: a rail row's and a card's. */
const MODE_ICONS: readonly Pair[] = MODE_TOKENS.flatMap((mode) => [
  tileOn(mode, "--rail", "rail"),
  tileOn(mode, "--surface", "card"),
]);
/** Where the same tile lands on a hovered rail row and in an inset panel. */
const MODE_ICONS_RAISED: readonly Pair[] = MODE_TOKENS.flatMap((mode) => [
  tileOn(mode, "--rail-hover", "hovered rail"),
  tileOn(mode, "--surface-2", "inset"),
]);
/** The light set is tuned above the WCAG floor so a browser's rounding of `color-mix` cannot take it under. */
const LIGHT_MODE_ICON_FLOOR = 3.5;
const MODE_ON_FILL: readonly Pair[] = MODE_TOKENS.map((mode) => ({
  fg: v("--on-mode"),
  bg: v(mode),
  where: `${mode} solid tile`,
}));

/**
 * The Nultron wordmark (`.wordmark-nultron`, the name beside the rail mark, 15px bold): a gradient from
 * `--nultron-blue-text` to `--nultron-cyan-text`. It is small text, so both stops are held to 4.5:1 on
 * the rail where it is drawn and on the page and panel grounds where a name may land next.
 */
const WORDMARK_STOPS = ["--nultron-blue-text", "--nultron-cyan-text"] as const;
const WORDMARK: readonly Pair[] = WORDMARK_STOPS.flatMap((stop) =>
  ["--rail", "--bg", "--surface"].map((ground) => ({ fg: v(stop), bg: v(ground), where: `wordmark ${stop}` })),
);

/** Hue in degrees (0-360) of an opaque colour; the IP colours are judged by hue, since lightness moves with the theme. */
function hueOf([r, g, b]: Rgb): number {
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  if (d === 0) return 0;
  const sector = max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return sector * 60;
}

// --- Assertions -------------------------------------------------------------

describe("palette contrast (WCAG 2.1)", () => {
  it.each(themes)("$name: body text clears 4.5:1 on every desk surface", ({ tokens }) => {
    const failures = check(BODY_TEXT, tokens, 4.5);
    expect(failures, `below 4.5:1:\n  ${failures.join("\n  ")}`).toEqual([]);
  });

  it.each(themes)("$name: accent and kicker text clear 4.5:1", ({ tokens }) => {
    const failures = check(ACCENT_TEXT, tokens, 4.5);
    expect(failures, `below 4.5:1:\n  ${failures.join("\n  ")}`).toEqual([]);
  });

  it.each(themes)("$name: status text clears 4.5:1 on the page, panel and its own wash", ({ tokens }) => {
    const failures = check(STATUS_TEXT, tokens, 4.5);
    expect(failures, `below 4.5:1:\n  ${failures.join("\n  ")}`).toEqual([]);
  });

  it.each(themes)("$name: translucent labels clear 4.5:1 once composited", ({ tokens }) => {
    const failures = check(TRANSLUCENT_TEXT, tokens, 4.5);
    expect(failures, `below 4.5:1:\n  ${failures.join("\n  ")}`).toEqual([]);
  });

  it.each(themes)("$name: text on filled buttons clears 4.5:1 at rest and on hover", ({ tokens }) => {
    const failures = check(ON_FILL_TEXT, tokens, 4.5);
    expect(failures, `below 4.5:1:\n  ${failures.join("\n  ")}`).toEqual([]);
  });

  it.each(themes)("$name: the composer's prompt and placeholder clear 4.5:1", ({ tokens }) => {
    const failures = check(COMPOSER_TEXT, tokens, 4.5);
    expect(failures, `below 4.5:1:\n  ${failures.join("\n  ")}`).toEqual([]);
  });

  it.each(themes)("$name: rail text, active state and footer clear 4.5:1", ({ tokens }) => {
    const failures = check(RAIL_TEXT, tokens, 4.5);
    expect(failures, `below 4.5:1:\n  ${failures.join("\n  ")}`).toEqual([]);
  });

  it.each(themes)("$name: focus ring, composer focus border and rail icon clear 3:1", ({ tokens }) => {
    const failures = check(UI_AFFORDANCES, tokens, 3);
    expect(failures, `below 3:1:\n  ${failures.join("\n  ")}`).toEqual([]);
  });

  it.each(themes)("$name: every mode icon clears 3:1 on its rail, card, hovered-row and inset tile", ({ tokens }) => {
    expect(MODE_TOKENS.length).toBeGreaterThanOrEqual(19);
    const icons = check([...MODE_ICONS, ...MODE_ICONS_RAISED], tokens, 3);
    expect(icons, `below 3:1:\n  ${icons.join("\n  ")}`).toEqual([]);
  });

  it("light: every mode icon clears 3.5:1 on its rail and card tile", () => {
    const icons = check(MODE_ICONS, lightTokens, LIGHT_MODE_ICON_FLOOR);
    expect(icons, `below ${LIGHT_MODE_ICON_FLOOR}:1:\n  ${icons.join("\n  ")}`).toEqual([]);
  });

  it.each(themes)(
    "$name: the ink on a solid mode tile (the current rail row, `.icon-orb-solid`) clears 4.5:1",
    ({ tokens }) => {
      const ink = check(MODE_ON_FILL, tokens, 4.5);
      expect(ink, `below 4.5:1:\n  ${ink.join("\n  ")}`).toEqual([]);
    },
  );

  it.each(themes)("$name: both stops of the Nultron wordmark clear 4.5:1 on the rail and the page", ({ tokens }) => {
    const failures = check(WORDMARK, tokens, 4.5);
    expect(failures, `below 4.5:1:\n  ${failures.join("\n  ")}`).toEqual([]);
  });
});

describe("Nultron IP colours", () => {
  const SAMPLED = {
    "--nultron-blue": "#1277c8",
    "--nultron-cyan": "#19bddc",
    "--nultron-cream": "#e4d9cd",
    "--nultron-ink": "#131617",
  } as const;

  it("the four fills are the sampled art colours, in both themes (they do not follow the theme)", () => {
    for (const { name, tokens } of themes) {
      for (const [token, hex] of Object.entries(SAMPLED)) {
        expect(tokens.get(token), `${token} in ${name}`).toBe(hex);
      }
    }
  });

  it.each(themes)("$name: each wordmark stop keeps the hue of its IP colour, within 10 degrees", ({ tokens }) => {
    const pairs = [
      ["--nultron-blue-text", "--nultron-blue"],
      ["--nultron-cyan-text", "--nultron-cyan"],
    ] as const;
    for (const [text, fill] of pairs) {
      const drift = Math.abs(hueOf(resolve(v(text), tokens)) - hueOf(resolve(v(fill), tokens)));
      expect(Math.min(drift, 360 - drift), `${text} against ${fill}`).toBeLessThanOrEqual(10);
    }
  });

  it("the wordmark paints only those two stop tokens, and flavors never get the class", () => {
    const body = rule(".wordmark-nultron");
    for (const stop of WORDMARK_STOPS) expect(body).toContain(`var(${stop})`);
    expect(body, "a raw hex in the wordmark would sidestep the contrast check").not.toMatch(/#[0-9a-f]{3,6}\b/i);
    const rail = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "..", "components", "agent-rail.tsx"),
      "utf8",
    );
    expect(rail).toMatch(/usesNultronWordmark\(brand\)/);
    expect(rail).toMatch(/nultronWordmark \? "wordmark-nultron"/);
  });
});

describe("palette parser", () => {
  it("resolves color-mix, including a mix with transparent over a backdrop", () => {
    // A silent fallback here would make every assertion above vacuous.
    expect(toHex(resolve("color-mix(in srgb, #ffffff 50%, #000000)", lightTokens))).toBe("#808080");
    expect(toHex(resolve("color-mix(in srgb, #000000 25%, transparent)", lightTokens, [255, 255, 255]))).toBe(
      "#bfbfbf",
    );
    expect(() => resolve("color-mix(in srgb, #000000 25%, transparent)", lightTokens)).toThrow(/backdrop/);
    expect(toHex(resolve("var(--bg)", darkTokens))).not.toBe(toHex(resolve("var(--bg)", lightTokens)));
  });

  it("keeps `.light` palette in step with `:root`, since `applyTheme` toggles one and boot paints the other", () => {
    // Solid palette colours only. The scrollbar thumbs are translucent mixes that `.light`
    // deliberately tunes a few percent softer than `:root`; they carry no text.
    const light = declarations(rule(".light"));
    const drift = [...light].filter(
      ([name, value]) => parseHex(value) !== null && rootTokens.has(name) && rootTokens.get(name) !== value,
    );
    expect(drift, "`.light` and `:root` disagree").toEqual([]);
  });

  it("keeps `.light` to the declarations that differ from `:root`, so a palette change is made once", () => {
    const repeated = [...declarations(rule(".light"))].filter(([name, value]) => rootTokens.get(name) === value);
    expect(repeated, "`.light` repeats `:root`: delete these from `.light`").toEqual([]);
  });

  it("leaves no --color-* alias layer in globals.css", () => {
    expect(globalsCss).not.toMatch(/--color-[\w-]+\s*:/);
    expect(globalsCss).not.toMatch(/var\(--color-/);
  });

  it("every pair resolves to a real colour in both themes", () => {
    const all = [
      ...BODY_TEXT,
      ...ACCENT_TEXT,
      ...STATUS_TEXT,
      ...TRANSLUCENT_TEXT,
      ...ON_FILL_TEXT,
      ...COMPOSER_TEXT,
      ...RAIL_TEXT,
      ...UI_AFFORDANCES,
      ...MODE_ICONS,
      ...MODE_ICONS_RAISED,
      ...MODE_ON_FILL,
      ...WORDMARK,
    ];
    for (const { name, tokens } of themes) {
      for (const { fg, bg } of all) {
        expect(() => resolve(fg, tokens, resolve(bg, tokens)), `${fg} on ${bg} in ${name}`).not.toThrow();
      }
    }
  });

  it("records the exempt disabled send button so a change to it is visible", () => {
    // Inactive control: exempt from 1.4.3. Reported, not asserted against 4.5:1.
    for (const { tokens } of themes) {
      const value = contrast(resolve("var(--text-3)", tokens), resolve("var(--line)", tokens));
      expect(value).toBeGreaterThan(1);
    }
  });
});

// --- v3 design system ("Brand line", docs/internal/ui-haul/v3/design-system.md) ------------------
//
// Phase 7 flipped the full token set directly into `:root` and `.dark` (including `--warn`, retiring
// the temporary `[data-ui]` scoped bridge). The thresholds are the decision record's: main text 14:1,
// secondary 7:1, tertiary 4.5:1 (docs/internal/ui-haul/v3/decision.md, "What done means").

const webDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const uiCss = readFileSync(join(webDir, "components", "ui", "ui.css"), "utf8").replace(/\r\n/g, "\n");
const agentRailCss = readFileSync(join(webDir, "components", "agent-rail.css"), "utf8").replace(/\r\n/g, "\n");
const studioCss = readFileSync(join(webDir, "components", "studio.css"), "utf8").replace(/\r\n/g, "\n");

const v3Themes = themes;

/** The four grounds a v3 screen paints on: page, rail and panels, cards, inset wash. */
const V3_GROUNDS = ["--bg", "--surface", "--card", "--wash"] as const;
const onGrounds = (fg: string, where: string): Pair[] =>
  V3_GROUNDS.map((ground) => ({ fg: v(fg), bg: v(ground), where: `${where} on ${ground}` }));

const V3_INK_MAIN = onGrounds("--ink", "ink");
const V3_INK_SECONDARY = [...onGrounds("--ink-2", "ink-2"), ...onGrounds("--accent-ink", "accent-ink")];
const V3_INK_TERTIARY = onGrounds("--ink-3", "ink-3");

/** Text on a filled control: the primary button at rest (both gradient stops) and on hover, the bubble. */
const V3_ON_FILL: readonly Pair[] = [
  { fg: v("--on-accent"), bg: v("--accent"), where: "primary button (top stop)" },
  {
    fg: v("--on-accent"),
    bg: "color-mix(in srgb, var(--accent) 88%, #000000)",
    where: "primary button (bottom stop)",
  },
  { fg: v("--on-accent"), bg: v("--accent-hover"), where: "primary button hover" },
  { fg: v("--on-accent"), bg: v("--accent"), where: "current step dot" },
  { fg: v("--on-bubble"), bg: v("--bubble"), where: "user bubble, toast" },
  { fg: v("--accent-ink"), bg: v("--accent-soft"), where: "accent badge, selected chip, tab count" },
];

/**
 * Badges, field errors and a stat's delta: each status ink on its own tint and on a card. Status hues sit
 * only in badges, dots, meters and step checks (design-system.md section 2), never as text on the wash.
 */
const V3_STATUS: readonly Pair[] = (["--ok", "--warn", "--danger", "--info"] as const).flatMap((tone) => [
  { fg: v(tone), bg: v(`${tone}-soft`), where: `${tone} badge` },
  { fg: v(tone), bg: v("--card"), where: `${tone} on a card` },
]);

/** WCAG 1.4.11: the focus ring, the tab indicator, a checked switch and its thumb, a sparkline, a ring's arc. */
const V3_AFFORDANCES: readonly Pair[] = [
  ...onGrounds("--accent", "accent affordance"),
  { fg: "#ffffff", bg: v("--accent"), where: "switch thumb on checked track" },
];

describe("v3 palette contrast (WCAG 2.1)", () => {
  it.each(v3Themes)("$name: main ink clears 14:1 on every v3 ground", ({ tokens }) => {
    const failures = check(V3_INK_MAIN, tokens, 14);
    expect(failures, `below 14:1:\n  ${failures.join("\n  ")}`).toEqual([]);
  });

  it.each(v3Themes)("$name: secondary ink and accent ink clear 7:1 on every v3 ground", ({ tokens }) => {
    const failures = check(V3_INK_SECONDARY, tokens, 7);
    expect(failures, `below 7:1:\n  ${failures.join("\n  ")}`).toEqual([]);
  });

  it.each(v3Themes)("$name: tertiary ink clears 4.5:1 on every v3 ground", ({ tokens }) => {
    const failures = check(V3_INK_TERTIARY, tokens, 4.5);
    expect(failures, `below 4.5:1:\n  ${failures.join("\n  ")}`).toEqual([]);
  });

  it.each(v3Themes)("$name: text on filled controls clears 4.5:1", ({ tokens }) => {
    const failures = check(V3_ON_FILL, tokens, 4.5);
    expect(failures, `below 4.5:1:\n  ${failures.join("\n  ")}`).toEqual([]);
  });

  it.each(v3Themes)("$name: every status ink clears 4.5:1 on its tint and on a card", ({ tokens }) => {
    const failures = check(V3_STATUS, tokens, 4.5);
    expect(failures, `below 4.5:1:\n  ${failures.join("\n  ")}`).toEqual([]);
  });

  it.each(v3Themes)("$name: accent affordances clear 3:1", ({ tokens }) => {
    const failures = check(V3_AFFORDANCES, tokens, 3);
    expect(failures, `below 3:1:\n  ${failures.join("\n  ")}`).toEqual([]);
  });

  it("defines the warning ink directly in :root and .dark, retiring the temporary [data-ui] bridge", () => {
    expect(rootTokens.get("--warn")).toBe("#8a5300");
    expect(declarations(rule(".dark")).get("--warn")).toBe("#ffc24d");
    expect(globalsCss).not.toContain("\n[data-ui] {");
    expect(globalsCss).not.toContain("\n.dark [data-ui] {");
  });

  it("every v3 pair resolves to a real colour in both themes", () => {
    const all = [...V3_INK_MAIN, ...V3_INK_SECONDARY, ...V3_INK_TERTIARY, ...V3_ON_FILL, ...V3_STATUS, ...V3_AFFORDANCES];
    for (const { name, tokens } of v3Themes) {
      for (const { fg, bg } of all) {
        expect(() => resolve(fg, tokens, resolve(bg, tokens)), `${fg} on ${bg} in ${name}`).not.toThrow();
      }
    }
  });
});

// --- No violet, lavender or pink -----------------------------------------------------------------
//
// The landing page uses violet `#7b5cff` and pink `#ff4f9a`; the app never does (decision.md). Blue tints
// lean toward sky (hue at most 223), so a hue from 228 up to 350 with any real colour in it is violet,
// lavender, magenta, pink or rose. Near-greys (a channel spread under 16) carry no hue a person can see:
// the desk's blue-black neutrals sit at 224 to 227 and are left alone.

const BANNED_HUE = { from: 228, to: 350 } as const;
const MIN_CHROMA = 16;

/** The literals this guard was written against: the old companions, the old modes and the landing's two. */
const RETIRED_LITERALS = [
  "#8b5cf6",
  "#ff5c8a",
  "#b69cff",
  "#ff8fb0",
  "#7c3aed",
  "#4f46e5",
  "#db2777",
  "#e11d48",
  "#c026d3",
  "#6063f1",
  "#ae85f4",
  "#938eef",
  "#e76da3",
  "#ec6e89",
  "#d76be4",
  "#8d8ff5",
  "#7b5cff",
  "#ff4f9a",
] as const;

const NAMED_PURPLES =
  /\b(violet|darkviolet|blueviolet|purple|rebeccapurple|mediumpurple|indigo|magenta|fuchsia|darkmagenta|orchid|darkorchid|mediumorchid|plum|thistle|lavender|lavenderblush|pink|hotpink|deeppink|lightpink|mediumvioletred|palevioletred)\b/i;

type Swatch = { text: string; rgb: Rgb };

/** Every hex and rgb() colour written in a stylesheet. */
function swatches(css: string): Swatch[] {
  const out: Swatch[] = [];
  for (const match of css.matchAll(/#(?:[0-9a-f]{6}|[0-9a-f]{3})\b/gi)) {
    const rgb = parseHex(match[0]);
    if (rgb) out.push({ text: match[0], rgb });
  }
  for (const match of css.matchAll(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/g)) {
    out.push({ text: match[0], rgb: [Number(match[1]), Number(match[2]), Number(match[3])] });
  }
  return out;
}

/** hsl() colours, judged by their own hue and saturation. */
function purpleHsl(css: string): string[] {
  return [...css.matchAll(/hsla?\(\s*([\d.]+)(?:deg)?[\s,]+([\d.]+)%/g)]
    .filter((m) => Number(m[1]) >= BANNED_HUE.from && Number(m[1]) < BANNED_HUE.to && Number(m[2]) >= 20)
    .map((m) => m[0]);
}

function isPurple([r, g, b]: Rgb): boolean {
  const chroma = Math.max(r, g, b) - Math.min(r, g, b);
  if (chroma < MIN_CHROMA) return false;
  const hue = hueOf([r, g, b]);
  return hue >= BANNED_HUE.from && hue < BANNED_HUE.to;
}

const stripCssComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");

describe("no violet, lavender or pink (v3)", () => {
  const sheets = [
    { file: "app/globals.css", css: globalsCss },
    { file: "components/ui/ui.css", css: uiCss },
    { file: "components/agent-rail.css", css: agentRailCss },
    { file: "components/studio.css", css: studioCss },
  ] as const;

  it("the detector flags the landing's violet and pink and passes the brand blues and the desk's neutrals", () => {
    for (const hex of ["#7b5cff", "#ff4f9a", "#8b5cf6", "#c026d3", "#e11d48", "#e6e0ff"]) {
      expect(isPurple(parseHex(hex) as Rgb), hex).toBe(true);
    }
    for (const hex of ["#1559ff", "#0a3bc4", "#2f64ff", "#86b1ff", "#18b6e0", "#12141b", "#313646", "#ff6a4d"]) {
      expect(isPurple(parseHex(hex) as Rgb), hex).toBe(false);
    }
    expect(purpleHsl("color: hsl(270deg, 80%, 60%);")).toHaveLength(1);
  });

  it.each(sheets)("$file writes no violet, lavender or pink colour", ({ css }) => {
    const found = swatches(css)
      .filter(({ rgb }) => isPurple(rgb))
      .map(({ text, rgb }) => `${text} (hue ${hueOf(rgb).toFixed(0)})`);
    expect(found, `violet / lavender / pink literals:\n  ${found.join("\n  ")}`).toEqual([]);
    expect(purpleHsl(css)).toEqual([]);
    expect(stripCssComments(css), "a named purple or pink colour").not.toMatch(NAMED_PURPLES);
  });

  it.each(sheets)("$file carries none of the retired violet and pink literals", ({ css }) => {
    const lower = css.toLowerCase();
    expect(RETIRED_LITERALS.filter((hex) => lower.includes(hex))).toEqual([]);
  });

  it.each(themes)("$name: the accent companions are one hue family, blue running to sky", ({ tokens }) => {
    for (const token of ["--accent", "--accent-2", "--accent-3", "--accent-4"]) {
      const hue = hueOf(resolve(v(token), tokens));
      expect(hue, `${token} hue`).toBeGreaterThanOrEqual(180);
      expect(hue, `${token} hue`).toBeLessThan(BANNED_HUE.from);
    }
    // `--grad-text` (the gradient headline) and `--grad-accent` read only those companions.
    for (const gradient of ["--grad-text", "--grad-accent"]) {
      const value = tokens.get(gradient) ?? "";
      const reads = [...value.matchAll(/var\((--[\w-]+)\)/g)].map((m) => m[1]);
      expect(reads.length, gradient).toBeGreaterThan(0);
      for (const read of reads) expect(["--accent", "--accent-2", "--accent-3", "--accent-4"]).toContain(read);
    }
  });

  it.each(themes)("$name: every mode colour stays out of the violet and pink hues", ({ tokens }) => {
    const purple = MODE_TOKENS.filter((mode) => isPurple(resolve(v(mode), tokens)));
    expect(purple).toEqual([]);
  });
});
