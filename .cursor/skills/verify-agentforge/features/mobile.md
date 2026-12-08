# Mobile

There is no built Nultron iOS or Android app. No App Store / Play listing, no Capacitor or Cordova project, no mobile electron-builder target, nothing to install or drive. A phone browser pointed at a LAN `:3000` is **not** a product surface — a local run binds `127.0.0.1` (`apps/web/server.ts:146-147`; a non-loopback `BIND_HOST` is honoured only when `AGENTFORGE_SERVER` is set, `apps/web/lib/bind-host.ts:15-26`). An Android-first Expo client **is** planned in-repo under `apps/mobile` — rules only today (`apps/mobile/AGENTS.md:3` "Status: **rules only** (2026-09-07). No app code yet."), scoped as a direct gateway client, never part of the desktop installer (`apps/mobile/AGENTS.md:7` and the plan `docs/internal/mobile-android-plan.md:7`; `docs/mobile.md:11` says only that it is paused; `apps/mobile/AGENTS.md:8` re-scopes a future phone client to target the hosted app, not a LAN desktop). Until app code lands, mobile is `verified-unreachable (no mobile app)` on every run.

Product: retired-desktop · Instance: none (no mobile build; retired with the desktop lane)

## Sub-features

- `mobile-none` — no mobile build, no store package, no `--mobile` doctor flag.
- `mobile-lan-not-product` — opening Chat from a phone on the LAN is out of scope and must fail (loopback bind). Do not “fix” that by binding `0.0.0.0`. The hosted web app is reachable from a phone browser in principle (`docs/mobile.md:9`), but that is untested and unsupported, and it is a different surface from a LAN `:3000`; neither is a mobile build.
- `mobile-narrow-web` — not a mobile build. The Chat composer sizes to its own container (CSS container queries, `globals.css:915-918`, `@container composer` at `:1089`, `:1097`, `:1103`, `:1181`) and the empty-state intent cards use a plain `auto-fit` grid (`repeat(auto-fit, minmax(min(16rem, 100%), 1fr))`, `:1221-1225`, no `@container`), which is the base a phone layout would stand on. It is driven on webdev at a phone-sized viewport (Browser pane `resize_window` preset `mobile`, 375 x 812, then `desktop`), never from a phone on the LAN. The recipe is [chat.md](./chat.md), "Composer layouts", plus "Thinking chevron" and "Gutters": at a phone viewport the Chat header, message list and composer share a 12px side gutter (`--chat-gutter`). A pass there is a Chat layout pass, not mobile coverage. At that width the rail is collapsed, so `desk-buddy-dock`, `desk-buddy-chip` and `product-brand` are absent (see Gotchas).

## How to get to it (user POV)

- You cannot. There is no mobile install path. Use webdev (`http://127.0.0.1:3000`). The packaged desktop app is retired (its loopback port is ephemeral, not 3000). Product copy is Nultron and the gateway is Toko Token; do not invent another gateway brand for a mobile app.

## Driving it with the Nultron harness

Preconditions:

- **No mobile app ships**, so there is nothing to launch: no store build, no mobile electron-builder target, no `--mobile` doctor flag.
- The product binds `127.0.0.1` unless this is a hosted server (`apps/web/server.ts:146-147` — `server.listen(port, host, …)` with `host = resolveBindHost(process.env)`, imported at `:14`; `apps/web/lib/bind-host.ts:15-26` returns loopback when `BIND_HOST` is unset and throws rather than let a local run go LAN-wide without `AGENTFORGE_SERVER`), so a phone on the LAN cannot reach a local webdev by design.
- `apps/mobile/` holds **rules only** for a paused Android-first Expo client and nothing drivable (`git ls-files apps/mobile` → `AGENTS.md`, `CLAUDE.md`; `apps/mobile/AGENTS.md:3` "Status: **rules only** (2026-09-07). No app code yet."). Read those rules before touching anything mobile; do not start a mobile toolchain to satisfy this file.
- A driver marks mobile `verified-unreachable (no mobile app)` and moves on.
- Doctor with no args is webdev. Doctor `--desktop` is packaged desktop. There is no `--mobile`.

- **Confirm docs only.** This file, [`docs/mobile.md`](../../../../docs/mobile.md) and `apps/mobile/AGENTS.md` exist; `apps/mobile` holds no app code (`git ls-files apps/mobile` → `AGENTS.md`, `CLAUDE.md`). `apps/desktop/package.json` `build` (opens at `:34`) has `win` (`:112`), `mac` (`:123`) and `linux` (`:145-160`), then `publish` (`:161`), and and no ios/android/capacitor target.
- **Do not** point a phone at `http://<lan-ip>:3000`. Drive `127.0.0.1` only.
- **Record.** Mark `mobile-none` and `mobile-lan-not-product` `verified-unreachable (no mobile app)`, not a Cloud or Windows fail.

## Gotchas

- Binding `0.0.0.0` or advertising a LAN URL to “support phones” would violate the local-run rule (`127.0.0.1`; `resolveBindHost` refuses a non-loopback `BIND_HOST` unless `AGENTFORGE_SERVER` is set).
- Do not invent a mobile Electron target to make this file green, and do not add Capacitor or Cordova at all.
- React Native / Expo work is not forbidden outright any more — it is fenced to `apps/mobile` and governed by that folder's `AGENTS.md`. Nothing mobile belongs in `apps/web`, `apps/desktop`, `packages/*` or the installer.
- This Windows checkout cannot run Apple's Simulator; iOS is after Android either way (`docs/mobile.md:11`).
- `pnpm desktop:dev` on :3000 is still webdev, not a phone preview.
- **Tester (`:3200`), since 2026-10-20:** under 768 px there is no strip. `agent-rail` has `data-menu` and is a full-width bar on top (`rail-bar`, with `rail-menu` and `rail-bar-name`); `rail-menu` opens the named list as a drawer over the page. `chat-context` and `chat-usage` are reached through `agent-harness-toggle`, in the panel's `agent-harness-this-chat` section. See [`virtual-agents.md`](./virtual-agents.md). The two lines below describe `main`.
- A narrow viewport on chat-first `:3000` renders `agent-rail` as a phone bottom sheet at `<= 768px` (`RAIL_PHONE_QUERY`, `apps/web/lib/agent-rail-state.ts:5-6`, `apps/web/components/agent-rail.css`) and collapses to a 72px icon strip below `1280px` (`--rail-c: 72px`, `apps/web/components/agent-rail.tsx:492-500`; legacy 68px `AppRail` was retired in v3 Phase 2). The composer takes the full viewport width on phones minus the phone gutter (`--chat-gutter: var(--space-3)` inside `@media (max-width: 639px)` in `apps/web/app/globals.css`). That is the layout `mobile-narrow-web` drives; it does not make `mobile-none` reachable, and the record above does not change.
- On a collapsed rail (`72px`), `rail-brand-name` is omitted (`apps/web/components/agent-rail.tsx:533-541`), keeping only the brand mark inside `rail-brand` (`:525`), and `DeskBuddyDock` returns null (`apps/web/components/desk-buddy.tsx:188-190`) so `desk-buddy-chip` is absent (`apps/web/lib/desk-buddy-state.ts:106-108`). A count of 0 for those at narrow width is the design, not a regression; assert them on an expanded desktop rail.
- At 375px the handles a driver may assert (chat-first shell, driven 2026-10-12 at 375 x 812 and 320 x 700): `agent-rail` is 56px wide (`data-rail="min"` is hard-coded, so assert the width, not the attribute); `rail-collapse`, `rail-expand`, `rail-resize`, `product-logo`, `workspaces-switcher` and `chat-header-menu` are count 0; `rail-footer` is present; `chat-header` is 56px tall with the name, `tier-picker` and three icon controls and `chat-header-controls` not visible on the empty Chat; the composer is 279px wide at 375 and 224px at 320; the page has no horizontal scroll. Other places that say "no mobile target": root `AGENTS.md`, `apps/desktop/README.md`, `apps/desktop/platform/macos/AGENTS.md`, and `webapp-deploy/.dockerignore:57-58`. `apps/mobile/AGENTS.md:3` warns that adding a `package.json` there puts it in the pnpm workspace (`apps/*`) and in Turbo.
- **(The rail handles in this note are the `"modes"` layout.) Driven 2026-10-05 (maintain3).** `git ls-files apps/mobile` listed exactly `AGENTS.md` and `CLAUDE.md`. On `:3000` at 375 x 812: `[data-rail]` `min`, `desk-buddy-dock`, `desk-buddy-chip`, `product-brand`, `rail-collapse` and `rail-resize` count 0, `rail-expand`, `product-logo`, `app-main-panel`, `workspaces-switcher` and `rail-footer` present, the composer 267 px wide with a 12 px `--chat-gutter` and no horizontal page scroll. `mobile-none` and `mobile-lan-not-product` stay `verified-unreachable (no mobile app)`.
- **Driven 2026-10-09: `mobile-none` and `mobile-lan-not-product` stay verified-unreachable (no mobile app).** `git ls-files apps/mobile` still lists only `AGENTS.md` and `CLAUDE.md`.
- **Driven 2026-10-16 on a throwaway stub webdev desk, 375 x 812.** The Chat header and the composer show, and the page has no horizontal scroll. `mobile-none` and `mobile-lan-not-product` stay `verified-unreachable (no mobile app)`. Evidence: `evidence/mobile/2026-10-16-maint/`.
