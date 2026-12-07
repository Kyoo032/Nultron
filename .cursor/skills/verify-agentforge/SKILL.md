---
name: verify-agentforge
description: Drives Nultron on local webdev (:3000 main, :3200 tester) with data-testid handles, stub runtime, SQLite in AGENTFORGE_DATA_DIR, and doctor.mjs. Use after UI or product-mode changes before claiming a settings, chat, or studio change works.
---

# Verify Nultron

Drive the real app. A green `tsc` or worker summary is not proof. Product target is `nultron-enterprise` (hosted web app and OPC desk; Personal desktop was retired on 2026-10-14 and `apps/desktop/**` was removed on 2026-11-24).

## Where am I?, Launch & Doctor

1. Run `pnpm where` (`scripts/where-am-i.mjs`) before any drive or edit. Match folder and branch to one row:
   - Main checkout / topic worktree (`main` or topic cut from `origin/dev`): `:3000` for `main` only; use an isolated `AGENTFORGE_DATA_DIR` for topic drives.
   - Tester desk (`dev`): `:3200` (`.webdev-data-chat`).
   - Anything printing `other` or mismatched folder/branch: stop and ask Rizky.
   - Never drive an instance whose checkout differs from the code you changed. Shared UI edits (`apps/web`) require proof on both `:3000` and `:3200`.
2. **Launch webdev (if `:3000` is not already listening):**
   ```bash
   unset DATABASE_URL
   export AGENTFORGE_RUNTIME=stub
   export AGENTFORGE_DATA_DIR="${AGENTFORGE_DATA_DIR:-$PWD/data}"
   pnpm --filter @agentforge/web dev
   ```
   - Never run root `pnpm dev` for UI drives: `turbo dev` also starts `apps/portal`, which exits with code 2 when `PORTAL_DATABASE_URL` is unset and tears down `@agentforge/web` with it.
   - **Runtime precedence:** `@agentforge/db` loads dotenv files in order (`../../.env`, `../../.env.local`, `.env`, `.env.local` relative to `apps/web`) and never overwrites an existing env var (`packages/db/src/client.ts`). If repo-root `.env` sets `AGENTFORGE_RUNTIME=ai`, pass `AGENTFORGE_RUNTIME=stub` explicitly in the shell command to force stub mode.
   - Ready signal: `GET http://127.0.0.1:3000/chat` returns 200 or `apps/web/server.ts` logs `listening on 127.0.0.1:3000`. Use loopback (`127.0.0.1`), never a LAN IP.
   - `tsx server.ts` has no watcher: renderer edits hot-reload, host/core edits require restarting `:3000` (only Rizky restarts `:3000`; never start a second server while `:3000` answers).
3. **Doctor first (read-only):**
   ```bash
   node .cursor/skills/verify-agentforge/scripts/doctor.mjs
   node .cursor/skills/verify-agentforge/scripts/doctor.mjs --base http://127.0.0.1:<port>
   ```
   - Precedence for target URL: `--base`, `PORT`, `AGENTFORGE_VERIFY_URL`, then `:3000` (loopback only).
   - Refuse to drive if doctor exits 1 (`/chat` non-2xx/3xx, `/api/v1/settings` non-200 or non-JSON, `/api/v1/models` non-200 or non-JSON).
   - **Hosted review instance caveat:** `doctor.mjs` does not work against `https://localhost:3443` (self-signed cert breaks Node `fetch` and signed-out `GET /api/v1/settings` returns `401`). Follow [features/login.md](features/login.md) and [features/plans.md](features/plans.md) instead.
   - **Live-keyed `:3000` guardrails:** Read doctor's `runtime` and `hasOpenai` first. With `runtime: "ai"` and a saved key, never press `save-settings`, Enter in `settings-form`, `settings-gateway-recheck`, or `settings-reset*` — saving or rechecking probes the real saved key against the gateway. Never use Hermes CLI/tokens for Nultron keys.
4. **Harness split:** Local Windows runs drive `:3000` (IDE browser or throwaway scratch Playwright script deleted after the run, never saved under `scripts/`). Cloud VMs run `pnpm test:e2e` (`apps/web/tests/e2e/foundation.spec.ts`, stub runtime). `PR validation` CI (`.github/workflows/pr-validation.yml`) runs `pnpm ci:local`.

## Harness-wide gotchas

Six traps that recur across modes. Feature recipes point back here by letter.

- **G1 — Settle before submitting forms or reading model pickers.** Clicking a `<form>` submit button (`finance-generate`, `onboarding-continue`) before React hydrates triggers a native full-page reload with no API request and looks like a swallowed error. Settle after `goto`/`reload` before clicking. Similarly, `*-studio-model` dropdowns start empty and disabled while `useJobModel` or `GET /api/v1/<mode>` loads — wait for a non-empty option list, not just the testid.
- **G2 — Failed `/stream` jobs return HTTP 200.** `streamJob` (`packages/host/src/job-stream.ts`) flushes SSE headers immediately and emits failures as `event: job.error` inside an HTTP 200 stream across `/api/v1/{research,finance,data,market}/stream`, `/api/v1/legal/matters/:id/run/stream`, `/api/v1/meetings/:id/{transcribe,minutes,run}/stream`, and `/api/v1/presentations{/open-slide,}/stream`. Assert the error testid, never the HTTP status. Exceptions: non-stream `POST` routes (`documents`, `presentations/regenerate`) return real HTTP 503, and a closed gateway gate throws HTTP 403 `gateway_blocked` before stream open with a flat JSON body (`{"error":"gateway_blocked","status":...,"message":...}`).
- **G3 — Visited studios stay mounted.** `WorkModeKeepAlive` (`apps/web/components/work-mode-keep-alive.tsx`) hides inactive studios instead of unmounting them. After visiting `/chat`, its `h1` stays first in the DOM on every other route (`page.locator("h1").first()` reads `"Chat"` on `/finance`), and hidden studio testids stay at count 1. Always assert `isVisible()` instead of count, read `locator("h1:visible")` (or scope under the studio root), and scope shared testids (`example-gallery`, `example-card`) to the active studio root.
- **G4 — Playwright hides scrollbars by default.** Headless Chromium adds `--hide-scrollbars`. For overflow/scrollbar screenshots only, launch with `ignoreDefaultArgs: ["--hide-scrollbars"]` and note it in evidence.
- **G5 — `page.route` predicates and cleanup.** Match the exact URL including the resource id (e.g. `**/api/v1/threads/<id>`): a broad `**/threads` pattern also intercepts the rail thread list request. Always `await route.continue()` / `fulfill()` and `unroute` in a `finally` block.
- **G6 — Reduced motion is a browser context setting.** Test `apps/web/app/globals.css`'s `prefers-reduced-motion: reduce` rule (`0.01ms` transitions) via `browser.newContext({ reducedMotion: "reduce" })` and `getComputedStyle(el).transitionDuration`, not CSS overrides.

## Drive, Keys, Evidence & Cleanup

- **Shell & fresh desk invariant:** `SHELL_LAYOUT` is `"chat-first"` (`agent-rail`, icon-only). A fresh throwaway `AGENTFORGE_DATA_DIR` starts with **`["chat"]` alone** (`FIRST_RUN_MODES` / `HOSTED_FIRST_DESK_MODES` in `packages/core/src/agents/product-modes.ts`). To unlock any specialist mode (`music`, `finance`, `images`, etc.) on a fresh desk, navigate to `/workspaces` (`virtual-agents-page`) and click `agent-hire` on its card in `agents-available`.
- **Handles & recipes:** Use `data-testid` attributes (never CSS classes or coordinates). Read [features/README.md](features/README.md) and the matching `features/<mode>.md` recipe before driving so every entry point is covered. Composer send finishes when `composer-send` returns to accessible name `Send` (`aria-label`). If Cursor's `data-cursor-ref` overlay steals clicks, use Chrome or Playwright directly.
- **Billed endpoints on a live-keyed desk:** With `runtime: "ai"` and a saved key, allow at most one short Chat send as live proof and mark other generations/embeddings `"not driven (paid)"` unless asked. Note that `GET /api/v1/knowledge/context?threadId=` is free (cached), whereas `GET /api/v1/knowledge/context?query=`, `POST /api/v1/education/exam`, Knowledge paste/file/URL ingest, self-check, and Map all embed and bill (only memory add and Soul save are keyless).
- **Evidence contract:** Write artifacts under `.cursor/skills/verify-agentforge/evidence/<feature>/<run-id>/` (gitignored except `evidence/README.md`). Every proof must include:
  1. **Action** — user path (`data-testid` + value), never an internal `/api/v1/*` poke substitute.
  2. **Result** — expected URL, visible testid, and text from the feature recipe.
  3. **Capture** — screenshot + accessibility snapshot (before and after for mutations), or Playwright trace on Cloud retry.
  4. **Doctor JSON** — stdout JSON block from `doctor.mjs` (up to the first blank line).
  5. **Side effect** — persisted UI state for mutations (e.g. thread in `rail-thread-list` via `agent-history-toggle`, or hired/released `agent-card` in `agents-on-desk` / `agents-available`).
- **Cleanup:** Stop only the `pnpm dev` PID you started (never kill by process/image name and never stop `:3000` if already running). Clean up threads, desks, datasets, matters, and files you created; never delete `data/agentforge.sqlite`, `data/settings.enc`, operator threads, or `.cursor/skills/verify-agentforge/evidence/`.
