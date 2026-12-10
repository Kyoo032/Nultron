# Subsystem maps

**How it works.** One page per subsystem: user action → code path → where to fix. These are the recorded output of the pstack `how` mapper (and, where a decision needs a record, `why`). pstack prints to chat and writes nothing, so the map only exists because it is written here.

The sibling half of the map is **where to press**: `.cursor/skills/verify-agentforge/features/<feature>.md`, user POV, owned by the verify skill. A feature file links its map page; a map page names the feature file that verifies it. Neither file is allowed to invent the other's job.

[`desktop-pack-routes.md`](desktop-pack-routes.md) documents the **Personal** app's pack route: the Mac/Windows Nultron app, last cut `0.16.0` ([`../web-pivot-2026-09-18.md`](../web-pivot-2026-09-18.md)). Personal was retired on 2026-10-14, so this page is history: no pack is owed.

> **A map that disagrees with the code is fixed the same day or deleted.** A stale map is worse than none (`AGENTS.md`, Harness). If you touch a subsystem, re-run the relevant part of `how` and refresh its page in the same PR.

## Convention

One file per subsystem, `docs/internal/maps/<subsystem>.md`. A **single H1 document, edited in place** — not append-only like a changelog. When the code moves, rewrite the affected section and bump the verified line; do not stack a new dated block on top of a stale one.

Under the H1, two lines in this order, each after a blank line:

```
Product: <product> · Instance: <instance>

Last verified: <YYYY-MM-DD> at <short sha>
```

That is the claim being made: at that commit, a human or agent read the cited lines and they said this. If you cannot re-verify, delete the page.

Sections, in this order:

| Section | Contains |
|---|---|
| `Overview` | Two or three sentences: what the subsystem is, what it is for, what it is not. |
| `How it works` | The spine. User action → code path with file paths and function / route names → failure modes. Same shape as the 0.14-changelog `## how — Chat send (pstack)` precedent, expanded. |
| `Where things live` | Table of file → role. Only the files someone would need to start working here. |
| `Touches / Do not touch` *(optional, started on the busiest pages: Chat send, the job harness, hosted security controls, the portal)* | Two lists. The files this subsystem owns, and the files that look related but belong to another page or lane, each with the page that owns it. Names the files the tester branch also edits (they need a `Lanes:` line) and the brand rule. `lanes.json` at the repo root is the machine-readable form, read by `pnpm lane-guard`. |
| `Gotchas` | Non-obvious behaviour, historical artifacts, the things a newcomer gets wrong. |
| `Verify` | The `verify-agentforge` feature file that proves this page, and the testids or checks that do the proving. |
| `Why` *(optional)* | Decisions that need a record, in synthesizer shape: claim, source, confidence. Only where sources exist. |

Rules that keep these honest:

- **Cite `file:line`.** A claim without a citation is a guess. Paths are repo-root-relative with forward slashes.
- **Confidence is marked** in `Why`: `[Direct]` (one explicit source), `[Supported]` (several indirect items converging), `[Inferred]` (hedged, with the inference chain shown). Never cite code as evidence for its own intent.
- **Add `Why` only where a decision needs a record** and a source exists — a commit message, a changelog entry, `AGENTS.md`, a PR. No sources, no `Why` section.
- **Testids are DOM testids.** Sub-feature names in the verify skill (`chat-send`, `chat-probe`) are recipe names, not `data-testid` values; say which you mean.
- **Read-only.** `how` runs never change product code. A product bug a mapping run finds is a finding for `docs/internal/unreleased.md`, not a fix in the map PR.
- **Cite a symbol, not just a number.** A bare `file:123` rots the next time anything above it moves. Name
  the function, constant or heading in the same sentence and let the line number be the hint that finds
  it — `handlePostSettings` (`packages/host/src/handlers/settings.ts:570`), not `settings.ts:138` alone.
  That is what makes the rot check below able to tell a moved line from a wrong claim, and what lets a
  reader recover when both have drifted.
- **Line endings are LF.** Every file in this tree is committed with LF; an editor set to write CRLF turns
  a one-line correction into a whole-file diff.

## Checking for rot

```sh
node scripts/map-rot.mjs          # these pages plus .cursor/skills/verify-agentforge/
node scripts/map-rot.mjs --all    # every .md in the repo
```

It reads every `file:line` citation and reports two kinds of finding. **HARD** — the cited path does not
exist, or the cited line is past the end of the file — is always wrong and exits non-zero. **SOFT** — the
cited range names none of the distinctive symbols the sentence around it claims — is a lead, not a verdict:
a page may legitimately cite a call site rather than a definition. Read every soft finding before
dismissing it; that is the shape most drift takes.

The check is mechanical. It cannot tell you that a page describes behaviour the code no longer has, which
is the failure that actually costs someone an afternoon. Only re-reading the cited lines does that.

**It also under-reports pure line drift, and you should assume it does.** A citation whose code simply
moved down the file still points at a real line in a real file, so it is not HARD, and SOFT only fires
when the surrounding sentence carries a distinctive backticked identifier that the cited range no longer
names. On 2026-09-20, after three Phase 3 lanes merged in one afternoon, 63 citations across 12 pages
pointed at moved code and this script flagged 9 of them. So **"0 hard" means "nothing is provably
broken", never "nothing has drifted"**. After a merge that touches code a page cites, re-anchor by
diffing the old and new versions of each changed file and mapping the cited lines through, rather than
by running the script and reading the exit code.

`scripts/map-drift.mjs` does exactly that re-anchoring:

```sh
node scripts/map-drift.mjs <the sha on the Last verified line>          # report
node scripts/map-drift.mjs <that sha> HEAD --write                      # re-anchor, then bump the line
```

It maps every citation into a file that changed between the two refs through the diff, leaves alone
any line the newer ref itself wrote, and reports as **UNMAPPED** each citation whose line was deleted
or rewritten — those need a person, because the sentence around them may no longer be true. It is not
idempotent: run it once, from the recorded sha, then bump `Last verified:`. Run it again from the new
sha and a settled tree reports zero.

## Product and instance

Every page names its product. The first line under the H1 says `Product: … · Instance: …`, and the Product column below repeats the product. Values: `both` (the shared renderer or host of the hosted web app, which serves Nultron (OPC); hosted-only pages such as sign-in, tenancy, portal and deploy also say `both`, and their Instance names the hosted instance) and `retired-desktop` (the Personal desktop app, retired 2026-10-14: history only). The `opc` folder is not built yet.

**A change to a shared page reaches the hosted web app and needs its drive:** `main :3000`, as set out in [SKILL.md](../../../.cursor/skills/verify-agentforge/SKILL.md) under **Where am I?**. Tester-only subjects (the team board and the Private/Workspace projects) have no page yet; when one gets a page, it names `tester :3200` as its instance. `release-and-sync-lanes.md` is a process page, and its header line is not added here because another owner holds that file.

## Pages

| Page | Product | Subsystem | Verified by |
|---|---|---|---|
| [`channels.md`](channels.md) | both | Channels: Telegram bot token, desk channel store, send and poll, pinned egress | `features/channels.md` |
| [`customer-inbox.md`](customer-inbox.md) | both | Customer inbox (WhatsApp), Phase 1: the signed public webhook, the desk-scoped store, the owner's Customers page and the 24-hour reply window, and the local sandbox that stands in for Meta | `features/customers.md` |
| [`data-sources.md`](data-sources.md) | both | Read-only external data sources: destination allowlist, resolve-and-pin networking, S3/Postgres/MySQL connectors, tenant/org scoping, SQL guard and table allowlists, sync into Knowledge, and the desk API/UI | `features/data-sources.md`, `features/data.md` |
| [`chat-send.md`](chat-send.md) | both | Chat send: composer → transport → run route → runtime → SSE → rendered message | `features/chat.md` |
| [`chat-documents.md`](chat-documents.md) | both | Documents in the Chat composer: one format table, three doors, the local read route, the masked and cut text, the save on send with the host's notes, the private `uploads/~<user>/` desk copy, and the reload | `features/chat.md` |
| [`model-policy.md`](model-policy.md) | both | How each gateway model is called: the policy table (wire, Thinking levels, Off, job knob, tier), the run's effort plan, and the one retry when a call's Thinking parameter is refused; since the second pass also the Responses `reasoning` block for GPT-6, Chat sending a level only once picked, and the dev-only `catalog-diff` and `probe` tools; since the third pass (2026-09-30) also the recommendation lists (Chat default `gpt-6-luna`, the Recommended set, per-mode and outage lists, the video order) | `features/models.md` |
| [`agent-tools-and-files.md`](agent-tools-and-files.md) | both | The per-mode harness spec (loop, tools, step and tool-call budget, repair rounds), where it is enforced (Chat, jobs, Edit), the runtime tool budget and tool trust, `runChecked`, the six file tools, the desk's versioned file store and the Personal folder root with approval proposals, `knowledge_search`, and the Files and folder UI. § 12 covers the `run_code` sandbox: one call from the tool to a pooled Pyodide or QuickJS child, the child's permission flags and empty environment, the limits, what reaches the model, and the ship directory with how each platform packages it | `features/files.md`, `features/folder.md`, `features/code.md` |
| [`settings-and-gateway-gate.md`](settings-and-gateway-gate.md) | both | Per-desk settings, the host gateway gate, Start over, key pinning | `features/settings.md`, `features/gateway-gate.md` |
| [`locale-boot-and-run-harness.md`](locale-boot-and-run-harness.md) | both | App locale freeze + restart, and how `id` reaches the model | `features/settings.md`, `features/locale.md` |
| [`knowledge-ingest-loop.md`](knowledge-ingest-loop.md) | both | Knowledge ingest, injection guard, embedding, retrieval, tenant scoping | `features/knowledge-ingest.md`, `features/knowledge.md` |
| [`desktop-pack-routes.md`](desktop-pack-routes.md) | retired-desktop | Windows NSIS worktree route, macOS Docker route, release and updater | `features/desktop.md` |
| [`release-and-sync-lanes.md`](release-and-sync-lanes.md) | both | How a fix on `main` reaches each downstream lane, and what must be true before a lane counts as fixed. Personal is retired (2026-10-14) | none (process) |
| [`voice-mode.md`](voice-mode.md) | both | Live voice in Chat: browser WebSocket upgrade, talker/thinker/transcriber split, barge-in and turn trimming, feature flags, key scoping, spend metering, and the voice view | `features/voice.md` |
| [`renderer-media.md`](renderer-media.md) | both | What a rendered answer may auto-load, and how remote media becomes host-served media | `features/images.md`, `features/videos.md`, `features/security.md` |
| [`media-cost-estimate.md`](media-cost-estimate.md) | both | The price shown in the Images / Videos studio before generating | `features/images.md`, `features/videos.md` |
| [`finance-parse-and-generate.md`](finance-parse-and-generate.md) | both | The Finance spine: routes and gates, file import, deterministic parse, compute → narrate → number guard, persist and export | `features/finance.md` |
| [`finance-tasks.md`](finance-tasks.md) | both | The five Finance tasks: ids, phase graph, the `FinanceTaskModule` contract, the generic runner, the dev-only eval harness | `features/finance.md` |
| [`finance-chat-worker.md`](finance-chat-worker.md) | both | Finance in Chat (tester): the figures file kept at attach, the `finance_task` worker, its ask rules, and the `chat-finance-card` | `features/finance.md` |
| [`tenancy-schema.md`](tenancy-schema.md) | both | The tenant in the schema: `tenants`, `organizations.tenant_id`, migration 0015 and its healer, `TenantContext.tenantId` | no feature file; `packages/db/src/migrate-0015.test.ts` |
| [`tenant-usage-ledger.md`](tenant-usage-ledger.md) | both | The tenant usage ledger: one `tenant_usage` row per gateway call for every mode, priced at write time in USD micros, migration 0016 | no feature file; `packages/host/src/usage-record.test.ts`, `packages/db/src/migrate-0016.test.ts` |
| [`tenant-resolution.md`](tenant-resolution.md) | both | Whose data a request may read: `getTenant`, the session seam, first-sign-in provisioning, the scoped workspace cookie, session-bound CSRF | no feature file yet (`features/login.md` lands with the sign-in screen); `packages/host/src/tenant-session.test.ts` |
| [`by-id-routes-and-tenancy-harness.md`](by-id-routes-and-tenancy-harness.md) | both | The by-id route surface: how each handler is scoped, the `getTenant(request)` sweep, the cross-tenant harness and its completeness assertion, the tenant id on every log line | no feature file (two tenants on a running server needs a portal sign-in); `packages/host/src/tenancy-harness.test.ts` |
| [`tenant-storage.md`](tenant-storage.md) | both | Where a tenant's bytes go: the `tenants/<id>/` prefix, the local tenant's bare root, per-tenant `settings.enc` and gate state | no feature file; `packages/host/src/tenant-paths.test.ts`, `packages/host/src/tenant-state.test.ts` |
| [`tenant-object-storage.md`](tenant-object-storage.md) | both | Phase 6: the object-storage interface, the COS backend and its signature, migration `0019`, the per-tenant quota and its refusal code | no feature file; `packages/host/src/tenant-storage-writers.test.ts` |
| [`tenant-entitlement.md`](tenant-entitlement.md) | both | The allowance, the seat cap and the billing webhook — plus the renderer surfaces: `/pricing`, the plan panel, the blocked screens | `features/plans.md` |
| [`hosted-surfaces-and-reset.md`](hosted-surfaces-and-reset.md) | both | Phase 8: the hosted surfaces, per-tenant reset and the health routes | no feature file |
| [`tenant-secrets-backend.md`](tenant-secrets-backend.md) | both | Phase 4: the `settings` and `gateway_gate` payloads behind one backend chosen by mode, `tenant_state` and migration 0018, legacy-file adoption, the wrap-key rotation drill | no feature file; `packages/host/src/tenant-secrets.test.ts`, `packages/host/src/wrap-key-rotation.test.ts`, `packages/db/src/migrate-0018.test.ts` |
| [`chat-sessions-and-rail.md`](chat-sessions-and-rail.md) | both | Chat sessions in the left rail: list, open, new, delete, desk scoping | `features/chat.md` |
| [`virtual-agents.md`](virtual-agents.md) | both | Virtual agents in the chat-first shell, on `main` since PR #157 (2026-10-12): the registry (one agent per harness spec, `harness` or `studio`), the rail, an agent's conversation and header, the Research run to the dossier card, hire and let go, and what the host enforces from the registry | `features/virtual-agents.md` |
| [`shell-rail-and-workspaces.md`](shell-rail-and-workspaces.md) | both | The shell around a mode page: rail blocks, desk switcher, `/workspaces`, `/usage` | `features/rail.md`, `features/workspaces.md`, `features/usage.md` |
| [`documents.md`](documents.md) | both | Documents job: brief + `sourceText` → JSON draft → HTML preview → `.docx` | `features/documents.md`, `features/templates.md` |
| [`research-dossier.md`](research-dossier.md) | both | Research: plan → search → read → extract → synthesize, streamed as `job.*` | `features/research.md` |
| [`data-analysis.md`](data-analysis.md) | both | Data: the dataset store, the `run_sql` tool, and host-materialized evidence | `features/data.md` |
| [`presentations.md`](presentations.md) | both | Presentation: topic → outline → stage, filmstrip, nine shapes → `.pptx` | `features/presentations.md` |
| [`education.md`](education.md) | both | Education: lesson deck, exam from knowledge, local page reading, presenter plan | `features/education.md` |
| [`meeting-minutes.md`](meeting-minutes.md) | both | Meeting: recording intake, ffmpeg chunking, gateway transcription, minutes, the name guard, EN/ID translation | `features/meeting.md` |
| [`legal-matter-run.md`](legal-matter-run.md) | both | Legal matter: `.docx` intake, role classification, the nine-stage run, deliverables | `features/legal.md` |
| [`edit-timeline.md`](edit-timeline.md) | both | Edit: the append-only ops log, the agent turn, cards, the review gate, export | `features/edit.md` |
| [`generate-studios.md`](generate-studios.md) | both | Images and Videos studios: knob snapping, generate, mirror, gallery | `features/images.md`, `features/videos.md` |
| [`music-mode.md`](music-mode.md) | both | Music: rail desk → describe/custom brief → Suno relay submit + poll → two takes mirrored into the media store | `features/music.md` |
| [`knowledge-flows.md`](knowledge-flows.md) | both | How each mode and each manual entry point reaches the Knowledge Base: trigger, stored text, retrieval, removal | `features/knowledge-ingest.md`, `features/knowledge.md` |
| [`knowledge-base-page.md`](knowledge-base-page.md) | both | The `/knowledge` page: Sources, Soul, Memory, Map, and what Chat injects | `features/knowledge.md`, `features/knowledge-graph.md` |
| [`pii-and-key-security.md`](pii-and-key-security.md) | both | PII masking on the outbound copy, and the gateway key envelope | `features/pii.md`, `features/security.md` |
| [`market-watch.md`](market-watch.md) | both | Market Watch: rail desk → per-desk watchlist → keyless board → harness packet → guarded briefing | `features/market.md`, `features/rail.md` |
| [`component-installer.md`](component-installer.md) | both | First-run installer for native components: manifest → stages → hash-checked download → marker | `features/components.md` |
| [`hosted-server-mode.md`](hosted-server-mode.md) | both | Server mode: the Origin/Host allowlist, CSRF, the HTTP filter, rate limits, masked errors, the redacting logger | `features/security.md` (partial) |
| [`portal-session-auth.md`](portal-session-auth.md) | both | The portal browser session, host side: mint, verify, refresh, revoke, the server-mode session gate on `/api`, and the renderer's sign-in and boot order | `features/login.md`; unit tests under `packages/host/src/auth/` |
| [`portal-service.md`](portal-service.md) | both | `apps/portal`, the portal stand-in: the browser and device-code flows, the Postgres store and its RLS, OTP, JWT, and every security control with the test that pins it | `features/login.md`; the suites under `apps/portal/src/` |
| [`database-and-migrations.md`](database-and-migrations.md) | both | `packages/db`: the data dir, the wrap key, the SQLite connection, the schema, the committed migrations, Start over | `features/settings.md`, `features/data.md` (partial) |
| [`webapp-deploy.md`](webapp-deploy.md) | both | The hosted deployment stack: image, compose, Caddy, and the build / deploy / backup / restore scripts | none — see `../tencent-cvm-setup.md` §9 |
| [`hosted-security-controls.md`](hosted-security-controls.md) | both | The hosted perimeter: server mode, admission order, sessions, CSRF, rate limits, response headers, SSRF guard, container hardening | none yet — see the page's Verify section |
| [`first-run-desk-and-guide.md`](first-run-desk-and-guide.md) | both | The first-run desk and the first-run guide | `features/guide.md`, `features/workspaces.md` |
| [`mascot-and-brand.md`](mascot-and-brand.md) | both | Mascot and brand: the Nultron character | `features/mascot.md`, `features/desktop-brands.md` |
