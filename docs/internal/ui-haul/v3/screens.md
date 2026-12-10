# Screens, v3 — structure and mapping to the real app

Each entry: what the screen shows, the states it needs, where the real copy comes from, and which
repo files it will replace. Prototype reference: `prototype/screens/<name>.html`.

Legend: **P** = prototype file · **C** = real components · **L** = locale namespaces (en + id).

---

## Chat — `prototype/screens/chat.html`

**Shows:** expanded rail; topbar (session title, live badge, answer-style picker, chat details);
thread with user bubble + attachment chip; assistant turn with mascot status head, "Thinking · n
steps · t s" pill, cascading step rows, prose, compact dossier card, message actions; composer with
attach/mic/send, suggestion chips; empty state with 132px mascot, greeting, status, four idea chips.

**States:** thread (default), empty (`?view=empty`), thinking replay (`?view=thinking`), popovers:
answer-style listbox, chat details (context meter, sources, agent sessions), dossier side sheet.
Dark, phone, collapsed rail.

**Copy:** L `chat` (`empty.hello`, `empty.headline`, `empty.status*`, composer strings),
`agents` (names/blurbs), `plans` (answer styles are Daily/Fastest/Reasoning; Starter/Pro are plans,
not the picker).

**C:** `chat-session.tsx`, `chat-composer.tsx`, `chat-turn.tsx`, `chat-header.tsx`,
`chat-hero.tsx`, `mascot-slot.tsx`, `buddy-stage.tsx`, `chat-greeting.tsx`, `tool-rows/`,
`chat-dossier-card.tsx`, `chat-*.css`.

**Must keep:** thinking cascade + timer + step states, composer glow/morph/send kick, mascot states,
dossier sheet, fit tests, context popover numbers as percentages.

---

## Dashboard — `prototype/screens/dashboard.html`

**Shows:** greeting h1, four stat cards (messages, agent runs, quota with progress, time saved with
sparklines), "Waiting on you" list with actions, "Your studios" grid, recent sessions table.

**C:** `dashboard-page.tsx`, `dashboard-page.css`. **L:** `agents` (dashboard), `usage`, `rail`.

---

## Studio frame — `prototype/screens/studio.html` (Research drawn)

**Shows:** breadcrumb topbar with agent-ready badge; prompt-first card (textarea, attach, templates
toggle, depth chip, primary action); collapsible templates grid; recent runs list; guardrail note.

**C:** all 13 studio components + `studio-minimal.css` + `dashboard-page.css`, replaced by one
`studio-frame.tsx` + `studio.css`. Each studio keeps its own prompt fields and result types.

**Still to design per studio:** Edit, Documents, Presentations, Meeting, Videos, Market, Education,
Music, Images, Legal, Finance, Data, Voice, Mascot. The frame is shared; only the composer fields,
template set and result card differ. Copy: the studio's own namespace (`research`, `finance`,
`images`, …).

---

## Agents — `prototype/screens/agents.html`

**Shows:** generalist feature card with mascot; seven specialist cards (real names and blurbs);
hire-from-brief card; guardrails row (read-only connectors, sandbox, injection scan).

**C:** `agents-shell.tsx`, `agent-home.tsx`, `agent-harness-panel.tsx`, `virtual-agents-page.*`.
**L:** `agents`.

---

## Team creation — `prototype/screens/team.html`

**Shows:** four-step stepper (Brief → Proposal → Review → Hire); team brief textarea with examples;
proposed bots with switches, chips and edit; "add another specialist"; current-team side panel;
what-hiring-does panel; guardrail note.

**States:** wizard steps, bot on/off, empty team.
**C:** `team-page.tsx`, `team-page.css`, `team-sessions-panel.tsx`, `team-bot-chat-pane.tsx`.
**L:** `team` (`brief.*`, `editor.*`, `roster.*`).

---

## Channels (omnichannel) — `prototype/screens/channels.html`

**Shows:** channels table (Telegram channel, group, WhatsApp, email) with status badges; recent
traffic stats; unified message inbox; Telegram bot setup card (token, connect, connected-as,
disconnect); privacy note; WhatsApp setup link.

**C:** `channels-page.tsx`. **L:** `channels` (`bot.*`, `list.*`, `privacy*`, `errors.*`).

---

## Customers — `prototype/screens/customers.html`

**Shows:** four stat cards (Need you, With you, Received today, Typical first reply); inbox list
with avatars and draft badges; open conversation with customer messages and an agent-drafted reply
("Drafted by Support drafter", edit before sending); approve & send; WhatsApp connect form.

**C:** `customers-page.tsx`, `customers-parts.tsx`. **L:** `customers` (`today.*`, `connect.*`).

---

## Knowledge — `prototype/screens/knowledge.html`

**Shows:** tabs Sources / Soul / Memory / Map; source stat cards; sources table (kind, pinned to,
chunks, status); soul editor with the standing instructions; memory list with edit/forget; map
panel with a hub-and-spoke SVG.

**C:** `knowledge-page.tsx`, `knowledge-graph-panel.tsx`, `knowledge-loop.tsx`.
**L:** `knowledge` (`tabs.*`, `models.*`, `memory.*`, `soul.*`).

---

## Connectors (MCP) — `prototype/screens/mcp.html`

**Shows:** four connector cards (Gmail, Drive, OneDrive, Notion) with switches, account line and
actions; boundaries list (read-only, sandbox, injection scan, subagent scope); host caps note.

**C:** `mcp-page.tsx`. **L:** `mcp` (`boundaries.*`, `connector.*`).

---

## Data sources — `prototype/screens/data-sources.html`

**Shows:** sources table (kind, used by, rows, last sync, status); query-safety, row-limit and PII
cards.

**C:** `data-sources-page.tsx`. **L:** `settings` (`dataSources`).

---

## Usage — `prototype/screens/usage.html`

**Shows:** quota percentage with progress bar; split meter with legend; weekly token bar chart;
by-model table; plan card; quota rules.

**C:** `usage-page.tsx`, `usage-panel.tsx`, `usage-range-chart.tsx`, `usage-window-label.tsx`.
**L:** `usage` (`thisKey.*`, `range.*`, `byModel.*`). **Rule:** quota is a percentage, never dollars.

---

## Activity log — `prototype/screens/activity.html`

**Shows:** filter chips; table of events with time, event, where, who, scope; blocked-action row;
retention note.

**C:** `activity-log-page.tsx`. **L:** `settings` (`activity.*`).

---

## Settings — `prototype/screens/settings.html`

**Shows:** tabs General / Agents / Team / Channels / Customers / Usage; appearance (theme, language,
rail), models (default, embedding, verifier, gateway key), storage with progress, danger erase card;
other tabs link to their pages.

**C:** `settings-page.tsx`, `settings-shell.tsx` (+ 9 `settings-*.tsx` cards), `settings-*.css`.
**L:** `settings` (296 keys — the largest). Uses one tab header extracted to
`components/shell/tab-header.tsx` (also used by the agents shell).

---

## Plans — `prototype/screens/pricing.html`

**Shows:** two plan cards (Starter, Pro with current badge), feature lists, quota explanation.
**Rule:** prices stay hidden in the prototype; show them only if the owner re-enables. When shown,
use the approved sheet (Starter Rp2.5jt/mo, Pro Rp8jt/mo incl. PPN; Pro = 3.2× tokens + bigger VPS;
free pilot on Starter only). **C:** `pricing-page.tsx`. **L:** `plans`.

---

## Sign-in — `prototype/screens/sign-in.html`

**Shows:** centered card, brand mark, email/password, Google SSO, pilot note.
**C:** `sign-in-screen.tsx`. **L:** `auth`.

---

## Not yet designed

- The other 12 studios (shared frame drawn once; each needs its fields + result).
- Portal (`apps/portal`): tenant login, billing, team — scope decision open.
- Mobile (`apps/mobile`): scope decision open.
- Legal-mode and voice-mode surfaces from the existing plan docs, if they ship inside these screens.
- Onboarding beyond the single minimal setup card.
