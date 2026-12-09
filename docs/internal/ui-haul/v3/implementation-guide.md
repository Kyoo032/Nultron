# Implementation guide — handing v3 to agents

## The one rule

The prototype is a **visual reference**, not code to copy. The real build keeps the app's React
components, its locale strings and its tests, and applies the system in `design-system.md`.
Screens are rebuilt, not pasted: the markup in `prototype/screens/` exists to answer "what should
this look like, in these states", nothing else.

## What an agent must read before touching code

1. `docs/internal/ui-haul/v3/decision.md` (note the folder: `ui-haul`) — the decision and the brand truth.
2. `docs/internal/ui-haul/v3/design-system.md` — tokens, motion, components, shell.
3. `docs/internal/ui-haul/v3/screens.md` — the screen being built, its states and file mapping.
4. `docs/internal/ui-haul/v3/prototype/system.css` — the reference values.
5. The live prototype at the artifact link in `decision.md` — visual source of truth.

## Phase order (one PR each; the app stays deployable after every merge)

1. **Foundation** — tokens in `app/globals.css` (type, space, radius, colour, motion), Plus Jakarta
   Sans + JetBrains Mono vendored, `tailwind.config.ts` mapping, `components/ui/` primitives
   (Button, Card, Field, Tabs, Badge, ListRow, Popover controller). Keep every old token name as an
   alias with today's value: nothing may reflow yet. Extend `contrast-tokens.test.ts` (new pairs,
   violet ban), `motion-*.test.ts`, `tailwind-type-scale.test.ts`, add `design-tokens.test.ts`.
   Expected diff: near-pixel-identical except violet/gradient removal.
2. **Shell & rail** — expanded/collapsed rail (272 / 72px), groups, sessions, agents, account block
   with plan + quota, phone sheet; delete legacy `app-rail.tsx` and `--sidebar`; extract
   `components/shell/tab-header.tsx`; convert the golden shell fixture to structural assertions
   (`data-testid`/`data-ui`) once.
3. **Chat** — session, composer, turn, header, pickers, cards, tool rows, **plus chat-hero,
   mascot-slot, buddy-stage, chat-greeting**. Port the thinking cascade, prompt animation and the
   four mascot states. Keep fit tests green.
4. **Agents & team** — agents page, agent home/harness, team page wizard, team sessions.
5. **Organisation** — channels, customers, activity. Then **Platform** — knowledge, MCP, data
   sources, usage. Then **Settings** (with its 9 cards) and **Plans/Sign-in**.
6. **Studios** — one shared `studio-frame.tsx` + `studio.css`; convert studios in three PRs
   (6a edit/presentations/meeting/videos, 6b market/education/music/images/legal/documents,
   6c finance/data/research/voice/mascot).
7. **Cleanup** — flip final scale values, delete aliases and dead CSS, full-app screenshot diff.

## Per-PR acceptance

- `pnpm ci:local`, `lane-guard --strict`, web vitest, `tsc -p apps/web`, Playwright e2e.
- Screenshots at 1440 and 390, light and dark, expanded and collapsed rail; phone at 390.
- en/id parity and long-string fit tests for any touched chrome; new copy lands in both locales.
- `data-testid`s never renamed; className-pinning tests rewritten to `data-ui` assertions in the
  same PR that migrates the file.
- No violet/lavender/pink literals. Contrast guards pass.
- One primary button per view; one card recipe; one radius family.

## Kickoff prompts (copy one per agent)

> **Agent 1 — Foundation**
> Read `docs/internal/ui-haul/v3/decision.md`, `design-system.md`, `screens.md` (Chat section) and
> `prototype/system.css`. Build Phase 1: tokens, fonts, `components/ui/` primitives, guard tests.
> Old token names stay as aliases with today's values; no utility renames and no value flips in this
> PR. The app must stay pixel-identical except the removal of violet/gradient accents. Run
> `pnpm ci:local` and screenshot before/after at 1440 and 390, light and dark.

> **Agent 2 — Shell & rail**
> Read the same docs, plus `prototype/system.css` rail section and `prototype/screens/chat.html`.
> Build Phase 2: expanded (272px) and collapsed (72px) rail, groups Work/Recent/Organisation/
> Connect, sessions, agents fold, account block with plan and quota, phone bottom-sheet menu.
> Delete the legacy `app-rail.tsx` and `--sidebar`. Convert the golden shell fixture to structural
> assertions. Keep every `data-testid`.

> **Agent 3 — Chat**
> Read the docs and `prototype/screens/chat.html`. Build Phase 3: rebuild the chat surface on the
> primitives, including chat-hero, mascot-slot, buddy-stage and chat-greeting. Port the thinking
> cascade (spinner → check, timer, progress rail), the composer animation (focus glow, send morph,
> send kick) and the four mascot states. Respect reduced motion. Keep fit tests and long-string
> tests green in en and id.

> **Agent 4 — Organisation & platform pages**
> Read the docs and the matching prototype screens. Convert, one PR per area and delete that area's
> CSS in the same PR: channels (omnichannel table, unified inbox, bot setup), customers (stats,
> inbox list, drafted reply, approve-and-send, WhatsApp connect), activity log, knowledge (four
> tabs), MCP connectors and boundaries, data sources, usage (percentage quota, meter, chart, model
> table). Real strings from the locale namespaces in `screens.md`; new copy in en + id.

> **Agent 5 — Team & agents**
> Read the docs and `prototype/screens/team.html` and `agents.html`. Convert the agents page, the
> team creation wizard (Brief → Proposal → Review → Hire) and the team sessions panel. Keep the
> real bot names and blurbs. Wizard state lives in the URL where the real app already does it.

> **Agent 6 — Settings, plans, sign-in**
> Convert settings (tabs General/Agents/Team/Channels/Customers/Usage + the 9 cards), the plans
> page (prices hidden unless re-enabled; approved sheet otherwise) and sign-in. Extract the shared
> tab header used by settings and agents shells.

> **Agent 7 — Studios**
> Build the shared studio frame, then convert the 13 studios in three PRs using the frame. Research
> is drawn in `prototype/screens/studio.html`; the rest follow the same structure with their own
> prompt fields, templates and result cards. Copy from each studio's namespace.

> **Verifier (run after every PR)**
> Check: token aliases unchanged unless the PR is Phase 7; violet/lavender/pink absent; contrast
> guards pass; 1440/390 light/dark screenshots reviewed; en/id fit tests; no renamed `data-testid`;
> one primary per view; one card recipe; reduced motion rests everything; thinking/composer/mascot
> motion present in chat. Report FAILs with file:line.

## Guardrails for every agent

- Never copy prototype HTML into app code; rebuild with the app's components.
- Never invent testimonials, figures or customer names presented as real. Demo content stays
  plausible and labelled where the app labels it.
- Never claim a price, quota in money, or a feature the product does not have. Quota is always a
  percentage.
- Never touch the marketing sites to "match" the app; the landing is the brand reference, not code
  to import.
- Do not commit or push unless the operator asks.
