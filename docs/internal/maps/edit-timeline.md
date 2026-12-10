# Map — Edit timeline and agent

Product: both · Instance: main :3000

Last verified: 2026-12-09 on `devin/1796787660-edit-export-traversal` for SR-298 export containment and asset ids: new writes accept only `[A-Za-z0-9_-]+` asset ids while legacy replay remains readable, `matchLook` returns no file output, and `GET …/export/:jobId/file` serves only a succeeded `render` output after canonical same-tenant/same-project scratch containment. Read against the code; `ops.test.ts`, `job-completion.test.ts`, `jobs-route.test.ts` and `export-file-route.test.ts` are green, including `/etc/hostname` 404 and valid render 200/206; not driven in a browser. The rest of the page was not re-read.

Last verified: 2026-12-01 on `fix/audit-e2e-hardening-2026-12-01` (Edit pricing parity, `rootRef` shortcut scoping, cost confirmation, localized starters & FFmpeg notice): `packages/host/src/edit/start-generate.ts` extracts `resolveEditGenerationParams` shared with `packages/host/src/handlers/edit.ts` so model/seconds/resolution/count are resolved once before spend-guard estimation and confirmation (tier routing cannot override the confirmed picker model); `apps/web/components/edit-studio.tsx` scopes `isInHiddenPane` to per-instance `rootRef.current` instead of global `document.querySelector`; `apps/web/components/edit-generate-tab.tsx` resets cost confirmation via `activeCostConfirm` on every cost-affecting change; `edit-empty-state.tsx` and `ffmpeg-setup-notice.tsx` localize starters and unavailable-FFmpeg copy with zero manual install commands. Earlier: 2026-11-11 on `models/key-availability` for § 11's model routing and for the Edit agent's generate defaults (`routeModel`, `packages/host/src/edit/start-generate.ts:77-89`; `defaultEditGenerateModel`, `packages/host/src/edit/model-route.ts`, read by `agent-run.ts:398` and `harness-run.ts:214`). Read against the code; `model-route.test.ts` (6 of 6), `video-harness.test.ts`, `chat-media-resolver.test.ts` and `tool-json-schemas.test.ts` are green and `tsc --noEmit` is clean for host; not driven in a browser. The rest of the page was not re-read.
Last verified: 2026-12-09 on `devin/1796787649-edit-agent-spend-caps` (working tree atop `430e9e97`) for § 8 and § 11's agent generation admission only: `EditToolContext` carries `turnBudget`, `admitAgentGeneration` in `packages/host/src/edit/backend.ts` prices, caps, plans or admits generation before both `startGenerateJob` and generation `startJob` enqueue, and `agent-spend.property.test.ts` / `agent-turn-budget.property.test.ts` are green; not driven in a browser. Earlier: 2026-12-01 on `fix/audit-e2e-hardening-2026-12-01` (Edit pricing parity, `rootRef` shortcut scoping, cost confirmation, localized starters & FFmpeg notice): `packages/host/src/edit/start-generate.ts` extracts `resolveEditGenerationParams` shared with `packages/host/src/handlers/edit.ts` so model/seconds/resolution/count are resolved once before spend-guard estimation and confirmation (tier routing cannot override the confirmed picker model); `apps/web/components/edit-studio.tsx` scopes `isInHiddenPane` to per-instance `rootRef.current` instead of global `document.querySelector`; `apps/web/components/edit-generate-tab.tsx` resets cost confirmation via `activeCostConfirm` on every cost-affecting change; `edit-empty-state.tsx` and `ffmpeg-setup-notice.tsx` localize starters and unavailable-FFmpeg copy with zero manual install commands. Earlier: 2026-11-11 on `models/key-availability` for § 11's model routing and for the Edit agent's generate defaults (`routeModel`, `packages/host/src/edit/start-generate.ts:77-89`; `defaultEditGenerateModel`, `packages/host/src/edit/model-route.ts`, read by `agent-run.ts:398` and `harness-run.ts:214`). Read against the code; `model-route.test.ts` (6 of 6), `video-harness.test.ts`, `chat-media-resolver.test.ts` and `tool-json-schemas.test.ts` are green and `tsc --noEmit` is clean for host; not driven in a browser. The rest of the page was not re-read.

Last verified: 2026-11-06 on `fix/redactor-gaps` (before merge) for the `projects.ts` row of Where things live only (`mapJob` masks a job's `error` on read). Read against the code; `job-error-legacy-row.test.ts` and `job-error-screen.test.ts` are green; not driven in a browser. Nothing else on the page was re-read.

Last verified: 2026-10-14 at b7d6f61b (`fix/hosted-downloads` merged with main), for the export file route (`handleGetEditExportFile`, `handlers/edit.ts`, now ranged; `edit/export-file-route.test.ts` proves 200, 206, 416 and 404 through the router, 4 of 4 green). Not driven in a browser. Before that: 2026-10-11 at 2df34be (fix branch, before merge; `fix/sh-008-edit-tool-events-redaction`), for § 8's tool events and § 11's failed-job error text (`failJob`, `jobs.ts:409`, redacted at store time): every `tool.completed` the stream sends, and each edit frame read from a tool's output, now comes from `screenToolCompleted` (`packages/host/src/edit/tool-screen.ts`); the call-site citations in § 8 and the Where-things-live table. Read against the code, `tool-events-screen.test.ts` (6 of 6 red on `2df34be`, green after), `tool-screen.test.ts` and `job-error-screen.test.ts` (red on the secret, green after); not driven in a browser or on a packed app. Before that, 2026-10-07 (working tree on `5bec532`), for the ffmpeg input limits (the import's refusal of a playlist or script, the whitelist, the hosted timeout caps; the failure-mode rows and § 7's import step), the packaged-app missing-folder rule (§ 1, § 2), the `ffmpeg-binary.ts` and `run.ts` citations those moved, and the `escapeFilterPath` finding, which is now fixed (Gotchas); read against the code and `ffmpeg-input-safety-real.test.ts` (staged ffmpeg 8.1.3), not driven in a browser or on a packed app. Before that, 2026-10-06 (working tree on `5bec532`), for the packaged-app ffmpeg paragraph in § 1 and the `ffmpeg-setup-notice.tsx` citations on this page, which moved when the reinstall branch went in; read against the code and held by unit tests (`ffmpeg-binary-bundled.test.ts`, `ffmpeg-bundled-notice.test.tsx`); not driven in a browser or on a packed app. Before that, 2026-10-05, the #130 branch merged with `origin/main` at `7354a6b`, for § 8's harness paragraph and for every `agent-run.ts` citation on this page, which moved when the harness block went in front of the stub branch (+2 lines in the header, +23 in `runEditAgent`). The Edit spec now owns the five skills (`packages/core/src/harness/modes/edit.ts`, declared in `packages/core/src/edit/harness.ts`), and a cancelled turn makes no harness tool call. Read against the merged code and the unit tests (`harness-run.test.ts`); not driven in a browser. Before that, 2026-09-28 for the five method-free skills in § 8 (`packages/core/src/edit/harness.ts`, `packages/host/src/edit/harness-run.ts`). Before that, 2026-10-02 (working tree on top of 0b61a29), a later pass that day, for § 5 (the echo and `foldApplied`), the `commitOps` / import / agent-stream passages in § 6, § 7 and § 8, the `applyOp` row of the failure table, and the first Gotchas entry: the renderer now folds each host frame once, by seq, outside any state updater, so the echoed op no longer unmounts the studio. Proven by `apps/web/lib/edit-client.test.ts` and by replaying frames captured from the live host on `:3000` (a throwaway project with an import and a split, in both arrival orders); not driven in a browser. Earlier the same day: the Edit agent's ffmpeg prompt line in § 2 (on the hosted server it no longer names the server's platform, install command or environment variable; the paragraph that listed it as the one uncovered reader of the hint is rewritten) and the `compactPrompt` / `editAgentModelId` citations in the live-path paragraph, which moved. Proven by unit tests with a Personal-parity case that was mutation-checked; not driven in a browser. Before that: 2026-10-01 (working tree on top of 0b61a29), a final pass that day, for the other hosted no-key doors in § 8 and the failure table (`Go` on a plan card, the recipe buttons and the Generate tab's submit are quiet and say why, and `sendAgent` refuses while the key is missing) and for the hosted doctor answer in § 1 and § 2 (it no longer carries `setup`). Proven by unit tests, each with a Personal-parity case that was mutation-checked; **not driven in a browser**. The citations in the passages that pass touched were re-anchored; every other `edit-studio.tsx` citation below `:450` was not re-read and may sit a few lines off after other lanes' edits. Before that, a later pass that day, for the Enterprise no-key states in § 1, § 8 and the failure table (the Agent pane's `edit-agent-needs-key` note and quiet `edit-composer-send`, the hosted one-line `edit-needs-ffmpeg`) and the testid citations into `edit-agent-panel.tsx` and `ffmpeg-setup-notice.tsx`, which moved. The hosted states are driven on `:3000` with the hosted marker and the host's answers faked in the browser (`page.route`, every non-GET aborted), not on a deployed hosted build. Before that, 2026-10-01 (working tree on top of 0b61a29) for § 1's empty-state paragraph, the Gotchas lines about it, and every `edit-studio.tsx` citation that points at or past the `!project` branch (`:715`) or that this pass re-read (the testid list at the foot included): the empty state moved out of `edit-studio.tsx` into `edit-empty-state.tsx`, so everything after it shifted up by 53 lines. Read against the files and driven read-only on `:3000` at 390, 768, 1024, 1100 and 1440 px (which element scrolls, below). Before that, 2026-09-29 for § 2 (doctor), in the working tree and not committed: the doctor route and the boot probe are; and (SH-011) for the prompt-template panel only: `EditPromptTemplates` reads `edit.templates.*` through `t()` (heading, All, empty, citation line, category labels, titles, prompting rules and guide text). The prompt body, tips and source note stay the cited English. Proven by `apps/web/lib/edit-prompt-templates-locale.test.tsx` (the `id` case was red on the hard-coded English, green after). Not driven in a browser. Before that, 2026-10-11 at 2df34be (fix branch, before merge; `fix/sh-008-edit-tool-events-redaction`), for § 8's tool events and § 11's failed-job error text (`failJob`, `jobs.ts:409`, redacted at store time): every `tool.completed` the stream sends, and each edit frame read from a tool's output, now comes from `screenToolCompleted` (`packages/host/src/edit/tool-screen.ts`); the call-site citations in § 8 and the Where-things-live table. Read against the code, `tool-events-screen.test.ts` (6 of 6 red on `2df34be`, green after), `tool-screen.test.ts` and `job-error-screen.test.ts` (red on the secret, green after); not driven in a browser or on a packed app. Before that, 2026-10-07 (working tree on `5bec532`), for the ffmpeg input limits (the import's refusal of a playlist or script, the whitelist, the hosted timeout caps; the failure-mode rows and § 7's import step), the packaged-app missing-folder rule (§ 1, § 2), the `ffmpeg-binary.ts` and `run.ts` citations those moved, and the `escapeFilterPath` finding, which is now fixed (Gotchas); read against the code and `ffmpeg-input-safety-real.test.ts` (staged ffmpeg 8.1.3), not driven in a browser or on a packed app. Before that, 2026-10-06 (working tree on `5bec532`), for the packaged-app ffmpeg paragraph in § 1 and the `ffmpeg-setup-notice.tsx` citations on this page, which moved when the reinstall branch went in; read against the code and held by unit tests (`ffmpeg-binary-bundled.test.ts`, `ffmpeg-bundled-notice.test.tsx`); not driven in a browser or on a packed app. Before that, 2026-10-05, the #130 branch merged with `origin/main` at `7354a6b`, for § 8's harness paragraph and for every `agent-run.ts` citation on this page, which moved when the harness block went in front of the stub branch (+2 lines in the header, +23 in `runEditAgent`). The Edit spec now owns the five skills (`packages/core/src/harness/modes/edit.ts`, declared in `packages/core/src/edit/harness.ts`), and a cancelled turn makes no harness tool call. Read against the merged code and the unit tests (`harness-run.test.ts`); not driven in a browser. Before that, 2026-09-28 for the five method-free skills in § 8 (`packages/core/src/edit/harness.ts`, `packages/host/src/edit/harness-run.ts`). Before that, 2026-10-02 (working tree on top of 0b61a29), a later pass that day, for § 5 (the echo and `foldApplied`), the `commitOps` / import / agent-stream passages in § 6, § 7 and § 8, the `applyOp` row of the failure table, and the first Gotchas entry: the renderer now folds each host frame once, by seq, outside any state updater, so the echoed op no longer unmounts the studio. Proven by `apps/web/lib/edit-client.test.ts` and by replaying frames captured from the live host on `:3000` (a throwaway project with an import and a split, in both arrival orders); not driven in a browser. Earlier the same day: the Edit agent's ffmpeg prompt line in § 2 (on the hosted server it no longer names the server's platform, install command or environment variable; the paragraph that listed it as the one uncovered reader of the hint is rewritten) and the `compactPrompt` / `editAgentModelId` citations in the live-path paragraph, which moved. Proven by unit tests with a Personal-parity case that was mutation-checked; not driven in a browser. Before that: 2026-10-01 (working tree on top of 0b61a29), a final pass that day, for the other hosted no-key doors in § 8 and the failure table (`Go` on a plan card, the recipe buttons and the Generate tab's submit are quiet and say why, and `sendAgent` refuses while the key is missing) and for the hosted doctor answer in § 1 and § 2 (it no longer carries `setup`). Proven by unit tests, each with a Personal-parity case that was mutation-checked; **not driven in a browser**. The citations in the passages that pass touched were re-anchored; every other `edit-studio.tsx` citation below `:450` was not re-read and may sit a few lines off after other lanes' edits. Before that, a later pass that day, for the Enterprise no-key states in § 1, § 8 and the failure table (the Agent pane's `edit-agent-needs-key` note and quiet `edit-composer-send`, the hosted one-line `edit-needs-ffmpeg`) and the testid citations into `edit-agent-panel.tsx` and `ffmpeg-setup-notice.tsx`, which moved. The hosted states are driven on `:3000` with the hosted marker and the host's answers faked in the browser (`page.route`, every non-GET aborted), not on a deployed hosted build. Before that, 2026-10-01 (working tree on top of 0b61a29) for § 1's empty-state paragraph, the Gotchas lines about it, and every `edit-studio.tsx` citation that points at or past the `!project` branch (`:715`) or that this pass re-read (the testid list at the foot included): the empty state moved out of `edit-studio.tsx` into `edit-empty-state.tsx`, so everything after it shifted up by 53 lines. Read against the files and driven read-only on `:3000` at 390, 768, 1024, 1100 and 1440 px (which element scrolls, below). Before that, 2026-09-29 for § 2 (doctor), in the working tree and not committed: the doctor route and the boot probe are
async and cached, and the packaged app no longer waits on the probe before the first paint. Before that, 2026-09-27 for the preview transport and the timeline hint, which read `edit.preview.*` and `edit.timeline.*`. Before that, 2026-09-27 for agent cards: `applyAgentOps` sets `status: "applied"` after `appendOps` succeeds, and the card offers Keep only while `proposed`. A new project name comes from `edit.defaultProjectName` (`Untitled edit` / `Suntingan baru`). Before that: 2026-09-26 for § 8 (live bindings, chat model, tool-result frames, title defaults, stub "says Hello"). Before that: 2026-09-23 at d4561b8 + uncommitted tree for § 2 (doctor), § 4 (the `appendOps` steps, desk and job
scope), § 6 (keyboard guard, drag release), § 10 (review gate, and `render` refused on `/jobs`), § 11 (generate,
the worker's tenant, the still check), § 12 (export, the desktop save dialog) and the gateway-gate failure row —
two passes that day, the Edit security fixes and the docs pass that reconciled them. Not driven. Everything else
was last verified 2026-09-20 at 6984d84, and its `handlers/edit.ts` and `edit-studio.tsx` line citations have
drifted since.

## Overview

Edit is a CapCut-shaped video editor bolted onto an agent. The owner and the agent write into **one
append-only ops log** per project; the visible timeline is a fold of that log, and every agent change
is a card with Keep / Undo / Tweak. It is not a render farm and not a cloud editor: ffmpeg runs
locally, media lives under the desk's data dir, and everything except *generate* works with no gateway
key at all.

Three things to hold onto. **The document is the fold, not the state** — `POST /ops` appends, the
server folds and snapshots, and the renderer keeps its own optimistic copy. **The project event stream
echoes your own ops back to you**, which is why the renderer applies each op by seq and once (§ 5). And **the review gate
is a pair of integers** (`lastAgentSeq` vs `ackSeq`) — nothing more — which is why it opens and closes
in ways that look surprising.

## How it works

### 1. Rail → `/edit` → shell

`mode-edit` is an ordinary work-mode rail tab (`mode-${href.slice(1)}`), present on Default since
0.14.22. The route renders `EditStudio` (`apps/web/components/edit-studio.tsx:70`), which mounts as
`data-testid="edit-studio"` (`:653`).

On mount it fires four independent reads (`apps/web/components/edit-studio.tsx:129-163`):

| Call | Used for |
|---|---|
| `GET /api/v1/edit/projects` | the project list in `edit-project-list` |
| `GET /api/v1/edit/doctor` | the `edit-needs-ffmpeg` banner |
| `GET /api/v1/settings` | `hasOpenai` → `edit-needs-key`; `editTurnCapUsd` → the turn meter |
| `GET /api/v1/videos` and `GET /api/v1/images` | the model catalogs for the Generate tab |

With no project open the studio renders `EditEmptyState` (`apps/web/components/edit-empty-state.tsx`,
mounted at `edit-studio.tsx:715-724`): `edit-project-list` (`:46`), an empty `edit-preview` div (`:101`) and an
empty `edit-timeline` div (`:106`), and an `edit-agent-panel` (`:112`) holding only
`t("edit.openProjectHint")` (`:116`). The layout answers to the **pane's width, not the window's**: the
state's root is a size container (`[container-type:inline-size]`, `:42`) and every testid is the same in
all three layouts, count 1 each. Under 40rem (a pane under 640 px) it is one column in the order list,
preview, timeline, agent, and the root is the scroller (`overflow-y-auto`, `:42`); `edit-project-list`
is then as tall as its content and does not scroll by itself. From 40rem the row beside it is
`min-h-0 flex-1` (`:43`), `edit-project-list` takes what is left (`min-w-0 flex-1`, `:45`) and is the
scroller, and the other three stack in one 16rem column (`w-64`, `overflow-y-auto`, `:97`). From 64rem the
right side is a row: a 20rem column (`w-80`, `:98`) with `edit-preview` over `edit-timeline`, then the
17.5rem agent panel (`w-[280px]`, `:111`), and `edit-project-list` is the only scroller again. Measured
on `:3000` with a long project list: pane 306 px (390 viewport) and 520 px (768): root scrolls; 776 px
(1024), 852 px (1100) and 1192 px (1440): the list scrolls. `edit-composer`, `edit-import`,
`edit-generate-tab` and `edit-ops-count` do **not** exist in this state. `edit-export` exists but is
disabled, because `!project` is the first term of its `disabled` expression (`edit-studio.tsx:684`).

`FfmpegSetupNotice` (`apps/web/components/ffmpeg-setup-notice.tsx:22`) renders **nothing** unless
`doctor.ffmpeg.found === false` (`:27`); when it does render on a non-hosted desk it is
`edit-needs-ffmpeg` (`:71-87`) holding localized `edit.ffmpeg.unavailable` and a `ffmpeg-recheck`
button (`:75-83`) that re-probes via `GET /api/v1/edit/doctor?recheck=1`. Manual CLI install
instructions (`ffmpeg-install-command`, Copy button, external link, and `ffmpeg-setup-steps`) are
never shown. **On the hosted build** (`isHostedBuild()`, `:30-36`) it is the same
`edit-needs-ffmpeg` element holding one calm line (`edit.ffmpeg.hostedUnavailable`) and nothing else:
no re-check button and no link, because a tenant cannot install anything on the server.
The hosted host agrees with that screen: its doctor answer carries no `setup` hint at all (§ 2).
The onboarding key step does not offer the notice on hosted either (`onboarding-screen.tsx:116`).

**In the packaged app (2026-10-06, in the tree, not packed).** The installer carries its own ffmpeg
(`resources/ffmpeg/`, `apps/desktop/scripts/stage-ffmpeg.mjs`), so the guide is not the answer to a failure
there. When the host's hint is `setup.bundled` (`ffmpeg-setup.ts` `usesBundledFfmpeg`: `AGENTFORGE_PACKAGED=1` and no
`AGENTFORGE_FFMPEG_PATH`), `FfmpegSetupNotice` draws a different `edit-needs-ffmpeg` (`data-ffmpeg-bundled="true"`):
one reinstall line (`edit.ffmpeg.bundledUnavailable`) plus `ffmpeg-recheck`, with no command, Copy, link or step list,
in both variants. Webdev, the hosted build and a desk that set the path itself keep everything above.
`packagedBinary` (`ffmpeg-binary.ts:193`) decides before PATH is searched, so a PATH copy never replaces the bundled
one. A bundled copy that will not run is reported as `exec_failed` against its own path, and a folder that is gone
as `missing` against the same path (`absentBundled`, `:287`), both with no fall-back to PATH (§ 2).

### 2. Doctor — ffmpeg and ASR

`handleGetEditDoctor` (`packages/host/src/handlers/edit.ts:110-122`) → `getEditDoctorAsync`
(`packages/host/src/edit/doctor.ts:90-96`). It returns `{ ffmpeg, asr, fonts }`. `recheck=1` drops the
cached probe (`resetFfmpegBinaryCache`) but is throttled to one forced re-probe every
`RECHECK_MIN_INTERVAL_MS = 2_000` (`doctor.ts:47, :55-60`), because each probe walks PATH and runs
ffmpeg and the caller is a local web page. When ffmpeg is missing the report also carries a per-OS
`setup` hint (`ffmpegSetupHint`, `doctor.ts:89`) — on a desk; the hosted answer drops it, below.

The probe itself is `resolveFfmpegAsync` (`packages/host/src/edit/ffmpeg-binary.ts:367`): `execFile`, so a
cold PATH walk (`where.exe`, ~200 ms) plus `ffmpeg -version` no longer freezes the host for ~290 ms
(measured 292 ms blocked before, ≤ 16 ms, one timer tick, after). The PATH walk is only reached when no
direct candidate settles the question: in the packaged app (`AGENTFORGE_PACKAGED=1`, no
`AGENTFORGE_FFMPEG_PATH`) the bundled copy is always the direct candidate (`packagedBinary`, `:193`), present or
not. An install that lost its `resources/ffmpeg/` folder is reported `missing` against that path
(`absentBundled`, `:287`) with no PATH walk at all, so a PATH copy never rescues a broken install; Electron without
the flag (the `desktop:dev` window) keeps the old fallback to PATH. Sync callers (`getEditDoctor`,
`doctor.ts:81`, used by the Edit agent's prompt line; `run.ts`, `recipes.ts`, `starter-media.ts`,
`meeting/audio.ts`) keep `resolveFfmpeg` (`:358`) and read the same cache. The cache is per process,
keyed on the configured `AGENTFORGE_FFMPEG_PATH` / `AGENTFORGE_FFPROBE_PATH` (`:45-46`), shared by two
callers that arrive during one walk (`resolveCachedAsync`, `:332`), and dropped by
`resetFfmpegBinaryCache` (`:55`) — the Check-again route above is its one production caller; the
component installer has no ffmpeg entry yet (`components/manifest.ts`).

**Packaged boot.** `bootstrapPackaged` (`apps/desktop/main.cjs`) writes `host-status.json` without
`editFfmpeg`, awaits `navigateToUi()`, and only then starts `recordEditFfmpeg` (`:700`), which asks this
route once (warming the cache) and writes the file again with the block. Before 2026-09-29 the probe was
awaited ahead of the first paint (269-302 ms of the ~290-320 ms between the host answering and the
window loading the UI). An absent `editFfmpeg` key therefore means "not probed yet"; `null` means the
host could not say. `doctor.mjs --desktop` waits up to 3 s for the key.

On the hosted server the handler answers `withoutBinaryPath(report)` instead (`handlers/edit.ts:117`,
`doctor.ts:42-45`): `ffmpeg.path`, the absolute path of the server's own binary, and `ffmpeg.setup`, the
server's platform, the command that installs ffmpeg on it and the environment variable that points at a
custom build, are dropped; `found`, `version` and `reason` stay. Nothing in `apps/web` reads the path,
and the hosted banner never reads the hint (§ 1): both described the operator's machine, which a tenant
cannot act on. The desk still gets both (`doctor-hosted.test.ts` holds each half, and pins the desk's
whole hint). The other reader of the hint is the Edit agent's prompt line (`ffmpegPromptLine`,
`agent-run.ts:122-140`), which calls `getEditDoctor()` directly, not through `withoutBinaryPath`. Until 2026-10-02 it
still told the model the server's platform and install command (and to have the owner "run it in a terminal, then press
Check again"), and the model could repeat that in chat. On the hosted server a missing ffmpeg is now one neutral
sentence (the video tools are not set up on this server yet, an administrator turns them on, there is nothing to
install; do not queue ffmpeg jobs), chosen by `isServerMode()`; with ffmpeg present the line is what it always was, and on
a desk the whole hint is still in the prompt. Pinned by `packages/host/src/edit/agent-prompt-hosted.test.ts`, which also
reads the prompt as the model gets it (`compactPrompt`, now exported).

`.cursor/skills/verify-agentforge/scripts/doctor.mjs` folds this endpoint into its own JSON as `edit`. A missing endpoint is a note,
not a doctor failure.

### 3. Creating a project, and starter media

`edit-new-project` → `onNewProject` (`apps/web/components/edit-studio.tsx:261-288`) →
`POST /api/v1/edit/projects` with `{name, aspect, fps: 30, starterId}`. The aspect is derived from the
starter, not from the picker (`projectAspectFromStarter`, `:891-894`).

`createEditProject` (`packages/host/src/edit/projects.ts:19-63`):

1. Inserts the `edit_projects` row with `reviewJson = {lastAgentSeq: 0, ackSeq: 0}`.
2. `seedStarterProject` (`:65-116`) adds an in-memory title clip, caption clip and `@music-bed`
   ingredient for the starters that ask for them.
3. `seedStarterMedia` (`packages/host/src/edit/starter-media.ts:171-204`) copies the bundled sample
   files out of `apps/desktop/resources/starters/` (packaged: `resources/starters`) into the desk's
   media root and lands them as clips. A file that is not there is **skipped and logged**, never
   fetched (`starter-media.ts:182-204`). If seeding throws, the project row is deleted again
   (`projects.ts:53-57`) so a half-seeded project never survives.
4. `writeSnapshot(id, 0, doc)` — the starter lands in the **snapshot**, not the ops log. That is why a
   fresh `promo-16x9` project reads `edit-ops-count` = `ops 0` with four clips on screen.

`edit-starter` labels and `edit-starter-description` come from `STARTER_PROJECTS` in core, which is
English-only; the `edit.starters.*` locale keys exist and are unreferenced.

### 4. The ops log — the one write path

Everything that changes a project goes through `appendOps` (`packages/host/src/edit/ops.ts`):

1. Per input op: compute the inverse (`computeInverse`), bump `seq` and `clock`, build an `EditOp`
   with `actor`, optional `cardId` / `undoOf` (`ops.ts:284-309`).
2. `assertAgentOpHasCard(op)` — an `agent:` op without a card is rejected (`:310`).
3. `applyOp(doc, applyable)` folds it into the in-memory doc (`:311`). **If the op is invalid the
   whole append throws**; `applyOp` is where `clip id already exists` / `asset id already exists` /
   `split atFrame must be strictly inside the clip` come from (`packages/core/src/edit/ops.ts:342-551`).
   A new asset id must be a safe `[A-Za-z0-9_-]+` token (`parseOpPayloadForWrite` in
   `packages/core/src/edit/ops.ts`), so a caller cannot use the document's asset key namespace to carry a
   filesystem path; replay remains permissive so a project saved before the rule still opens.
4. If `actor.startsWith("agent:")`, `doc.review.lastAgentSeq = seq` (`ops.ts:313-315`) — **this is the
   entire review gate**.
5. Insert the `edit_ops` row; snapshot every `SNAPSHOT_EVERY` ops (`:317-340`).
6. Update `edit_projects` (`seq`, `reviewJson`, name, fps, size) (`:343-354`).
7. `editEvents.emitEvent({type: "ops.appended", projectId, ops: applied, seq})` (`:356`).

`foldProject(projectId, workspaceId)` is also the **tenant check**: every handler calls it first, so a
project id from another desk 404s before anything else runs (see the comments at
`packages/host/src/handlers/edit.ts:191`, `:419`, `:460`).

Since Phase 3 lane A that is enforced rather than assumed. `workspaceId` is a **required** argument on
`loadProjectRow` (`ops.ts:76`), `foldProject` (`:208`) and `appendOps` (via `AppendOpsOptions`, `:31`),
and the desk is part of the `WHERE` clause instead of a follow-up comparison — a handler that forgets
the scope no longer compiles. The same rule runs down the child tables, which carry only a
`project_id`: `getEditJob` / `cancelEditJob` (`jobs.ts:180`, `:527`) pin a job to its project,
`undoCard` / `keepCard` (`undo.ts:41`, `:83`) pin a card to its project, and the unplaced routes pin
the item to the `:projectId` in their own path (`handlePostEditUnplacedPlace` / `handlePostEditUnplacedDiscard`, `handlers/edit.ts:558`, `:605`). A wrong desk and a
missing row both answer the same 404, so the error leaks nothing about what exists elsewhere.

The job runner is the one caller with no request to scope by, so it has named unscoped reads that
turn a job row the handler already checked back into a scope the rest of the store enforces:
`workerWorkspaceId` (`ops.ts:98`), `workerTenantId` (`:119`, backed by `workerProjectScope`, `:135`),
`workerTenant` (`:174`) and `workerJob` (`jobs.ts:200`). `workerTenant` is how a generate job gets the
whole `TenantContext` it spends under — see §11. The metrics writer uses `workerProjectScope` to file
each line under the project's own tenant and organization (`packages/host/src/edit/metrics.ts:70`),
and `GET /api/v1/edit/metrics` reads back only the caller's pair (`metrics.ts:105-110`,
`handlers/edit.ts:645-655`); a line from before that stamp is served on a desk and never on the
hosted server. These reads attribute work, they never authorize a caller. They are deliberate and
auditable; `edit-scope.test.ts` fails if a handler ever imports one.

### 5. The renderer's copy, and the echo

`EditStudio` opens `GET /api/v1/edit/projects/:id/events` as an SSE stream whenever a project id is set
(`apps/web/components/edit-studio.tsx:223-290`). The stream is a plain fan-out of the host event bus
filtered by project id (`packages/host/src/edit/events.ts:21-31`; handler at
`packages/host/src/handlers/edit.ts:337-371`, which folds the project first so the desk check happens
before the first frame).

The renderer reacts to four frame families (`edit-studio.tsx:248-285`):

| Frame | Effect |
|---|---|
| `ops.appended` / `edit.ops` | `foldFrame(ops)` (`edit-studio.tsx:169`): `foldApplied(projectRef.current, ops)`, then `putProject`; a `diverged` answer reloads the project |
| `card.updated` / `edit.card` | upsert into `cards`, release the emit lock |
| `job.progress` / `job.done` / `edit.job` | replace the job row |
| `tool.started` | arm the emit lock unless the tool is a job-backed one |

**The host does not filter your own ops out of this stream.** Every op therefore reaches the renderer
twice: once from the request that caused it (the `/ops` response's `applied`, an import's `op`, the agent
turn's `edit.ops` frame), once from the stream. The renderer takes that as normal, by seq. `foldApplied`
(`apps/web/lib/edit-client.ts:248`) skips any op at or below the copy's `seq` or from another project,
requires the rest to follow `seq` with no gap, and folds them (`foldOps`, and without its whole-document
validation if only that objects). It never throws. A frame that skips a seq, or holds an op that does not
fit, comes back as `diverged: true` with the copy untouched (`FoldResult`, `:219`), and the studio answers by
reloading the project from the host (`resyncProject`, `edit-studio.tsx:149`); only a failed reload shows
`edit.errors.apply`. All of it runs in `foldFrame`, on `projectRef`, which `putProject` (`:119`) moves
ahead of the render so two frames in one tick fold one after the other. Nothing applies an op inside a
`setProject` updater any more: a throw there is a throw in render, and `apps/web` has no error boundary, so
it used to unmount the whole tree.

### 6. Owner edits — keyboard, drag, `commitOps`

The keyboard handler is a window listener (`apps/web/components/edit-studio.tsx:357-410`) that asks two
things before it acts, since 2026-09-23 through `apps/web/lib/shortcut-target.ts`. **Is the studio on
screen?** Every visited work mode stays mounted behind a `hidden` pane, so a window listener outlives its
page being shown; `isInHiddenPane` (`shortcut-target.ts:23`, checked at `edit-studio.tsx:359`) answers no
for a hidden or detached studio. **Does the focused element use this key itself?** `isEditShortcutIgnored`
(`shortcut-target.ts:92`, checked at `edit-studio.tsx:364`) passes the key to any input, textarea, select or
button, to any ARIA widget that takes keys (combobox, listbox, slider, tab and the rest), and ignores any
chord with Ctrl, Cmd or Alt. The guard used to skip only text inputs, so Space on a focused button both
pressed it and toggled play, and `S` or `Delete` on a focused select split or deleted the selected clip.

| Key | Action |
|---|---|
| `Space` / `K` | toggle play |
| `S` | `split_clip` at the playhead, only when the playhead is **strictly inside** the selected clip (`:374-384`, the check at `:378`) |
| `Delete` / `Backspace` | `delete_clip` on the selection |
| `J` / `L` | step the playhead by `fps/4`, pausing playback |

There is **no `Ctrl+Z`**. Undo exists only as `edit-card-undo` on an agent card.

Dragging is in `EditTimeline` (`apps/web/components/edit-timeline.tsx:74`; `beginDrag`, `:107-167`):
mousedown on a clip body starts a `move`, on either 1.5 px edge handle a `trim-in` / `trim-out`. A locked
clip (emit lock) refuses to start a drag at all (`:110-112`). Each mouse move stores the clip's draft
both in the drag ref and in the `drafts` state that draws it (`:152-153`); mouseup hands the ref to
`finishDrag` (`:52-72`, called at `:163`), which drops the draft and sends the edit. A press with no move
has no draft and sends nothing. **The ops are sent outside the state updater** (2026-09-23): they used to
be posted from inside `setDrafts`, and React runs an updater twice under `<StrictMode>`
(`apps/web/src/main.tsx`), so on webdev every drag posted its move or trim twice.

All of them funnel into `commitOps` (`edit-studio.tsx:292-319`) → `postEditOps`
(`apps/web/lib/edit-client.ts:283`), which posts `{ops, parent, clock}`, folds the server's
`applied` into the project (through `foldApplied`, so an op the stream already delivered is skipped) and bumps
`opsPosted`. A response that does not fit the copy comes back with `diverged: true` and `commitOps` reloads
the project; a refused op comes back with `error` (the host's 400 message), which is shown inline before the
reload. `opsPosted` is the number backing `edit-ops-count`
(`edit-studio.tsx:819`) — it is a **session counter, not the ops log**, so it resets to `ops 0` on
every reload.

`postEditOps` also auto-keeps any card whose clips the owner just touched
(`cardIdsClearedByTouch`, `apps/web/lib/edit-badges.ts`, called at `edit-client.ts:250-252`): touching
an agent's clip by hand is treated as accepting that card.

The playhead is moved by clicking the timeline's **shared scroll container**, not a track
(`edit-timeline.tsx:192`, `onTrackClick` at `:100-105`), so a click on any empty pixel — including an
empty track row — seeks. A click on a clip calls `stopPropagation` and only selects.

Tests: `apps/web/lib/edit-timeline-drag.test.ts` (`finishDrag`, including "sends a move once, however many
times React runs the drafts updater") and `apps/web/lib/shortcut-target.test.ts`.

### 7. Import

`edit-import` is the first nav button (`edit-studio.tsx:744-761`) and does two things: it selects the
`upload` tool and calls `onImportClick` (`:316`).

- **Packaged (Electron):** `pickMedia()` over IPC returns a path, and the renderer posts
  `{sourcePath}` as JSON. The host accepts `sourcePath` **only** when the transport header says `ipc`
  (`packages/host/src/handlers/edit.ts:210-213`) — over HTTP it is a 400. Extension → mime is a fixed
  ladder at `:222-242`.
- **Webdev:** `fileRef.current?.click()` opens the hidden `<input type="file">` (`:745-757`), and
  `onImportFile` (`edit-studio.tsx:350-368`) posts multipart to `POST /api/v1/edit/projects/:id/import`, then
  folds the response's `op` through `foldFrame` (a no-op when the project stream already carried it, which is
  the usual order: the stream's `[add_asset, add_clip]` frame arrives before the response) and reloads the project.

Host side (`packages/host/src/handlers/edit.ts:201-316`):

1. `foldProject` (desk check), then `saveEditFile` (`:71-97`) — `assertEditUpload` enforces
   `EDIT_UPLOAD_MAX = 500 MB` and an allow-list of image/video/audio mimes (`:28-32`, `:600-607`),
   then writes `mediaRoot()/<organizationId>/<mediaId>.<ext>` and inserts a `media` row.
2. `probe(abs, projectId)` via ffprobe (`handlers/edit.ts:326`). Every ffmpeg and ffprobe run, this one
   included, is given `-protocol_whitelist file,crypto,data` in `runFfmpeg` (`edit/ffmpeg/run.ts:174`), so a
   file cannot make it open an address (SR-135, `edit/ffmpeg/input-safety.ts`). **On a probe failure the file
   is unlinked again** and the call answers `400 unsupported_media` (`:327-333`) — no orphan bytes. A
   container that is a playlist or a script (`hls`, `applehttp`, `concat`, `sdp`, `rtsp`, `rtp`, `ffmetadata`,
   `data`, `dash`) is refused inside `probe` (`recipes.ts:73`, `assertAcceptableContainer`) with its own
   sentence, `mediaFormatRefused`; the catch lets that one through (`:330-332`) instead of the generic
   `editMediaUnreadable`, and the same unlink and refund follow. The upload is stored as `<id>.<mime subtype>`
   (`extFor`, `:63`), so content decides: a text file sent as `video/mp4` that holds an `ffconcat` or
   `ffmetadata` header is detected and refused, while an HLS playlist is only detected by an `.m3u8` name and
   so fails as "could not read".
3. Duration comes from `importedClipDurationFrames`; a still image gets `STILL_IMAGE_SECONDS`
   (`packages/host/src/edit/import-duration.ts`).
4. `appendOps` with **two** ops: `add_asset` then `add_clip` at `timelineStartFrame: 0` on `v1`
   (or `a1` when the kind is audio, `:279`).
5. Returns `201 {asset, op, clipId}` where `op` is `applied[0]` — the `add_asset`.

### 8. The agent turn

`edit-composer` → `edit-composer-send` → `sendAgent` (`edit-studio.tsx:495-568`) →
`POST /api/v1/edit/projects/:id/agent` with `{text, tier}`, read as SSE. Its `edit.ops` / `ops.appended`
frames go through `foldFrame` too (`:553`), after which the turn ends with a project reload. The handler
(`packages/host/src/handlers/edit.ts:355-372`) calls `requireGatewayAllowed` **first** — a closed gate
is a flat `403 gateway_blocked` with no stream, exactly like Chat. **On the hosted build with no usable key**
the Agent pane says so before anything is sent: `edit-agent-needs-key` (the shared `NeedsKeyNote`,
`edit-agent-panel.tsx:105-109`, carrying the id `edit-agent-needs-key-note`) sits above the composer and
`edit-composer-send` is `disabled` (`:124`), from `useHostedNeedsKey()` (`edit-studio.tsx:100`) handed over
as `needsKey` (`:856`). The hook is `false` off the hosted build, so the Personal pane renders byte for byte
as before.

**Every other door to the agent is quiet too, and `sendAgent` itself refuses.** Three more controls lead to
the same refused call, and while `useHostedNeedsKey()` is true each is `disabled` with a `title` (the
catalog sentence `common.needsKey.blocked`, in the desk's language, so no new copy) and an
`aria-describedby` at the note that is on screen (`editKeyGuard`, `apps/web/lib/edit-key-guard.ts`):
`edit-plan-go` (`edit-cards.tsx:93-95`, `needsKey` handed down by the panel, `edit-agent-panel.tsx:100`),
every `edit-recipe-<id>` (`edit-recipes-panel.tsx:28-30`, dimmed too, `needsKey` from the studio,
`edit-studio.tsx:793-795`), and the Generate tab's `edit-generate-submit` (`edit-generate-tab.tsx:289-291`),
which was already disabled for a missing key on both products, so what hosted adds is the reason: the
tab's own note `edit-needs-key` gets the id `edit-generate-needs-key-note` (`:205-206`) and the prompt box
is described by it but stays editable, as the composer does. The Generate tab never touched the agent: its
`onAgentPrompt` prop is declared and unused (`edit-studio.tsx:790` still passes it), and its submit posts
`/generate`. As a backstop, `sendAgent` returns before the request when `hostedNeedsKey` is true
(`edit-studio.tsx:454`), so a stale click or a door added later cannot make the call. Every one of these
is `{}` / `false` off the hosted build (`useHostedNeedsKey`, `hostedKeyBlock`), and the Personal markup
is pinned byte for byte in `apps/web/lib/edit-hosted-needs-key.test.tsx`. A turn that is refused anyway
(a stale key flag on a verdict that has since changed) sets the catalog sentence
`common.needsKey.blocked`, which the studio does not print as the red banner (`edit-studio.tsx:721`)
because the note already says it.

`runEditAgent` (`packages/host/src/edit/agent-run.ts`) builds a per-turn budget from
`settings.editTurnCapUsd`, carries it in the run's `EditToolContext` (`agent-run.ts:252`), and picks a path:

- **Live** (a key is saved): `createRuntime(settings).execute(...)` with a compact project prompt
  (`compactPrompt`, `packages/host/src/edit/agent-run.ts:146-159`) that tells the model a title card
  is an `add_title` call in this turn. The version model is `editAgentModelId()` (`:161-168`), the
  refreshed chat default — never the literal `"edit"`. `bindings` is `editAgentBindings`
  (`packages/core/src/tools/edit/bindings.ts:5-13`), every `EDIT_TOOLS` key enabled. An empty binding
  list is what left the timeline blank: the runtime only exposes tools from bindings
  (`packages/core/src/runtime/ai-sdk-runtime.ts:430-444`), so a model with `bindings: []` can only
  talk. `onEvent` forwards `tool.completed` output that carries `ops` / `card` / `job` as
  `edit.ops` / `edit.card` / `edit.job` (`pushToolFrames`, `agent-run.ts:195`, called at `:305`; the screen is `tool-screen.ts`).
- **Harness** (a method-free sentence, live or stub): before either of those paths (`agent-run.ts:256-277`), `matchEditHarnessSkill` (`packages/core/src/edit/harness.ts`) picks one of five skills when the sentence is not already S1–S11, F1–F5, or a `generate image` / `generate video` line. The five are the Edit spec's skills: `editHarnessSpec` (`packages/core/src/harness/modes/edit.ts`) reads `EDIT_HARNESS_SKILLS`, declared beside the checks in `edit/harness.ts`, so `MODE_HARNESSES` lists them as `new` and the spec's `repairRounds` stays 0, because each retry below is inline and not a `runChecked` round. `runEditHarness` (`packages/host/src/edit/harness-run.ts`, called from `agent-run.ts`) runs only the phases that skill needs, and every tool call goes through its `invoke` (`harness-run.ts:61`), which first checks the request's abort signal: a cancelled turn makes no call, starts no job, and ends the stream without a `run.failed` (`runEditAgent`'s catch, `:316-322`), the same rule as the live path. Silence and scene probes call local ffmpeg when the clip has an asset and the runtime is live; the stub uses clip duration instead, and retries the probe once when the first pass is empty. Words are checked on the fold and retried once if they did not land. A made shot is admitted by the shared generation seam before it queues: over cap, unknown price and high-cost work become a plan and are not retried, while daily/monthly quota refusal is not retried either; the prompt goes through `withOutputLanguage` on the `edit` surface. Handing back the file checks the review gate (closed stops, no retry) and queues `export` at `h264-1080p`, retrying the start once. Every mutation is still an append to the ops log. `invoke` sends the screened copy of each tool result (`screenToolCompleted`, `harness-run.ts:77-79`) and returns the raw one to the skill, whose checks read it. A plan card on a refused spend is forwarded from the same copy (`pushTool`, `harness-run.ts:51-56`). No new control on the Edit screen.
- **Stub** (no key — the state on this desk): `runStub` matches the text against
  `STUB_EDIT_SCENARIOS` (`packages/core/src/runtime/stub-edit-scenarios.ts`), then a title-card
  fallback (`extractTitleCardText`, same file) so "Add a title card that says Hello" is `add_title`
  with `{ text: "Hello" }`, then the Fill and Generate scenario tables, and drives the **real tools**
  with canned arguments. It is scripted input, not a scripted result.

`runStub`'s shape, in order (`agent-run.ts:331`):

1. No match → `assistant.delta` with the scripted help copy, `run.completed`. No card.
2. `__undo__` (S10) → scripted undo copy only. **No card, no ops** — the owner still has to press
   `edit-card-undo`.
3. `run_recipe` (F3) → `edit.plan` frame carrying a plan card, read from the screened copy (`agent-run.ts:356-360`).
4. S9 `clear_timeline` → invokes the tool, which refuses without `confirm: true`. No card either way. Its result goes out screened (`agent-run.ts:371`).
5. A generation tool → the shared admission seam estimates and charges the turn before enqueueing (`admitAgentGeneration`, `backend.ts:117`). Over cap, unknown price or high-cost work returns a screened refusal plus an `edit.plan` card; daily/monthly quota refusal returns `spend_quota_exceeded` without a plan. A successful call emits its job frame; a refusal emits no filler assistant generation line (`agent-run.ts:450-458`).
6. Otherwise: fill in missing ids from the doc, emit `tool.started`, invoke the tool, and
   forward whatever it returned as `edit.ops` / `edit.card` / `edit.job` frames (`pushToolFrames`,
   `packages/host/src/edit/agent-run.ts:195`). `add_title` no longer requires a full ASS style:
   `{ text }` lands a clip on `v1` at frame 0 for 90 frames (`packages/core/src/tools/edit/tools.ts:265-288`).

The tool's writes go through `hostEditBackend.applyAgentOps`
(`packages/host/src/edit/backend.ts:251-288`): insert the `edit_cards` row **first**, then `appendOps`
with `actor: "agent:<runId>"` and the card id, then stamp `clip.badge = {cardId}` on the touched clips
and write a snapshot, then emit `card.updated`. The card's `verb` is mechanical — `verbFor`
(`backend.ts:51-57`) is just `ops[0].type.replaceAll("_", " ")` with the first touched clip id as the
object. That is why an S1 "Remove the silences" turn shows a card reading **`split clip · <clip id>`**
and not "Remove 3 silences": `stubEditCardCopy` is only used for the `assistant.delta` line
(`agent-run.ts:460-461`), never for the card.

### 9. Cards — Keep, Undo, Tweak, plan

`EditCards` (`apps/web/components/edit-cards.tsx:29-119`) renders, in order: the review card when the
gate is closed, then one article per card. A card is a **plan card** when its `toolKey` is
`propose_plan`, its status is `plan`, or it carries `steps` (`:25-27`) — those render as
`edit-plan-card` with `edit-plan-go`. Everything else is `edit-card`.

A card with a live job (`queued` / `running`) shows `edit-card-progress` + `edit-card-cancel`
**instead of** the three decision buttons (`:90-105`). Otherwise:

| Button | Path |
|---|---|
| `edit-card-keep` | `POST …/cards/:cardId/keep` → `keepCard(projectId, cardId, workspaceId)` (`packages/host/src/edit/undo.ts:83-100`): strip the badge, re-snapshot, status `kept`. **No ops are written.** |
| `edit-card-undo` | `POST …/undo {cardId}` → `undoCard(projectId, cardId, workspaceId)` (`undo.ts:41-80`): cancel the card's job if any, replay the ops log up to each of the card's ops, `computeInverse` for each, append the inverses as `actor: "owner"` with `undoOf`, status `undone` |
| `edit-card-tweak` | client-only — serialises the card args into `edit-composer` (`edit-studio.tsx:514-517`) |
| `edit-plan-go` | `sendAgent("Go")` (`onPlanGo`, `edit-studio.tsx:556-558`). Hosted with no key: disabled and described by the Agent pane's note (§ 8) |

Undo appends **forward** inverse ops; it never truncates the log. Because the inverses are `owner` ops,
they do not move `lastAgentSeq`, so undoing a card does not by itself reopen the export gate.

### 10. The review gate

Two integers on the project (`review: {lastAgentSeq, ackSeq}`) and one comparison:
`reviewGateOpen` (`packages/host/src/edit/review.ts:1-3`) and its renderer twin `isReviewOpen`
(`apps/web/lib/edit-client.ts:78-83`) both say `ackSeq >= lastAgentSeq`.

- `lastAgentSeq` only moves inside `appendOps` when the op's actor starts with `agent:`
  (`packages/host/src/edit/ops.ts:313-315`).
- `ackSeq` only moves via a `review_ack` op, which the renderer posts from two places:
  `edit-review-ok` → `onReviewOk` (`edit-studio.tsx:544-549`), and `onScrubBucket` (`:423-437`) once
  every integer-second bucket of the timeline has been visited.
- Closed gate → `EditCards` renders `edit-review-card` + `edit-review-ok`, and `edit-export` is
  disabled (`edit-studio.tsx:684`).
- The host enforces it independently: `handlePostEditExport` answers `400 review_required` when
  `reviewGateOpen` is false (`packages/host/src/handlers/edit.ts:526-528`).
- **The export has one door** (2026-09-23). `render` is the export's job kind, and `POST …/jobs` used to
  queue any kind it was sent, so a caller could queue a `render` there and skip both the review check
  and `/export`'s two presets. It now refuses `render` with a pointer to `/export`
  (`RENDER_JOBS_ROUTE_MESSAGE`, `handlers/edit.ts:454-455`, checked at `:473`)
  ([SR-68](../security-register.md#sr-68)). The renderer and the agent's export tool never queued it
  there.

### 11. Generate

`edit-generate-tab` opens `EditGenerateTab` (`apps/web/components/edit-generate-tab.tsx:49`), three
sub-tabs: `edit-generate-image`, `edit-generate-video`, `edit-generate-storyboard`. Storyboard is a
one-line placeholder (`:205-206`) — no prompt, no submit, no tier.

The model is **routed, not picked by default**: `routeModel` (`start-generate.ts:77-89`) asks
`routeEditModel({kind, tier, liveModelIds, requireImageToVideo})` (`:80-85`) for the tier's first id the
key's catalogue lists; a model the form names (`edit-generate-model`) only fills when routing finds
nothing, and a key whose catalogue matches nothing falls to `DEFAULT_GATEWAY_IMAGE_MODEL` /
`DEFAULT_GATEWAY_VIDEO_MODEL`, never a per-token Grok id a prepaid key cannot run (`:88`). Seconds are
snapped to the model's allow-list (`snapVideoSeconds`, `:216`), the resolution is settled the same way
(`settledResolution`, `:40-46`, `:219`), and the price shown in `edit-estimate` is `estimateJobUsd`
(`:220-224`), `price unknown` when the model has no row in the price table. The Edit agent's place-a-made-shot skill names `defaultEditGenerateModel`
(`packages/host/src/edit/model-route.ts`, read at `harness-run.ts:223`): the first id the key lists (image by `IMAGE_PREF`, video by
`VIDEO_PREF` over the probed, refusal-filtered list, the rule `defaultStudioVideoModel` uses), then
the same two constants. Agent generation that names no model — including the stub scenarios — is routed inside
`admitAgentGeneration` by the shared `resolveEditGenerationParams` before pricing. A key whose only video id is Grok still gets Grok; the constant is only the
last resort.

`edit-prompt-templates` (`apps/web/components/edit-prompt-templates.tsx:83`) renders only on the
Video sub-tab (`edit-generate-tab.tsx:291`) and again under the Videos prompt row. 19 offline templates
with cited sources (`packages/core/src/edit/prompt-templates.json`); picking one sets the prompt **and**
the seconds through the same snap (`pickTemplate`, `:113-117`) and leaves the model alone. Typing in the
prompt clears the selection (`changePrompt`, `:119-122`), which hides `edit-prompt-template-source`.
The panel's own words come from `edit.templates.*` via `t()` (`apps/web/lib/i18n.ts`): heading, All,
empty, `fromSource`, category labels, titles, prompting rules and each guide rule. The prompt that
`onPick` fills, the tips and the source note stay the cited English. An `id` desk shows the Indonesian
catalog; a missing `id` key falls back to English.

Submit posts `POST …/generate`; the handler gates on the gateway first, validates the model/still
combination, and hands off to `startGenerateJob`
(`packages/host/src/handlers/edit.ts:664-717` → `packages/host/src/edit/start-generate.ts:168`). A local
still must be media of the caller's own organization (`assertStillAvailable`, `start-generate.ts:88-101`):
another organization's media id is answered exactly like an unknown one, where it used to pass the check
and so reveal that it existed ([SR-71](../security-register.md#sr-71)).

The job row says who asked and carries no tenant. `startGenerateJob` records `requestedBy` from the
verified tenant (`start-generate.ts:252`), and `enqueueEditJob` drops any `tenant` or `requestedBy` a
request carries, writing `requestedBy` only from its own argument
(`packages/host/src/edit/jobs.ts:503-525`). The worker runs as the project's tenant, not the row's:
`workerTenant` takes tenant, organization and desk from the project and accepts the requester only
while they are still a member of that organization, through `resolvePortalTenant`
(`packages/host/src/edit/ops.ts:174-188`). The worker then re-checks the gateway gate for that tenant,
reads the still through it and hands it to the submit seam as an argument
(`jobs.ts:221-230`; the seam refuses a job handed no complete tenant, `packages/host/src/edit/wire-generate.ts:20-28`).
A job with no recorded requester, or one the organization no longer has, fails without calling the
gateway. Before 2026-09-23 the tenant came from the job's own stored request, which `POST …/jobs` wrote
from a request body ([SR-67](../security-register.md#sr-67)). The agent's generate tools queue through the same seam, with the run's own user as the requester, but only after `admitAgentGeneration` (`packages/host/src/edit/backend.ts:117`) has resolved and priced the exact job, enforced the run's turn cap and high-cost plan refusal, charged the budget before enqueueing, and registered the tenant spend reservation whose release fires when the job settles (`backend.ts:290-340`). Generation jobs that enter through the shared `startJob` tool path — storyboard frames and storyboard animation — pass the same admission before `enqueueEditJob`; the queued request carries the resolved model, seconds, resolution and count so the worker runs what was priced. If admission refuses a storyboard shot, the tool deletes the placeholders no job started and restores unstarted stills to their prior status rather than leaving them pending (`packages/core/src/tools/edit/tools.ts:737-754`, `:802-824`).
`POST …/jobs` (`handlers/edit.ts:457-492`) validates the kind against the five the queue knows
(`parseEditJobKind`, `jobs.ts:44`), refuses both generate kinds with a 400 that names `/generate` and
`render` with one that names `/export` (`handlers/edit.ts:467`, `:473`), and gates `asr` (`:478-480`).
A finished generate either lands a clip at `placeAt` or drops into the unplaced tray
(`edit-tray` / `edit-tray-place` / `edit-tray-discard`, `edit-cards.tsx:124-156`), which is the only
thing that populates the tray.

`edit-needs-key` is driven purely by `hasOpenai` from `GET /api/v1/settings` (plus `ready === false`
from `GET /api/v1/videos`) (`edit-studio.tsx:129-163`), and it disables `edit-generate-submit`
(`edit-generate-tab.tsx:290`).

### 12. Export

`edit-export` → `onExport` (`edit-studio.tsx:571-595`) posts `{preset: "h264-1080p"}`.
`handlePostEditExport` (`packages/host/src/handlers/edit.ts:522-540`) checks the review gate, then enqueues
a `render` job and answers **202** with the job row. The renderer stores the job id and watches the job
list that arrives over the event stream; `edit-export-progress` shows while it is live and
`edit-export-download` appears on `succeeded`, which then pulls `GET …/export/:jobId/file` and triggers a
browser download (`onDownloadExport`, `edit-studio.tsx:597-626`). The route serves only a succeeded `render` job, canonicalizes the first output through the edit path guard, and requires it inside the same tenant and project's scratch directory before `rangedFileResult` (`packages/host/src/file-bytes.ts`) answers 200, 206 for a `Range` or 416 past the end; anything else is the same 404 as an unfinished export. The mime and the `export.<ext>` name come from the file the job wrote. On the packaged app `apiFetch` has
already written the bytes through the native save dialog, so `onDownloadExport` returns there
(`:608`) instead of opening a second dialog for the browser download (2026-09-23; Documents and
Presentations had the same double dialog and the same fix).

The job itself runs in `packages/host/src/edit/jobs.ts:232-238` → `render`
(`packages/host/src/edit/ffmpeg/recipes.ts:221-261`): write an `.ass` document for titles and
captions, compile the concat/scale/pad filter graph (`compileFilterGraph`, `:170-195`), and run ffmpeg
into `data/edit/<projectId>/export-<uuid>.mp4` — or, for a tenant other than `local-tenant`,
`data/tenants/<tenantId>/edit/<projectId>/…` (Phase 3 lane D; see [`tenant-storage.md`](tenant-storage.md)).
Every input and output path is checked against the allow-list for that tenant and project
(`editAllowlist({ tenantId, projectId })` = that tenant's media root + that project's scratch dir, plus the
`denied` list that keeps the local tenant out of `tenants/`, `packages/host/src/edit/ffmpeg/paths.ts:63-69`).
The job runner has no request to read a tenant from, so it reads one by project id through `workerTenantId`
(`packages/host/src/edit/ops.ts:119-121`, backed by `workerProjectScope`, `:135-151`), the twin of lane
A's `workerWorkspaceId`.

### Failure modes

| Failure | Where | What the user gets |
|---|---|---|
| ffmpeg missing | `resolveFfmpegAsync` via `getEditDoctorAsync` (sync: `resolveFfmpeg`) | `edit-needs-ffmpeg` banner (`edit.ffmpeg.unavailable`) with `ffmpeg-recheck` (no manual install command); probe/cut/captions/export refuse. Hosted: the same banner as one line with no button |
| No gateway key | `hasOpenai` false | `edit-needs-key` in the Generate tab, `edit-generate-submit` disabled; everything else still works. Hosted: also `edit-agent-needs-key` in the Agent pane with `edit-composer-send`, `edit-plan-go` and every `edit-recipe-<id>` disabled and explained, and `sendAgent` refusing (§ 8) |
| Gateway gate closed | `requireGatewayAllowedFor` on `/agent`, `/generate` and `asr` on `/jobs` (`handlers/edit.ts:401`, `:661`, `:479`); again in the generate worker (`packages/host/src/edit/jobs.ts:232`) | flat `403 gateway_blocked`, no stream; the composer surfaces `edit.errors.agentFailed`. A generate job that meets a closed gate in the worker fails with the gate's message and calls nothing |
| Unsupported / oversized upload | `assertEditUpload` (`handlers/edit.ts:600-607`) | `400 invalid_request` / `unsupported_content_type` |
| ffmpeg cannot read the upload | probe catch (`handlers/edit.ts:327-333`) | `400 unsupported_media` ("could not read this file"), the saved file is unlinked |
| Upload is a playlist or script (`concat`, `ffmetadata`, `hls`, `sdp`, `dash` and the rest of `REFUSED_CONTAINER_FORMATS`) | `assertAcceptableContainer` in `probe` (`edit/ffmpeg/recipes.ts:73`); the catch rethrows it (`handlers/edit.ts:330-332`) | `400 unsupported_media` with `mediaFormatRefused` ("a playlist or a list of other files, not a video or audio recording"), file unlinked, charge refunded. A generated clip that turns out to be one fails its job the same way (`edit/jobs.ts` `probeGeneratedMeta`) |
| `sourcePath` over HTTP | `handlers/edit.ts:214-217` | `400` — IPC only |
| Op invalid (duplicate id, split outside the clip) | `applyOp` (`packages/core/src/edit/ops.ts:342-551`) | server side: the append throws, `jsonError` → 400, and `commitOps` shows the message in the red banner and reloads the project. An echoed op the copy already holds is skipped, and one that does not fit is a `diverged` reload (§ 5); the studio stays mounted |
| Project id from another desk | `foldProject(projectId, workspaceId)` | 404 before any work |
| Job id from another project | `jobInProject` (`handlers/edit.ts:171-177`) | 404 |
| Export before review | `handlePostEditExport` (`:419-421`) | `400 review_required` (the button is already disabled) |
| ffmpeg render fails | `spawnFfmpeg` under `runFfmpeg` (`packages/host/src/edit/ffmpeg/run.ts:165-219`) | job `failed`, `error: "ffmpeg recipe failed"`, partial output unlinked. **Nothing at all in the UI** |
| ffmpeg times out / cancelled | same, `:209-214` | `ffmpeg_timeout` / `job_cancelled`. On a hosted server no run outlives two hours whatever timeout it asked for (`hostedRunTimeoutMs`, `:180`); a declared media length is believed up to six hours; analysis stops at one hour and a render at two (`edit/ffmpeg/input-safety.ts`, SR-135). A desk keeps its own timeouts |
| Turn cap exceeded | `chargeTurnBudget` (`packages/host/src/edit/budget.ts:27-39`) | a refusal plus an `edit-plan-card`; no job is queued |
| Export file requested early | `handleGetEditExportFile` (`:441-443`) | `404 not_found` "Export is not ready" |

## Where things live

| File | Role |
|---|---|
| `apps/web/components/edit-studio.tsx` | The whole shell: loads, event stream, `commitOps`, import, agent, cards, export, keyboard |
| `apps/web/components/edit-empty-state.tsx` | What `/edit` shows with no project open: the project list and three placeholders, laid out by the pane's width (one, two or three columns) |
| `apps/web/components/edit-timeline.tsx` | Tracks, clips, playhead, drag / trim, `edit-zoom` |
| `apps/web/components/edit-preview.tsx` | Stage, title/caption overlays, transport, the (untestid'd) scrubber |
| `apps/web/components/edit-agent-panel.tsx` | Composer, spend meter, emit-lock line, the hosted no-key note |
| `apps/web/components/edit-cards.tsx` | `edit-review-card`, `edit-plan-card`, `edit-card`, the unplaced tray |
| `apps/web/components/edit-generate-tab.tsx` | Image / Video / Storyboard, model routing, seconds snap, estimate |
| `apps/web/components/edit-prompt-templates.tsx` | The 19 cited templates, category filter, `edit-prompt-guide` |
| `apps/web/components/edit-recipes-panel.tsx` | `edit-recipe-<id>` buttons (no wrapper testid) |
| `apps/web/components/ffmpeg-setup-notice.tsx` | `edit-needs-ffmpeg` banner and its re-probe |
| `apps/web/lib/edit-client.ts` | `postEditOps`, `foldApplied` (by seq, never throws, `FoldResult`), `isReviewOpen`, `turnSpendUsd`, the API wrappers |
| `apps/web/lib/shortcut-target.ts` | `isInHiddenPane`, `isEditShortcutIgnored`: whether a window-level shortcut belongs to the page on screen and to the focused element |
| `packages/host/src/edit/metrics.ts` | Per-tenant Edit metrics: `appendEditMetric` stamps tenant and organization off the project, `foldEditMetrics` reads back only the caller's |
| `apps/web/lib/edit-badges.ts` | Which cards an owner touch auto-keeps |
| `apps/web/lib/use-emit-lock.ts` | The 5 s agent-writing lock and the clip ids it dims |
| `packages/host/src/router.ts:212-231` | The 20 `/api/v1/edit/*` routes |
| `packages/host/src/handlers/edit.ts` | Every edit handler; upload limits and mime allow-list |
| `packages/host/src/edit/ops.ts` | `appendOps`, `foldProject`, `loadProjectRow`, `writeSnapshot` — the one write path. Every one of them takes a required `workspaceId` |
| `packages/host/src/edit/projects.ts` | Create, list, bundle, `mapCard` / `mapJob` / `mapUnplaced`. `mapJob` (`:172`) masks `error` with `redactSecrets` on every read, so a job row stored before `failJob` redacted on write still leaves the host masked (`job-error-legacy-row.test.ts`) |
| `packages/host/src/edit/starter-media.ts` | Copies bundled starter files into the desk's media root |
| `packages/host/src/edit/agent-run.ts` | The turn: live runtime or the scripted-input stub |
| `packages/host/src/edit/tool-screen.ts` | The Edit stream's screen: `screenEvent` (a run's failure message and each tool event) and `screenToolCompleted` (every tool result that leaves the stream). A raw result never reaches a frame; the model and the harness still read it. |
| `packages/host/src/edit/backend.ts` | `EditToolBackend` — what the tools are allowed to do |
| `packages/host/src/edit/undo.ts` | `keepCard`, `undoCard` (inverse ops appended forward); both take the desk and pin the card to its project |
| `packages/host/src/edit/review.ts` | `reviewGateOpen` — two integers |
| `packages/host/src/edit/budget.ts` | Per-turn cap from `settings.editTurnCapUsd` |
| `packages/host/src/edit/jobs.ts` | Job queue, the ffmpeg runner, boot interruption. `getEditJob` / `cancelEditJob` take the project; `workerJob` is the runner's own unscoped read |
| `packages/host/src/edit/events.ts` | The project event bus and its SSE encoding |
| `packages/host/src/edit/ffmpeg/recipes.ts` | `probe`, `render`, `frameAt`, `compileFilterGraph` |
| `packages/host/src/edit/ffmpeg/paths.ts` | Scratch roots, the path allow-list, `escapeFilterPath` |
| `packages/host/src/edit/ffmpeg/input-safety.ts` | The protocol whitelist, the refused container formats and the hosted timeout caps (SR-135); Meeting's `meeting/audio.ts` uses it too |
| `packages/host/src/edit/doctor.ts` | `GET /api/v1/edit/doctor` and its re-probe throttle |
| `packages/core/src/edit/ops.ts` | `applyOp` and every invariant it enforces |
| `packages/core/src/edit/fold.ts` | `foldOps` + `validateDoc` (dangling references) |
| `packages/core/src/edit/starter-media.json` | The bundled starter manifest |
| `packages/core/src/edit/prompt-templates.json` | The 19 cited video prompt templates |
| `packages/core/src/runtime/stub-edit-scenarios.ts` | S1–S10 regexes, tool keys and canned args |
| `packages/core/src/tools/edit/tools.ts` | The tool definitions the agent calls |

## Gotchas

- **An agent turn leaves a usage row against its tenant.** `rememberJobUsage`
  (`packages/host/src/edit/agent-run.ts:281` on the live path, `:245` on the harness path and `:457` on the stub path) writes to
  `tenant_usage` under mode `edit`. It used to append to one global untenanted
  `desk-usage.json`. See [`tenant-usage-ledger.md`](tenant-usage-ledger.md).

- **The event stream echoes your own ops, so the renderer applies each op once, by seq.** `appendOps`
  emits `ops.appended` unconditionally (`packages/host/src/edit/ops.ts:356`), including for the caller's
  own ops, and import's response, the agent turn's `edit.ops` frame and `commitOps`'s response carry the
  same ops again. Until 2026-10-02 the renderer applied each one inside a `setProject` updater with no
  dedupe, so the second copy made `applyOp` throw `clip id already exists` / `asset id already exists`
  from render and, with no error boundary in `apps/web`, the tree unmounted until a reload. Now every
  frame goes through `foldFrame` → `foldApplied` (see § 5): ops at or below the copy's `seq` are skipped,
  a gap or an unfit op reloads the project from the host. Do not add a path that calls `applyOp` on a host
  frame, or that applies one inside an updater; `apps/web/lib/edit-client.test.ts` pins both. The host's
  own invariants are unchanged: a duplicate id sent to `/ops` is still a 400 and the studio shows its
  message inline.
- **`edit-parity-check` has no `onClick`** (`apps/web/components/edit-studio.tsx:707-679`; the `edit-export` button under it has one, `:685`). The Parity
  button is inert; `POST …/parity` and `renderParityFrame` have no caller in `apps/web`.
- **There is no `Ctrl+Z`.** The only keys the studio binds are Space/K, S, Delete/Backspace, J and L
  (`edit-studio.tsx:344-397`). Undo is `edit-card-undo`, and only on an agent card.
- **`edit-ops-count` is a session counter.** It renders `opsPosted` (`:819-821`), which counts ops this
  tab posted, not `project.seq`. It reads `ops 0` after every reload and after every starter seed.
- **The starter is seeded into the snapshot, not the log**, so a four-clip `promo-16x9` project starts
  at `ops 0` (`packages/host/src/edit/projects.ts:45-61`). Bundled files that are missing are skipped
  with a `log.warn`, never downloaded (`starter-media.ts:182-204`).
- **`edit-export` is disabled with no project**, not only when the gate is closed
  (`edit-studio.tsx:684`) — count it as three separate reasons: no project, gate closed, export in
  flight.
- **The card verb is the op type, not the scenario copy.** `verbFor`
  (`packages/host/src/edit/backend.ts:51-57`) prints `ops[0].type.replaceAll("_", " ")`, so S1 shows
  `split clip · <clip id>`. The friendly `stubEditCardCopy` string only reaches the `assistant.delta`
  line (`agent-run.ts:454-455`), which the Edit UI does not render at all.
- **A card can exist with zero ops.** `applyAgentOps` inserts the card as `proposed` before `appendOps`.
  When the ops land, the same row is updated to `applied` and the emitted card uses that status, so
  Keep is hidden. A stub scenario whose canned frames fall outside the clip (S1's 300–1395 on a short
  clip, S2's 450/900 on already-split clips) can still leave a card with `opIds: []` if `appendOps`
  applies nothing; `lastAgentSeq` does not move, so the review gate stays open.
- **Undo does not reopen the review gate.** `undoCard` appends inverses as `actor: "owner"`
  (`packages/host/src/edit/undo.ts:65-69`), and only `agent:` ops move `lastAgentSeq`.
- **Keep writes no ops at all** — it strips the badge, re-snapshots and flips a status
  (`undo.ts:75-91`). "Keep" is bookkeeping, not a commit.
- **The owner touching an agent's clip silently keeps that card.** `postEditOps` collects
  `cardIdsClearedByTouch` and POSTs `/keep` for each (`apps/web/lib/edit-client.ts:250-252`,
  `edit-studio.tsx:205-209`).
- **The emit lock is unobservable on stub.** `onCard()` releases it (`apps/web/lib/use-emit-lock.ts:71-73`)
  and the stub emits `tool.started` and the card in the same tick, so `edit-emit-lock` never paints.
  Job-backed tools deliberately never take the lock at all (`use-emit-lock.ts:63-65`).
- **`escapeFilterPath` used to under-escape a Windows drive letter; fixed 2026-10-06 (in the tree).**
  (`packages/host/src/edit/ffmpeg/paths.ts:86`.) It emitted `C\:/…`, which ffmpeg unescapes once when it
  splits the filtergraph and once more when it splits the filter's options, so the option parser cut the
  path at its colon (`C` became a file name; ffmpeg printed "Unable to parse original_size"). When the
  timeline has a video clip, `compileFilterGraph` always attaches the `.ass` file (`recipes.ts:210-211`,
  `render` at `:259`, `frameAt` at `:218`), even with no captions and no titles, so **every such export on
  Windows failed** with `ffmpeg recipe failed`, and `frameAt()` the same. A path with no colon (macOS,
  Linux, the hosted image) was never affected. It now escapes two levels, `C\\:/…`, and a real render of a
  timeline with and without a clip, and a still frame, pass against ffmpeg 8.1.3
  (`edit/ffmpeg-input-safety-real.test.ts`). Not driven in the packaged app.
- **An export failure is silent.** `onExport` only shows an error when the POST is not ok
  (`edit-studio.tsx:571-575`); a job that fails later just clears `exporting` (`:618-625`).
- **There is no way back to the project list.** `edit-project-list` only renders in the `!project`
  branch (`:715-724`, drawn by `edit-empty-state.tsx:46`); switching projects needs a reload.
- **`sourcePath` import is IPC-only** (`packages/host/src/handlers/edit.ts:218-247`). Do not try the
  packaged path against `:3000`.
- **Most of the Edit UI below the header is still hardcoded English.** The preview transport
  (`edit-play`, frame steps, scrub) and the timeline hint, zoom label, and trim names read the
  `edit` catalog. The prompt-template panel does too, since SH-011 (`edit.templates.*`). The agent
  panel, cards, generate tab and recipes still ship literal English while matching `edit.*` keys sit
  unused. Testids stay locale-invariant. **Finding** for what is left.
- **`edit-recipes` does not exist.** Assert `edit-recipe-<id>`; there are exactly two,
  `edit-recipe-podcast-clean-up` and `edit-recipe-reels-cutdown`.
- **`edit-generate-storyboard` exists** (the sub-tab button). `edit-storyboard-generate` and
  `edit-storyboard-animate-all` do not. `animate_storyboard` is backend-only
  (`packages/core/src/tools/edit/tools.ts`).
- **`mutatingCount > 3` in the stub is dead code** (`packages/host/src/edit/agent-run.ts:356-364`):
  the counter is incremented at most once per turn.
- **The turn cap is per request, not cumulative.** `createTurnBudget` is rebuilt on every
  `POST …/agent` (`agent-run.ts:215`), clamped to `[0.5, 50]`
  (`packages/host/src/edit/budget.ts:12-17`), and the stub charges it at most once.

## Verify

`.cursor/skills/verify-agentforge/features/edit.md` — sub-features `edit-shell`, `edit-import`,
`edit-cut`, `edit-cards`, `edit-review-gate`, `edit-titles`, `edit-generate`, `edit-keep-scenarios`,
`edit-prompt-templates`, `edit-starter-media`.

DOM testids that prove it (the `edit-studio.tsx` and `edit-empty-state.tsx` lines re-read 2026-10-01; the `edit-timeline.tsx` and `settings-page.tsx` lines 2026-09-23; the other files' lines are from 2026-09-20): `edit-studio` (`apps/web/components/edit-studio.tsx:653`),
`edit-project-list` / `edit-starter` / `edit-starter-description` / `edit-project-name` /
`edit-new-project` (`apps/web/components/edit-empty-state.tsx:46`, `:54`, `:62`, `:71`, `:76`; with no project open `edit-preview`, `edit-timeline` and `edit-agent-panel` are drawn there too, `:101`, `:106`, `:112`), `edit-tier` / `edit-jobs` /
`edit-parity-check` / `edit-export` (`edit-studio.tsx:667`, `:673`, `:677`, `:683`),
`edit-export-progress` / `edit-export-download` (`:694`, `:703`), `edit-ops-count` (`:819`),
`edit-import` / `edit-generate-tab` (`:751`, one nav button per tool),
`edit-preview` / `edit-preview-video` / `edit-play` / `edit-time`
(`apps/web/components/edit-preview.tsx:189`, `:216`, `:246`, `:257`),
`edit-timeline` / `edit-zoom` / `edit-playhead` / `edit-track-<id>` / `edit-clip` / `edit-placeholder`
(`apps/web/components/edit-timeline.tsx:176`, `:187`, `:197`, `:203`, `:227`),
`edit-agent-panel` / `edit-spend-meter` / `edit-emit-lock` / `edit-agent-needs-key` / `edit-composer` / `edit-composer-send`
(`apps/web/components/edit-agent-panel.tsx:73`, `:77`, `:84`, `:103`, `:113`, `:119`),
`edit-review-card` / `edit-review-ok` / `edit-plan-card` / `edit-plan-go` / `edit-card` /
`edit-card-progress` / `edit-card-cancel` / `edit-card-keep` / `edit-card-undo` / `edit-card-tweak` /
`edit-tray` / `edit-tray-item` / `edit-tray-place` / `edit-tray-discard`
(`apps/web/components/edit-cards.tsx:44`, `:47`, `:57`, `:69`, `:78`, `:92`, `:98`, `:106`,
`:109`, `:112`, `:137`, `:141`, `:144`, `:147`),
`edit-generate` / `edit-generate-image` / `edit-generate-video` / `edit-generate-storyboard` /
`edit-needs-key` / `edit-generate-tier` / `edit-estimate` / `edit-generate-model` /
`edit-generate-seconds` / `edit-generate-still` / `edit-generate-still-clip` / `edit-generate-prompt` /
`edit-generate-submit` (`apps/web/components/edit-generate-tab.tsx:169`, `:174`, `:182`, `:190`,
`:197`, `:209`, `:221`, `:228`, `:236`, `:246`, `:258`, `:268`, `:279`),
`edit-prompt-templates` / `edit-prompt-template-categories` / `edit-prompt-template-category-<id>` /
`edit-prompt-template-list` / `edit-prompt-template-<id>` / `edit-prompt-template-source` /
`edit-prompt-guide` (`apps/web/components/edit-prompt-templates.tsx:89`, `:91`, `:96`, `:107`,
`:117`, `:130`, `:41`, `:70`),
`edit-recipe-<id>` (`apps/web/components/edit-recipes-panel.tsx:19`),
`edit-needs-ffmpeg` / `ffmpeg-recheck`
(`apps/web/components/ffmpeg-setup-notice.tsx:32`, `:53`, `:61`, `:72`, `:79`; hosted line `:32`,
bundled line `:53`, generic unavailable line `:72` — manual install commands removed per repo policy),
`settings-edit-turn-cap` (`apps/web/components/settings-page.tsx:496`).

Unit proof for the 2026-09-23 fixes: `packages/host/src/edit/jobs-route.test.ts` (the kinds `POST …/jobs` accepts, refuses and gates), `generate-tenant.test.ts` and `wire-generate.test.ts` (the worker's tenant), `metrics-scope.test.ts` (per-tenant metrics), `still-scope.test.ts`, `doctor-hosted.test.ts`, and on the renderer `apps/web/lib/edit-timeline-drag.test.ts`, `shortcut-target.test.ts` and `desktop-download-wiring.test.ts`.

Doctor proof: `node .cursor/skills/verify-agentforge/scripts/doctor.mjs` with
`edit.ffmpeg.found: true`. Packaged proof needs `doctor.mjs --desktop`, not `:3000`.

## Why

**Why the ops log is append-only with forward inverses rather than a stack.** `[Direct]` `undoCard`
(`packages/host/src/edit/undo.ts:57-69`) replays the log prefix before each of the card's ops,
computes the inverse against that exact base, and appends the inverses as new ops with `undoOf` set —
it never deletes a row. `[Supported]` `appendOps` stores `inverseJson` on every op at write time
(`packages/host/src/edit/ops.ts:208`, `:247`) and snapshots every N ops (`:254-261`), which only makes
sense for a log meant to be replayed rather than rewound. `[Inferred]` the reason is that the owner and
the agent share one log, so a stack pop would have to decide whose change to drop; a forward inverse
keeps both histories intact and lets a card be undone out of order. **Confidence: high for the
mechanism, medium for the motive.**

**Why the review gate is two integers and not a per-card flag.** `[Direct]` `reviewGateOpen`
(`packages/host/src/edit/review.ts:1-3`) is `ackSeq >= lastAgentSeq`, and `lastAgentSeq` is written
only by `appendOps` when the actor is an agent (`ops.ts:206-208`). `[Direct]` the same rule is
duplicated in the renderer (`apps/web/lib/edit-client.ts:78-83`) so the button state and the host's
`400 review_required` (`packages/host/src/handlers/edit.ts:415-417`) cannot disagree. `[Inferred]` a
sequence comparison means *any* agent write since the last ack closes the gate, which is stricter and
much cheaper than tracking per-card acknowledgement — but it is also why an owner-actor undo does not
reopen it. **Confidence: high for the mechanism.**

**Why `sourcePath` import is refused over HTTP.** `[Direct]` `packages/host/src/handlers/edit.ts:218-247`
returns `400 "sourcePath is only valid over IPC"` when the transport header is not `ipc`. `[Inferred]`
the handler would otherwise `readFile` an arbitrary absolute path on behalf of any page that can reach
`:3000` — a local file read primitive. The IPC check is the boundary because in the packaged app the
path came from the OS file dialog (`pickMedia`), not from the page. **Confidence: high for the
mechanism, high for the motive given the shape of the check.**

**Why every ffmpeg path goes through an allow-list.** `[Direct]` `editAllowlist`
(`packages/host/src/edit/ffmpeg/paths.ts:63-69`) is that tenant's media root plus that one project's
scratch dir, and `assertInsidePath` rejects empty paths, NUL bytes, UNC/device paths and drive-relative
paths (`:97-108`) before resolving — then checks the `denied` roots before the allowed ones, which is what
stops the local tenant reaching `media/tenants/<other>/…`. `render` and `frameAt` run every input and
output through it (`recipes.ts:233`, `:236`, `:267`, `:270`). `[Inferred]` ffmpeg takes paths from a document that an agent can
write, so the allow-list is the line between "the agent edits the owner's timeline" and "the agent
names any file on the disk". **Confidence: high.** The allow-list names which *files* ffmpeg may open. The
export download is narrower still: after SR-298 it is not an ffmpeg input at all, only a succeeded render's
canonical output inside the same tenant and project's scratch directory. A second lock, added 2026-10-06
(SR-135), keeps an input from naming an *address*: `runFfmpeg` puts
`-protocol_whitelist file,crypto,data` before every input (`run.ts:174`), and a playlist or script upload
is refused at the probe, since such a file names other files or addresses of its own.
