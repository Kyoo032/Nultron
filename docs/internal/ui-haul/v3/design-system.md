# Nultron app design system, v3

This is the implementation contract. The prototype's `prototype/system.css` is the reference
implementation; the values below are the ones to put into `app/globals.css` (as CSS variables) and
`tailwind.config.ts`. Machine-readable tokens: `tokens.json` beside this file.

Nothing here is optional. One system: one type scale, one spacing scale, one radius family, one
button / input / card / tab recipe, one focus ring.

## 1. Type

Plus Jakarta Sans for everything; JetBrains Mono for machine text (timers, ids, filenames, sizes,
code, token counts). Why this mono: its x-height matches Plus Jakarta Sans, digits are tabular (a
counting timer does not wobble), and 0/O and 1/l/I differ.

| Token | Size / line | Use |
| --- | --- | --- |
| `--t-4xl` | 38/46 | display, empty-state hero only |
| `--t-3xl` | 30/38 | page title (`h1.h1`) |
| `--t-2xl` | 24/32 | section heading |
| `--t-xl` | 20/30 | card headline, dossier title |
| `--t-lg` | 18/28 | topbar title, lead paragraph |
| `--t-md` | 16/26 | body (default) |
| `--t-sm` | 14/22 | controls, list titles, secondary body |
| `--t-xs` | 13/20 | labels, hints, meta, badges |

Rules: nothing under 13px. Sentence case. Weights 400/500/600/650/700/750/800; headings use
`--track-tight: -0.022em`, subheads `--track-snug: -0.012em`. Body copy is 16px with 26px leading.
Numbers that can change use `font-variant-numeric: tabular-nums` (`.num`).

## 2. Colour

Brand constants (same in both themes): `--blue #1559ff`, `--blue-ink #0a3bc4`, `--sun #ffb020`,
`--coral #ff6a4d`, `--mint #13b385`, `--sky #18b6e0`.

| Role | Light | Dark |
| --- | --- | --- |
| `--bg` | `#fbfaf6` | `#0a0f1c` |
| `--surface` | `#f5f3ed` | `#0e1526` |
| `--card` | `#ffffff` | `#121a2e` |
| `--wash` | `#efece4` | `#1a2339` |
| `--line` / `--line-strong` | `#e8e5dc` / `#d6d2c6` | `#222c44` / `#2f3b58` |
| `--ink` | `#0c1222` | `#f3f5fa` |
| `--ink-2` | `#3b4357` | `#bcc4d6` |
| `--ink-3` | `#5f6677` | `#8d97ad` |
| `--accent` / hover | `#1559ff` / `#0f47e0` | `#2f64ff` / `#4775ff` |
| `--accent-ink` (text on light) | `#0a3bc4` | `#86b1ff` |
| `--accent-soft` | `#e8efff` | `#15254a` |
| `--on-accent` | `#ffffff` | `#ffffff` |
| `--bubble` / `--on-bubble` | `#13203f` / `#ffffff` | `#1d2c55` / `#f3f5fa` |

Status (semantic only, never decoration): ok `#0a7353`/`#3fd3a3`, warn `#8a5300`/`#ffc24d`,
danger `#b8321a`/`#ff8a72`, info `#0a6a86`/`#5fd0f0`, each with a `-soft` tint and a `-fill` dot.

Measured contrast (WCAG): light ink 17.9:1 on bg · ink-2 9.5:1 · ink-3 5.5:1 · accent-ink 8.3:1.
Dark ink 17.5:1 · ink-2 10.9:1 · ink-3 6.5:1 · accent-ink 8.9:1. Guard pairs:
`lib/contrast-tokens.test.ts`.

Rules: no violet, lavender or pink anywhere (the landing uses them; the app must not). Blue tints
lean toward sky (hue ≤ 223) so they never read lavender. One accent for action, selection, focus.
Status hues only inside badges, dots, meters and step checks.

## 3. Space, radius, controls, elevation

- Spacing: 4px steps — `--s1 4 · s2 8 · s3 12 · s4 16 · s5 20 · s6 24 · s7 28 · s8 32 · s10 40 · s12 48 · s16 64`.
- Radius family: `--r-xs 6` (inner chips, kbd) · `--r-sm 10` (controls) · `--r-md 14` (cards,
  popovers) · `--r-lg 20` (sheets, modals, hero cards) · `--r-pill 999`. No other values except
  circles.
- Control heights: `--ctl 40` · `--ctl-sm 32` · `--ctl-lg 48`. Phone raises base to 44.
- Elevation: `--e1` resting card · `--e2` raised (composer, hover card) · `--e3` popover ·
  `--e4` sheet/modal. One elevation increase per interaction, never more.
- Hairlines: 1px `--line`; separators inside lists use a top border, not shadows with radius.

## 4. Motion

| Token | Value | Use |
| --- | --- | --- |
| `--dur-1` | 120ms | colour on hover |
| `--dur-2` | 200ms | press, small moves, focus ring |
| `--dur-3` | 320ms | panels, popovers, messages |
| `--dur-4` | 520ms | choreography (step cascade, reveals) |
| `--ease` | `cubic-bezier(.2,.7,.2,1)` | everything |
| `--spring` | `cubic-bezier(.34,1.56,.64,1)` | mascot, send arrow, chips |

Everything animated must be readable at rest. No scroll-triggered fades on content, no parallax,
no timed tabs. `prefers-reduced-motion`: all animations rest; the mascot holds a still pose per
state; nothing stays hidden because a loop paused.

### Motion inventory (all required in the real build)

1. **Thinking.** Steps cascade: the current step runs (spinner ring), completes (check draws in,
   `pop` + `draw`), elapsed timer counts in mono, the progress rail fills. The collapsible
   "Thinking · n steps · t s" pill shows a shimmer on the label while live. When the run ends the
   mascot celebrates for ~1.4s, then idles. Empty/error step states exist.
2. **Prompting.** Composer: focus glow (5px `--glow` + border), orbiting conic border while focused,
   "kick" spring on send; send button morphs triangle→circle as text appears and to a busy square
   while running; the user bubble rises into the thread; suggestion chips stagger in.
3. **Mascot.** SVG character (blue helmet head, visor, eyes, gem, orbit ring, hands, shadow).
   States: idle (float + blink + bobbing hands), wave (hover), thinking (eyes scan, gem pulse,
   visor scanline, faster orbit, head ring spins on small sizes), celebrate (jump with squash,
   hands up, happy eyes, confetti/sparks, gem spin). Sizes ≥64 draw the full character; <64 the
   head only (the status character used in thread headers and rail brand).

## 5. Components (class API, one recipe each)

The prototype is the visual reference; the real build maps these to React primitives under
`components/ui/`. Existing `data-testid` values are public contract and never renamed.

- **Buttons** — exactly three variants: primary (blue gradient, one per view), secondary (card +
  border), ghost (transparent). Sizes sm 32 / default 40 / lg 48; square `.btn-icon`; `.btn-block`.
  States: hover lift 1px, press scale .97, `aria-disabled`, `aria-busy` (spinner), pressed/expanded.
  Destructive = secondary/ghost with `data-tone="danger"`, always behind a confirm.
- **Fields** — label above, hint below, error under the field with `aria-invalid`. Inputs 16px so
  iOS does not zoom. Search is a wrapper with icon and optional kbd hint. Focus = 1px accent border
  + 4px 16% accent halo.
- **Segmented control** — one pressed button per group; fires a change event with the value.
- **Tabs** — 44px tall, animated 2px indicator, counts as pills; arrow-key navigation.
- **Card** — one recipe: card (surface, 1px line, radius 14, e1). Parts head/title/sub/body/foot.
  A linked card lifts 2px and takes an accent-tinged border on hover. No nested cards beyond one
  level (a card inside a card must be a surface panel, not another card).
- **Stat** — label (icon optional), tabular value with optional unit, foot with delta, optional
  sparkline (2px accent stroke, area fill optional).
- **Table** — sticky header on surface, 12px uppercase-ish labels, rows with hover, `td.num` right
  aligned + tabular, `.cell-main` for title + secondary line, `tr.row-link` for navigable rows.
- **List rows** — `<ul class="list">` in a card: lead (avatar/icon tile), main title + sub, meta,
  hover-only actions (always visible on touch). 56px minimum.
- **Badges** — status only: neutral, accent, ok, warn, danger, info; optional dot; `data-live`
  pulses the dot. Never colour a badge for decoration.
- **Avatars** — 26/32/44/64, initials, optional status dot; stacks overlap by 8px.
- **Icon tiles** — 28/36/48 rounded squares, soft accent fill; the one featured thing may use the
  solid blue variant.
- **Chips** — suggestions and filters, 34px (40 on phone), pill; toggle with aria-pressed;
  removable variant with an x button.
- **Page header** — breadcrumbs (optional), h1, one-sentence description (max 68ch), actions right
  (at most one primary). Tabs follow the header.
- **Stepper** — horizontal or vertical; states done/current/todo; check replaces the step number.
- **Empty state** — mascot above, h2, one sentence saying what fills it, one primary + one
  secondary action.
- **Popover / menu / sheet / modal** — one controller. Panel 320 (sm 260, md 380, lg 480), placed
  below / below-start / above / rail / rail-end / side (560 sheet) / center (modal). Opens on
  click, closes on outside click and Esc, one at a time, focus moves in and returns to the trigger,
  aria-expanded maintained. Phone: every popover is a bottom sheet with a grab handle.
- **Toasts** — bottom right (full width on phone), dark bubble, tone icon, optional action,
  auto-dismiss; never write toast markup by hand.
- **Progress / meter / ring** — 8px linear progress, stacked meter with legend, 22px ring for the
  context percent; warn/danger tones past limits; indeterminate mode for unknown length.
- **Switch** — 42×24, thumb stretches on press, accent when on.
- **Skeleton** — shimmer blocks matching the final layout.
- **Tooltip** — `data-tip` + `data-tip-place`; rail item tooltips open to the right after 60ms in
  collapsed mode.
- **Kbd** — key hints.

## 6. Shell and navigation

- Rail has two states, `html[data-rail]`:
  - **Expanded** (default ≥1280px, 272px): brand, New chat + search, groups.
    - Work: Chat, Dashboard, Agents (with the 7 virtual agents folded behind a count), Knowledge.
    - Recent: sessions grouped Today / Earlier, "All" opens session search (⌘K).
    - Organisation: Team, Customers (badge with waiting count), Channels.
    - Connect: Connectors (MCP), Data sources.
    - Foot: account (avatar, name, plan, quota %), one-click settings gear, theme, collapse.
  - **Collapsed** (72px): icons only with right-side tooltips; the account becomes an avatar ring
    showing quota; a Sessions item appears.
  - Phone: the rail is a bottom sheet behind a menu button.
- Which pages live where: Usage and Activity sit behind the account menu (the quota ring summarises
  usage); Settings is in both the account menu and the rail gear. Rationale: daily loop in the rail,
  setup lower, account pages behind the avatar.
- Topbar: 60px, title left, page actions right; backdrop blur over the page.
- One scrollport per page area: `.page` scrolls, `.thread` scrolls, never both.

## 7. Accessibility and quality rules

- Every control named; alt text on images; visible labels; heading levels step one at a time.
- Skip link first in tab order; focus ring 2px accent offset 2; never under the header.
- 44px touch targets; nothing clipped when text scales; long strings fit at 390 (en + id).
- Reduced motion honoured everywhere.
- One system check: one button pair per view, one card recipe, one radius scale, one link look,
  at most two boxes deep.
