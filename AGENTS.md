# Nultron

This file is the source of truth for coding agents working in this repository. Personal vault notes outside the repo are for Rizky, not domain rules here.

## Where am I?

Run `pnpm where` (`scripts/where-am-i.mjs`) before any edit. If it exits 1, or if your folder and branch violate a row below, stop and ask Rizky. Install the push guard once per clone with `pnpm hooks:install` so every worktree shares it.

| Folder | Branch | Role | Webdev |
|---|---|---|---|
| `C:\Users\rizky\Documents\nultron` (or `agentforge`; Linux: `/home/kyo/omen-docs/Documents/nultron`) | `main` | Production reference. No direct pushes. | `:3000` |
| `C:\Users\rizky\Documents\agentforge-chat` (or the older `C:\Users\rizky\agentforge-chat`; Linux: `/home/kyo/omen-docs/Documents/agentforge-chat`) | `dev` | Integration and private preview. Accepts reviewed topic PRs. | `:3200` |
| `nultron-<topic>` or `agentforge-<topic>` worktree | Topic branch cut from `origin/dev` | Build and test one change. Do not use the main or preview desk's data for topic tests. | Isolated data |

A folder outside this table prints `other`. Verify the branch before starting work there. Do not deploy from an ad hoc clone. `scripts/where-am-i.mjs` recognizes the integration row only when `dev` lives in a folder named `agentforge-chat`; an arbitrary T3 worktree folder is not the preview desk.

## Where a change goes

| Change type | Cut branch from | Pull request to | Required before merge |
|---|---|---|---|
| Feature, UI/UX, bug fix, security work, or docs | `origin/dev` | `dev` | Review and `pnpm ci:local` |
| Production promotion | `dev` itself | `main` | Preview of the exact candidate commit, `pnpm ci:local --formal`, and Rizky's approval |

`main` and `dev` are the only long-lived branches. Delete topic branches after their changes and local work are accounted for. Merge the promotion PR without squash or rebase so `main` retains the tested `dev` history. If `main` advances independently, sync it into `dev` and reverify the preview before promotion.

`dev` is the only source for hosted previews. `main` is the only source for production deploys. Preview must use separate credentials, storage, and volumes; never reuse production data or the retired preview volumes. See the [deployment and promotion checklist](docs/internal/maps/release-and-sync-lanes.md). Merging into `dev` triggers `Hosted deploy` (`Preview rollout`) on the Dell deploy runner; promoting `dev` to `main` (always a merge commit, never squash/rebase) triggers `Hosted deploy` (`Production rollout`) only after preview verification, `pnpm ci:local --formal`, and Rizky's explicit go.

Rules that always apply:

- Read [`docs/internal/release-targets.md`](docs/internal/release-targets.md) first and name the target your task serves. The one active ship target is `nultron-enterprise` (hosted web app and OPC desk). Nultron Personal (Electron) was retired on 2026-10-14 (`Kyoo032/Nultron-Desktop` archived), and `apps/desktop/**`, desktop scripts, retired desktop skills, and the Electron web bridge were deleted on 2026-11-24 (DFIND-139).
- Always run `git fetch origin` and branch from `origin/dev` (never a stale local branch or an integration scratch branch such as `verify/*`) before cutting worktrees, allocating new `SR-###` IDs in `docs/internal/security-register.md`, or numbering DB migrations (`packages/db/drizzle/00XX_*.sql`).
- Never release from `dev`, a topic branch, or an ad hoc Cloud VM clone.
- Shared code and copy never hard-code `Toko Token`. Read `gatewayName` and `productName` instead. `Nultron` may appear in this repo because it is the Nultron core.
- `Kyoo032/hyp-ai` is a standalone codebase. Nothing syncs between it and `Kyoo032/Nultron`.
- Include a `Lanes:` line (using `enterprise` and/or `tester` from [`lanes.json`](lanes.json)) in PR descriptions and commits touching protected files.
- Never commit or push unless Rizky asks.

## Standard multi-agent delivery workflow

Every non-trivial change follows this end-to-end pipeline:

1. **Sync and keep branches clean.** Run `git fetch origin` and `pnpm where`, then cut a fresh topic branch or worktree from `origin/dev`. Keep `main` and `dev` as the only long-lived local branches; tag unmerged local experiments (`archive/<name>-YYYY-MM-DD`) before pruning stale branches or clean merged worktrees.
2. **Parallelize with pstack worktrees.** Do not solo multi-domain tasks. Split independent work by disjoint owned file sets across isolated `worktree` delegates routed per [`.claude/rules/pstack-models.md`](.claude/rules/pstack-models.md) (never fast mode, never `claude-fable-*`). Paste [`.cursor/skills/change-agentforge/preamble.md`](.cursor/skills/change-agentforge/preamble.md) at the top of shared-code prompts.
3. **Close invariants with property tests and docs.** Turn every fixed security, parser, crypto, or PII bug into a deterministic or `fast-check` property test (`*.property.test.ts`). In the same branch, record findings (`SR-###`) in [`docs/internal/security-register.md`](docs/internal/security-register.md), refresh every touched map in [`docs/internal/maps/`](docs/internal/maps/README.md), and append a `Lanes:` entry to [`docs/internal/unreleased.md`](docs/internal/unreleased.md).
4. **Run the 3-vendor `interrogate reviewers` panel.** Integrate all worktrees onto one clean topic branch, then run read-only cross-vendor review on `dev..HEAD` using the `interrogate reviewers` roster in [`.claude/rules/pstack-models.md`](.claude/rules/pstack-models.md). Fix valid Critical, High, Medium, and Low findings directly with regression tests before pushing.
5. **Verify locally and keep formal checks in sync.** Run `pnpm verify:paid-gate` (when touching guarded run/media paths), `pnpm lane-guard`, `pnpm formal:sync-check` (if a covered TLA+ file moved, verify via pinned TLC — locally or in `eclipse-temurin:17-jre` — and update `Sync commit:` only after TLC passes), `pnpm sandbox:build`, and `pnpm ci:local`. Cite `.ci-local/<timestamp>/summary.md` in the PR.
6. **Ship through `dev` → preview → `main` → production.** Push and open a topic PR to `dev` (with `Lanes:`), wait for Dell `PR validation` (`checks`) and Devin Review, fix valid comments, and merge to `dev`. Confirm `Hosted deploy` (`Preview rollout`) passes for that exact `dev` SHA, then open or update the `dev` → `main` promotion PR, wait for `PR validation` (`pnpm ci:local --formal` + preview evidence gate) and Devin Review, merge with a **merge commit** (no squash/rebase) on Rizky's go, and verify `Hosted deploy` (`Production rollout`) completes cleanly. Promote small and often: when `lane-guard` (pre-push) prints `NOTE promotion`, the dev → main diff is past the Devin Review budget, so promote before merging more into `dev`. Keep each topic PR well under that budget too; split big work into stacked PRs. The prevention, probe, and zero-force-push recovery workflow is in [Moving dev to main within Devin Review's size limit](#moving-dev-to-main-within-devin-reviews-size-limit).

## Product direction and boundaries

Nultron is a chat-first workbench for a one-person company (OPC). One owner works with built-in harnesses and virtual agents inside one desk (`SHELL_LAYOUT = "chat-first"` in [`packages/core/src/agents/product-modes.ts`](packages/core/src/agents/product-modes.ts)).

- **14 built-in harnesses.** `chat`, `documents`, `research`, `finance`, `data`, `market`, `legal`, `meeting`, `images`, `videos`, `music`, `edit`, `presentations`, and `education`. Do not add new product modes, harnesses, rail entries, or packs without Rizky's explicit approval.
- **Prompt first.** Every harness starts from one prompt box with optional files, puts results before controls, and preserves user edits during regeneration. Put capability in the harness, not in upfront setup forms.
- **Fresh desk invariant (hard rule).** Every fresh install starts with `["chat"]` alone (`FIRST_RUN_MODES` and `HOSTED_FIRST_DESK_MODES` in `packages/core/src/agents/product-modes.ts`), enforced by `packages/host/src/first-run-modes.test.ts` and `packages/db/src/first-desk-modes.test.ts`. Never rewrite an existing desk. Specialist agents are managed on `/agents` (and `/agents/:agentId`); `/workspaces` and `/team` redirect to `/agents` in chat-first layout, and Chat invokes specialist work inline.
- **Custom-agent builder stays parked.** `/studio/**` redirects to Chat. Do not build a custom-agent builder or team workspace board here.
- **Industry-neutral kernel.** Schema, APIs, and core packages must not contain `student`, `course`, or campus nouns. Optional templates live in `packages/university`, `packages/marketing`, and `packages/legal`.
- **Entitlements.** Routines are free on every plan. Cloud computer / VPS access requires a paid plan. The host enforces entitlements from the portal; the renderer only displays state.
- **Tenancy and privacy.** Every row belongs to a tenant, enforced by the host. On hosted desks, Chat knowledge cards are visible only to the thread owner (`knowledge-visibility.ts`), and each person's chat upload folder is private.
- **Single-process SQLite architecture.** The hosted app runs one Node process against one SQLite file (`data/agentforge.sqlite` or `AGENTFORGE_DATA_DIR`) with local file storage (`webapp-deploy/k8s/` pins one app pod with `strategy: Recreate`). Do not migrate the product database to Postgres or multi-replica scaling without Rizky's explicit go.
- **Public copy rule.** On public pages, Nultron is "coming soon". Never publish GitHub download links, public preview links, or "closed beta" / "testers" copy on public marketing sites.

## Repository layout

```text
apps/web                 Vite + React Router renderer and Express product server (server.ts)
apps/web/locales         en/ and id/ JSON catalogs across 33 namespaces
apps/portal              Standalone portal control plane (Postgres via PORTAL_DATABASE_URL; HTTP only, never imported by product)
apps/mobile              Planning rules only (apps/mobile/AGENTS.md); no shipped mobile app
packages/core            AgentRuntime, tools, product-modes, harness/modes, providers, security (PII, redact, outbound guard), mcp, voice, inbox, channels, finance, market, locale, output-language
packages/host            HTTP adapter, router, handlers, job harnesses, audit, data-sources, public-api, mcp, voice, delegation, channels (Telegram, email), inbox (WhatsApp), code-runner (WASM), file-extract, components, renderers, auth, eval
packages/db              Drizzle SQLite schema, ensureSchema migrations, vault-key.ts, reset.ts
packages/legal           Optional Legal pack templates
packages/marketing       Optional Marketing pack templates
packages/university      Optional University pack templates
webapp-deploy            Dockerfile, Compose stack, K8s manifests (k8s/), AEAD backup and restore scripts
docs/                    Public docs and docs/internal/ (release-targets, security-register, unreleased, subsystem maps in docs/internal/maps/)
scripts/                 ci-local, lane-guard, where-am-i, release-web, formal checks, map-rot, sandbox build
.cursor/skills/          change-agentforge, verify-agentforge, chat-run-settle, verify-paid-media-gate, verify-gateway-key-isolation
```

Gitignored local directories:

- `.ref/` holds read-only third-party reference repos (`OpenMausBot`, `hermes-agent`). Take ideas only, never copy code, and never read or copy from `OpenMausBot/enterprise/`.
- `nultron-files/` holds non-code working assets (media, brand kits, deploy decks, `release/nda-terms.txt`). Never `git add` it.

## Subsystem invariants

### Gateway gate, auth, and BYOK

- **Advisory gateway gate.** [`packages/host/src/gateway-gate.ts`](packages/host/src/gateway-gate.ts) owns `allowed` (`gateway-gate.json`, 7-day offline grace, 3 s validation budget). Every gateway-calling route checks `requireGatewayAllowed()` and returns `403 gateway_blocked` when closed. The renderer branches only on `allowed`. Stub runtime reports `status: "stub", allowed: true`.
- **Pinned gateway endpoint.** The default endpoint is pinned to `https://api.tokotokenai.com/v1` and hidden from onboarding and Settings. `AGENTFORGE_GATEWAY_URL` is a dev/test hook ignored in production.
- **Two gateway account groups (Rizky, 2026-11-26).** Toko Token AI (`https://api.tokotokenai.com/v1`) is always the main group and the default for the owner desk, the testers, and every new desk. Pusat Token AI (`https://www.pusattokenai.com/v1`) is a second group that is assigned one account/desk at a time — on the live hosted app via portal `account set-endpoint --gateway-endpoint https://www.pusattokenai.com/v1 --key-stdin` plus `AGENTFORGE_GATEWAY_NAMES` (`pusat01`–`pusat05`), or on standalone preview desks via `PREVIEW_ASSIGNED_GATEWAY_ENDPOINT` + `AGENTFORGE_GATEWAY_NAME="Pusat Token"`. Always use the `www` host, because bare `pusattokenai.com` has no DNS A record. Never make Pusat the default, never repoint the owner or tester desks to it, never hard-code either gateway in shared code, and never put a key from one group into a desk of the other.
- **Assigned-endpoint self-service keys (Option 1a, SR-297).** On the hosted server (`AGENTFORGE_SERVER=1`), a user whose account is assigned to a second gateway group (e.g. `pusat01`–`pusat05` on `https://www.pusattokenai.com/v1`) can paste, rotate, roll back, and clear their own gateway key in Onboarding/Settings. Those keys live per `(userId, assignedEndpoint)` inside sealed settings (`users[userId].endpointKeys[endpoint]`, `packages/host/src/settings-store.ts`), never in org-shared `settings.openaiApiKey`. Pre-save probes (`resolveKeyProbeEndpoint`), rollback probes, and live gate checks must always target `gatewayEndpointFor(settings, tenant)` — the assigned endpoint — and never redirect back to `pinnedGatewayBaseUrl()`. Precedence: a newer operator-issued Portal key (new fingerprint) supersedes the stored user record; clearing writes a `cleared: true` + `portalKeyFingerprint` tombstone so a stale Portal key never revives; coworkers on the same org and endpoint stay strictly isolated; and the org `settings.openaiApiKey` never resolves onto an assigned endpoint, including in `hasLiveProvider` (`packages/core/src/secrets.ts`).
- **Portal login.** `apps/portal` is reached over HTTP via `AGENTFORGE_PORTAL_URL`. The Enterprise deploy bundle defaults `PORTAL_SIGNIN_MODE=password`; unset defaults to e-mailed one-time codes. Access tokens stay in host memory only; refresh tokens live in sealed `session.enc` (`HKDF(wrapKey, "session-v1")`). Tokens never reach the renderer. Never add a password or account stack inside `apps/web` or `packages/host`.
- **Main hosted app vs retired preview desks (cut over 2026-12-01, `47b09970`).** `https://app.nultron-ai.xyz` + `https://portal.nultron-ai.xyz` is now the main Nultron hosted web app (`AGENTFORGE_SERVER=1` + `apps/portal`, CSP from `packages/host/src/security-headers.ts` and `webapp-deploy/Caddyfile`, deployed in `/opt/nultron/` on `43.165.195.135`; `https://nultron-ai.xyz` keeps the static marketing site with `/login` and `/app` redirecting to `app.nultron-ai.xyz`). All 16 closed-beta accounts (`nultron`, `tester01`–`tester10`, `pusat01`–`pusat05`) were migrated zero-friction from the retired single-desk preview containers (the 16 stopped preview volumes remain untouched as cold reference copies). Standalone preview mode (`!serverMode` behind `PreviewGate` in `apps/web/server/preview-gate.ts`) remains supported in code for local/isolated testing.
- **Provider key resolution.** [`packages/core/src/secrets.ts`](packages/core/src/secrets.ts) (`resolveProviderKeys`) is the single bearer resolution path. BYO gateway keys remain the floor. Multi-provider BYOK (`packages/core/src/providers/registry.ts`) is server-mode only with pinned provider base URLs. OpenRouter's `provider.zdr: true` is sent only to OpenRouter, never to Toko Token.

### Secrets, at-rest encryption, and PII

- **At-rest encryption.** Settings, portal sessions, message bodies, tool I/O, knowledge vector bodies, and knowledge graph labels are sealed with AES-256-GCM under `AGENTFORGE_SECRETS_KEY` (env / secret manager; local fallback `data/.master-key`), with SQLite `secure_delete` enabled and wrap-key rotation in `scripts/rotate-wrap-key.ts`. Backups use AEAD `NAEAD001` GCM with legacy CBC restore detection in `webapp-deploy/scripts/restore.sh`.
- **Outbound PII masking.** [`packages/core/src/security/pii.ts`](packages/core/src/security/pii.ts) and [`pii-id.ts`](packages/core/src/security/pii-id.ts) mask identifiers including Indonesian NIK, NPWP, phones, and bank accounts. Redaction must never mask financial figures (`restoreFinanceAmounts` in `packages/host/src/finance-privacy.ts`).
- **Transport and external egress.** Remote inference, portal, and channel URLs must be HTTPS (`http://` is allowed only for loopback). Telegram (`packages/host/src/channels/`) is pinned to `api.telegram.org` and pull-only (`getUpdates`, no inbound webhook).
- **Security register.** Record every security finding (or verified non-issue) in [`docs/internal/security-register.md`](docs/internal/security-register.md) in the same change with `file:line` evidence, severity, status, and gate.
- Never process Nultron keys with Hermes tools or Hermes dashboard tokens.

### Sandboxed MCP, voice, and delegation

- **MCP connectors.** Gmail, Google Drive, OneDrive, and Notion (`packages/core/src/mcp/`, `packages/host/src/mcp/`) run strictly read-only. Write, delete, and harness mutation actions are blocked before any network call. `query` and `resourceId` pass through `currentOutboundGuard()` (fail-closed inside `inToolCall`), and changing an endpoint URL requires a fresh access token.
- **Team sessions and voice.** Delegated subagent runs (`packages/host/src/delegation/`) track child sessions per desk and enforce connector `allowSubagents` policies. Interactive voice (`packages/core/src/voice/`, `packages/host/src/voice/`) enforces outbound PII masking on talker payloads.

### Finance, extraction, code runner, and modalities

- **Deterministic Finance.** `packages/core/src/finance/` computes all financial figures deterministically (`number-guard.ts`, `stated-facts.ts`). Models write narrative and labels only; they never invent amounts.
- **Local file extraction.** `packages/host/src/file-extract/` uses `@firecrawl/anydoc` with magic-byte checks and 25 MB / 20 s limits. **No hosted OCR, ever** (`no-hosted-ocr.test.ts` enforces this).
- **Component installer.** `packages/host/src/components/` fetches native dependencies only from pinned URLs and sha512 hashes in `manifest.ts`. Never ask users to install binaries manually.
- **Code runner.** `packages/host/src/code-runner/` executes Python (Pyodide) and JavaScript (QuickJS) in WASM. On hosted deployments, `run_code` stays off unless `AGENTFORGE_CODE_RUNS=on`.
- **Fail-closed modalities.** Wrong content types on `/runs/text|image|video` return `400`, never silently drop content.

### Locale (`en` / `id`)

- Primitives live in [`packages/core/src/locale.ts`](packages/core/src/locale.ts) (`APP_LOCALES = ["en", "id"]`, default `"en"`).
- Catalogs live in `apps/web/locales/{en,id}/<namespace>.json` across 33 namespaces (`ls apps/web/locales/en`). Add every new UI key to both `en` and `id` in the same change and keep `apps/web/lib/*locale*.test.ts` green. No hardcoded English literals in product JSX.
- Job harnesses read `localeForRun()` (`packages/host/src/run-context.ts`) and apply `withOutputLanguage()` (`packages/core/src/output-language.ts`) or the mode-specific locale helper.

## Guardrails, maps, and formal checks

- **Change workflow.** Follow [`.cursor/skills/change-agentforge/SKILL.md`](.cursor/skills/change-agentforge/SKILL.md). Paste [`preamble.md`](.cursor/skills/change-agentforge/preamble.md) at the top of subagent prompts for shared code.
- **Lane guard.** `pnpm lane-guard` (`scripts/lane-guard.mjs`) blocks on never-promote paths, protected files without a `Lanes:` line, and `Toko Token` literals in shared code. Unrefreshed map pages warn by default and fail under `--strict`.
- **Subsystem maps.** [`docs/internal/maps/`](docs/internal/maps/README.md) holds the subsystem map pages (`ls docs/internal/maps/*.md` excluding `README.md`). Read the relevant map before editing, and refresh the map (`Last verified` line and citations) plus its matching `.cursor/skills/verify-agentforge/features/<feature>.md` recipe in the same PR.
- **Paid media gate.** Run `pnpm verify:paid-gate` before merging changes to SR-167 run gates, `image_generate` / `video_generate`, `media-permission.ts`, `invoke-guarded.ts`, `ai-sdk-runtime.ts`, `delegation.ts`, `paid-media-body.ts`, `runs.ts`, or any new `runtime.execute()` entrypoint.
- **Gateway key isolation.** Run `pnpm verify:gateway-key` (and `--teeth` for mutation proof) before merging changes to assigned-endpoint routing, provider key resolution (`packages/core/src/secrets.ts`), settings key save/rollback/clear (`packages/host/src/handlers/settings.ts`, `settings-store.ts`), or any `withAssignedGatewayEndpoint` call site (SR-216 / SR-290 / SR-297).
- **Formal checks.** Run `pnpm ci:local --formal` (Java 11+ + pinned TLC; [the local CI recipe](.cursor/skills/verify-agentforge/features/local-ci.md)) before merging or promoting. It requires `formal:sync-check`, `formal:settle`, `formal:settle:hazard` (TLA+ model, [`.cursor/skills/chat-run-settle/SKILL.md`](.cursor/skills/chat-run-settle/SKILL.md)) and the Vitest proofs `formal:paid-gate` and `formal:gateway-key`. The default `ci:local` reports `formal:sync-check` drift as advisory and does not run the proofs.
- **Model routing.** Per-role pstack model choices live in [`.claude/rules/pstack-models.md`](.claude/rules/pstack-models.md) (and each harness's own global rule file). Do not duplicate model tables here.

## How to run and test

Requirements: Node >= 22, `pnpm@9.15.9` (use `pnpm.cmd` in Windows PowerShell if `.ps1` scripts are blocked, or `npx pnpm@9.15.9` if corepack hits EPERM).

```bash
pnpm install
pnpm sandbox:build                  # required before local CI in a fresh checkout
pnpm --filter @agentforge/web dev   # http://127.0.0.1:3000 (webdev alone)
pnpm test                           # Vitest across all packages via Turbo
pnpm lint                           # Biome check (do not add ESLint or Prettier)
pnpm ci:local                       # Full local CI suite
```

- **Local webdev (`:3000`).** Check `GET http://127.0.0.1:3000/api/v1/workspaces` before launching a server. Do not start a second port while `:3000` responds. Root `pnpm dev` also starts `apps/portal`, which exits if `PORTAL_DATABASE_URL` is unset. Vite hot-reloads renderer edits; `tsx server.ts` requires a manual restart after host or core edits.
- **Local CI is the CI.** The `PR validation` workflow repeats local CI on PRs to `dev` and adds the formal checks for promotion PRs to `main`. Run the local checks before asking for review. Run `pnpm ci:local` (`node scripts/ci-local.mjs`) before PRs or merges and include `.ci-local/<timestamp>/summary.md` in the PR. Required steps cover `where-am-i`, `lint`, `tsc` across all 8 workspaces, Vitest across all 8 workspaces, `node --test` on `scripts/`, `bundle:plan-guard` (no price, retired package name, or dollar quota in the built web bundle), `audit:deployed`, `lane-guard`, and `sandbox:integration`. Nix checks (`pnpm ci:nix`, `pnpm ci:nix:fast`) are also available where Nix is installed.
- **Playwright E2E.** `apps/web/tests/e2e/foundation.spec.ts` (`pnpm test:e2e`, stub runtime) runs on Cloud VMs (configured by [`.cursor/environment.json`](.cursor/environment.json), no Docker, no live gateway keys). Do not block local Windows runs on `pnpm test:e2e`.
- **Database migrations.** Canonical path is `drizzle-kit generate` in `packages/db` plus app-side `ensureSchema` on SQLite open (`pnpm db:push` is optional). `PORTAL_DATABASE_URL` (Postgres) belongs only to `apps/portal`, never to the product database (`DATABASE_URL`).

## Releases and repos

- **`Kyoo032/Nultron` (private, this repo).** The only local checkout and source repository.
- **`Kyoo032/Nultron-Releases` (private).** Enterprise deploy bundles (`compose.yml` pinned to `ghcr.io/kyoo032/nultron-ent:<tag>` and `nultron-portal:<tag>`, `.env.example`, `DEPLOY.md`, `Caddyfile`) and GitHub Releases (`ent-YYYY.MM.DD`). Written only by `node scripts/release-web.mjs --tag <tag> --sha <sha>` (run `--dry-run` first). Requires `docs/public/<tag>-notes.md` and local `nultron-files/release/nda-terms.txt`. Never publish source code, `docs/internal/` paths, or AI/agent marks (`scripts/release-marks.mjs`).
- **`Kyoo032/Nultron-Desktop` (archived).** Retired Personal desktop releases (`0.15.1` final).
- **`webapp-deploy/`.** Source Dockerfile, Compose stack, K8s manifests (`k8s/`), and backup/restore scripts. Do not invent a third deploy path.

## Deploy targets and rollouts

Three stacks, each isolated (own volumes, own `.env`). Never point one at another's data.

| Target | Where | Serves | Image tag |
|---|---|---|---|
| Local pilot | Dell G15, `nultron-pilot-local` compose stack | CI preview: `https://nultron.localhost` and `https://portal.nultron.localhost` (Caddy on `127.0.0.1:443`) | `pilot-local` |
| Dev preview (hypsme) | Lighthouse `43.165.195.135`, `/opt/nultron-dev-preview` | `https://hypsme.nultron-ai.xyz` | `dev-<sha8>` |
| Production | Lighthouse, `/opt/nultron` | `https://app.nultron-ai.xyz` and `https://portal.nultron-ai.xyz` | full `<sha>` |

- **The `Hosted deploy` workflow.** On a push to `dev` it runs `Preview rollout`; on a push to `main` it runs `Production rollout`. The `preview` environment currently targets the **local pilot** (`DEPLOY_HOST=127.0.0.1`, `DEPLOY_USER=nultron-preview`), so **merging to `dev` does not update hypsme**. The `production` environment targets the Lighthouse receiver.
- **`dev` → hypsme (dev preview).** Use the stack's own rollout on the Lighthouse; do not invent a second path. In `/srv/nultron-deploy/source`, fetch `origin dev` and verify the full SHA is the branch tip, `git archive` it to a temp dir, build `nultron-web:dev-<sha8>` (`webapp-deploy/Dockerfile`) and `nultron-portal:dev-<sha8>` (`webapp-deploy/portal.Dockerfile`), set `NULTRON_IMAGE_TAG=dev-<sha8>` and `NULTRON_DEV_SHA=<full sha>` in `/opt/nultron-dev-preview/.env`, then `docker compose -f /opt/nultron-dev-preview/compose.yml up -d --remove-orphans`. Wait for `nultron-dev-preview-app-1` and `nultron-dev-preview-portal-1` to report healthy, then confirm `https://hypsme.nultron-ai.xyz` returns 200 and `NULTRON_DEV_SHA` is the commit. Isolated volumes: `nultron-dev-preview_nultron-dev-preview-{app-data,app-components,portal-pgdata}`; portal helper `sudo /opt/nultron-dev-preview/portal.sh`.
- **`dev` → `main` (production).** Open a `dev` → `main` PR only after the exact candidate commit passed the hypsme preview and `pnpm ci:local --formal`, then merge with a **merge commit** (never squash/rebase) on Rizky's explicit go. The push to `main` triggers `Hosted deploy (Production rollout)` → `scripts/hosted-deploy-ssh.sh main <sha>` → the Lighthouse `nultron-deploy` receiver (`/opt/nultron-deploy`, forced command `receive-hosted-deploy.sh production`). It fetches `origin main`, refuses a SHA that is not the branch tip, builds `<sha>` images, repoints `NULTRON_IMAGE_TAG` in `/opt/nultron/.env`, recreates `app`, `portal`, `portal-prepare` and `portal-db`, and rolls back to the previous tag on a failed health check. It is the only production path; never deploy production from `dev` or a topic branch.
- **Promotion budget.** `pnpm lane-guard` prints `NOTE promotion` when the `dev → main` diff exceeds the Devin Review budget (15,000 reviewed lines). Promote `dev` to `main` before merging more into `dev`; the note clears only when that promotion lands.

## Known traps

- **Stage explicitly by path.** Never run `git add -A` or `git add .`. Local checkouts may hold untracked directories (such as `evidence/`, leftover retired `apps/desktop/` artifacts, or other local folders).
- **Never commit secrets.** `.env`, `data/settings.enc`, `data/session.enc`, `data/.master-key`, and `.webdev-data*/` must stay untracked.
- **Start over is destructive.** `settings-reset-all-submit` wipes the desk and `settings-reset-key-submit` clears keys across desks. Drive them only on a throwaway `AGENTFORGE_DATA_DIR`.
- **Isolate SQLite in host tests.** Give each test file its own `mkdtempSync` `AGENTFORGE_DATA_DIR` (sharing one temp dir causes parallel `ensureSchema` races) and close `sql` in `afterAll` before `rmSync(..., { maxRetries: 10, retryDelay: 100 })` so Windows does not throw `EPERM`.
- **Avoid raw NUL bytes in source.** Write `"\u0000"` instead of a literal control byte so git does not classify the file as binary.
- **Loopback host only for webdev.** Use `http://127.0.0.1:3000`, never a LAN IP, for local dev and Playwright.
- **Dynamic native requires.** Keep `typeof require === "function" ? require : createRequire(import.meta.url)` in host native-module loaders (`file-extract/anydoc.ts`, `sql-runner.ts`), and verify component-installer changes with a real install into a temp `AGENTFORGE_DATA_DIR`.
- **Parallel test noise.** `pnpm -r test` stops on the first failing package, and `packages/db`'s `drizzle-kit check` test can flake under heavy parallel load. Re-run the package alone before calling a failure a regression.
- **Browser automation.** Avoid Cursor's injected `data-cursor-ref` overlay when clicking; use Chrome or Playwright directly.

## Promotion and CI lessons (2026-12-07, promotion #361 → production `8ef307c2`)

What blocked the last promotion for most of a day, and what each one means for the next agent:

- **Devin Review skips an oversized diff, and the check is required.** #361 carried 20 PRs (~35k changed lines) and failed with "Review skipped: diff exceeds the size limit". Devin does not count files marked `linguist-generated` in the head's `.gitattributes`, so tests and prose are marked (#363); runtime code, the portal's SQL migrations, skill scripts and `.cursor/environment.json` stay reviewed. The fix that lasts is process: when `lane-guard` prints `NOTE promotion`, promote before merging more (#367).
- **Never bypass a required check.** The owner refused a one-time protection bypass. Fix the cause instead; the probe-PR technique (a throwaway PR with the same tree plus the candidate fix, closed after the result) proves a fix before it lands.
- **Every review thread must be resolved, and Devin re-reviews every push.** On `main` and `dev`, `required_conversation_resolution` blocks the merge even with all checks green. Each fix push can surface a new edge case in the same area; fix it in the same branch, reply with the evidence, resolve the thread, then merge without waiting for another nudge.
- **Preview evidence races the promotion check.** A push to `dev` starts `Preview rollout` and the promotion PR's validation together. `scripts/hosted-deploy-gate.mjs preview` now waits (`PREVIEW_WAIT_SECONDS`, 1200 in `pr-validation.yml`) for the deploy of that exact SHA instead of failing "No successful preview deploy run". Each merge into `dev` still restarts the preview + formal validation cycle (~20 min), so batch the last fixes before promoting.
- **"All tests passed, exit 1" is a blocked vitest worker.** `[vitest-worker]: Timeout calling "onTaskUpdate"` means a worker's event loop was blocked longer than vitest's 60 s RPC timeout, usually by synchronous child processes (`execFileSync`/`spawnSync`) under load. Spawn asynchronously in tests (#368). Memory was not the cause: the runner cgroup showed no OOM or `high` events.
- **Runner downloads crawled through the Tailscale exit node.** With the Dell routed through exit node `us-lax-wg-402`, `codeload.github.com` dropped to ~20 KB/s and every job died in "Set up job" downloading actions. The exit node stays off on the Dell (owner, 2026-12-07); check `tailscale debug prefs` before blaming CI.
- **Verify production yourself.** After `Production rollout` succeeds, confirm on the Lighthouse that `nultron-app-1` and `nultron-portal-1` run the new `<sha>` images and are `healthy`, and that `https://app.nultron-ai.xyz/healthz` and `https://portal.nultron-ai.xyz/healthz` return 200. Then add the row to `webapp-deploy/DEPLOY-LOG.md` and the decision record.


## Moving dev to main within Devin Review's size limit

This is the operating procedure for keeping a promotion reviewable. It replaces the older belief that an oversized `dev` could not be split: PR #388 → #389 → #390 proved the staged Park–Promote–Restore path on 2026-12-09 without a force-push.

### Live gates

- Both `main` and `dev` require the `checks` and `Devin Review` status checks, resolved conversations, and `enforce_admins: true`; force-pushes and deletion are refused.
- `.github/workflows/pr-validation.yml` accepts a promotion only when its head is same-repo `dev`. It runs `hosted-deploy-gate.mjs ancestry` and `preview` (`PREVIEW_WAIT_SECONDS=1200`) and then a full cold `pnpm ci:local --formal`.
- `.github/workflows/hosted-deploy.yml` deploys production only for a `dev` → `main` merge commit whose tree matches the exact verified preview SHA.
- `PROMOTION_REVIEW_BUDGET_LINES = 15_000` in `scripts/lane-guard.mjs` is the working budget. Devin Review passed empirically at about 24k reviewed lines in probe #362 and skipped/failed at about 35k in #361, so 15k is the safe planning line, not a hard platform constant.

Measure before merging, not after: run `pnpm lane-guard --branch main origin/main...origin/dev` before large PRs land on `dev`, and `pnpm lane-guard --branch main origin/main...HEAD` on topic PRs.

### 1. Prevent before merging (default)

Promote the existing `dev` backlog to `main` before merging a large feature wave, so `dev` starts near zero reviewed lines. Split multi-phase refactors and UI overhauls into independently previewable, shippable waves, each well under 15,000 reviewed lines, and promote each wave before landing the next on `dev`.

### 2. Probe the grey zone (15k–25k reviewed lines)

Before betting a promotion cycle on a borderline diff, open a throwaway probe PR against `main` carrying the candidate tree. Close it immediately after Devin Review completes, as probe #362 did. The probe answers the platform-size question without changing `dev` or `main`.

### 3. Recover when `dev` already exceeds the limit: staged Park–Promote–Restore

Use normal forward commits only. Never force-push `dev` or `main`.

1. Snapshot the full `dev` tip in an archive tag such as `archive/dev-pre-split-YYYY-MM-DD` (the precedent is `archive/dev-pre-pusat-hotfix-2026-12-09`).
2. Open a topic PR to `dev` that moves the tree forward back to `origin/main` plus **Slice 1** only — for example backend/security fixes first, or a self-contained UI foundation slice. Sync formal verification skills (`pnpm formal:sync-check`), merge into `dev`, and wait for `Hosted deploy` (`Preview rollout`) to succeed for that exact `dev` SHA.
3. Open and merge the `dev` → `main` promotion PR. The net diff is Slice 1 only, well under 15k reviewed lines, so `Devin Review` and `--formal` can pass. Merge with a merge commit and verify `Production rollout`.
4. Open the next topic PR to `dev` syncing `main` and restoring **Slice 2** from the archive tag. Repeat in slices if the remainder still exceeds roughly 15k–20k reviewed lines. Verify `Preview rollout`, then promote `dev` → `main` until the branches converge.

Safety rules for split slices are non-negotiable: every intermediate slice promoted to `main` must be self-contained, live-safe, and green in `pnpm ci:local --formal`; SQLite and Postgres migrations are forward-only, monotonic, and backward-compatible across slices, so never revert an already-applied migration; and because `dev` drives live preview, parked features are temporarily absent from preview until restored.

### 4. `.gitattributes` `linguist-generated` hygiene

Restrict `linguist-generated` strictly to tests, prose, and non-runtime generated assets. Keep `-linguist-generated` on `docs/internal/portal/migrations/**`, `.cursor/environment.json`, and `.cursor/skills/**/scripts/**`. Never mark runtime `.ts`, `.tsx`, or `.mjs` code as `linguist-generated` to dodge review.
