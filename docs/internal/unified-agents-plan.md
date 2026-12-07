# Unified agents plan (2026-12-07)

Status: **implemented on 2026-12-07 (Phases 1 to 6, target `nultron-enterprise`).**

Goal: one agent model. Every agent on a desk is the same kind of object, an editable, user-owned agent. Specialists and team bots stop being two products. Built-in specialists become **templates** (guided presets) that seed editable agents, and the team builder becomes a guided way to create specialized agents from a brief.

Owner decisions this plan follows (2026-12-07):

1. One Agents page at `/agents`. The team page and the virtual-agents page become one page.
2. Built-in specialists are added as **editable copies** seeded from the preset. The preset provides guidance and never overwrites user edits.
3. Unified model. Anything the brief flow creates is an ordinary agent, not a second product, while staying specialized for the user's request.

## Adopted open decisions (2026-12-07)

1. **Studios.** `productModes` stays responsible for optional deep-work studio screens (`/dashboard`, `/research`, `/finance`, and the other studios), separate from desk agents. The fresh-desk invariant stays intact (`FIRST_RUN_MODES = ["chat"]` and `HOSTED_FIRST_DESK_MODES = ["chat"]`).
2. **Ownership.** Agent copies are visible desk-wide (`visibility: "workspace"`). Each copy is editable and deletable by its creator (`createdByUserId === tenant.userId`) or a desk admin or owner (`canAdminister(tenant.role)`). The default chat agent (`quick-chat`) is never editable or deletable.
3. **Template updates.** Template-seeded copies store `config.template` and `config.templateHash` (a deterministic 64-bit FNV-1a hash of template role, prompt, suggested tool keys, and worker). When a built-in template changes, `templateUpdated: true` shows a non-destructive `"Template updated — review"` hint with **View template**, **Keep my edits** (`acknowledgeTemplateUpdate: true`), and **Reset to template** (`resetToTemplate: true`), without overwriting user edits.

## Target model

| Before | After |
|---|---|
| Virtual agent (14 mode specialists, fixed in code) | **Template** (read-only guidance: role, prompt, suggested tools, when to pick it) plus an **agent copy** when added |
| Team bot (`tb-` row) | **Agent** in the same list and editor |
| Team page / propose / hire | **Build from a brief** that proposes editable agent drafts |
| `/workspaces` and `/team` | One `/agents` page (`/workspaces` in chat-first layout and `/team` redirect to `/agents`) |
| `delegate` targets split into modes and bots | `delegate` targets any live non-default agent on the desk |

## Phase 1: Core template catalog and shared types

Files: `packages/core/src/agents/templates.ts`, `packages/core/src/agents/unified-agent.ts`, `packages/core/src/agents/virtual-agents.ts`, `packages/core/src/agents/service.ts`, `packages/core/src/agents/delegation.ts`, `packages/legal/src/templates.ts`, `packages/marketing/src/templates.ts`, `packages/university/src/templates.ts`.

- Add `packages/core/src/agents/templates.ts` as the single browser-safe catalog contract:
  - `AgentTemplate` carries `id`, `label`, `role`, `prompt`, `suggestedToolKeys`, optional `worker`, `recommendedModel`, optional `mode`, `source`, `versionHash`, `conversation`, `loop`, `skills`, `repairRounds`, `budget`, and `guidance` (`whatItIsFor`, `whenToPick`, `sampleAsks`).
  - Build `BUILTIN_AGENT_TEMPLATES` from `SPECIALTIES`, `MODE_HARNESS_SPECS`, and `VIRTUAL_AGENTS` for all 13 non-chat modes, and merge optional pack templates with `composeAgentTemplateCatalog`.
  - Enforce the tool ceiling in `clampAgentTools`: drop any tool outside `FULL_CHAT_TOOLS` and always keep a template's `worker` tool when present.
- Add `packages/core/src/agents/unified-agent.ts` with `UNIFIED_AGENT_CONFIG_KEYS`, `UnifiedAgentView`, `UnifiedAgentsListResponse`, `AGENT_TOOL_GROUPS`, slug and provenance helpers, identity closing (`buildUnifiedAgentClosing`), draft sanitization, and deterministic offline fallback proposals (`proposeAgentsDeterministic`).
- Keep `VIRTUAL_AGENTS` as the internal specialty and budget lookup.
- Migrate `packages/legal`, `packages/marketing`, and `packages/university` to export `AgentTemplate[]`, retiring `AgentPack` and `packages/core/src/agents/default-template.ts`.
- Block republishing or creating revisions on archived agents in `AgentService`.

## Phase 2: Host unified agent API

Files: `packages/host/src/agent-templates.ts`, `packages/host/src/unified-agents.ts`, `packages/host/src/router.ts`, `packages/host/src/role-policy.ts`, `packages/host/src/handlers/agents.ts`, `packages/host/src/handlers/misc.ts`, `packages/host/src/handlers/team.ts`, `packages/host/src/virtual-agents.ts`, `packages/host/src/runs.ts`.

Routes:

- `GET /api/v1/agents` returns `{ agents, templates, toolCeiling }` for the desk, with default chat first and each agent tagged with `provenance` (`default`, `template:<id>`, or `custom`) and `templateUpdated`.
- `POST /api/v1/agents` creates a blank custom agent or seeds an editable copy from `templateId`.
- `PATCH /api/v1/agents/:agentId` edits name, role, prompt, tier, and tools through `agentService.createRevision`, or handles `resetToTemplate` and `acknowledgeTemplateUpdate`.
- `DELETE /api/v1/agents/:agentId` tombstones all versions of the agent (`config.archived = true`) while keeping its row and threads intact.
- `POST /api/v1/agents/propose` proposes specialized agent drafts from a brief, guarded by `requireGatewayAllowedFor`, `withRunSlot`, and `admitInternalGenerativeCall`, with deterministic fallback on model or parse failure.
- `POST /api/v1/agents/install` creates ordinary unified agent rows from up to 8 accepted drafts.
- `GET /api/v1/templates` serves `{ templates: listAgentTemplates() }` from the unified catalog.

Compatibility: `/api/v1/virtual-agents` and `/api/v1/team*` remain as thin compatibility aliases so existing clients and studio activation keep working.

Run policy (`runPolicyFor` in `packages/host/src/virtual-agents.ts`): template copies and custom agents run from their stored published version while the host keeps the ceiling:

- the prompt is the user's published `version.systemPrompt`;
- enabled tool bindings may narrow the tool set, never widen it beyond `FULL_CHAT_TOOLS`, and worker-backed templates keep their worker tool;
- the budget stays `FULL_CHAT_BUDGET` from the host, never from the stored row.

## Phase 3: Idempotent migration

File: `packages/host/src/unified-agents-migration.ts`.

- `migrateDeskToUnifiedAgents` runs idempotently on desk access and never modifies `workspaces.productModes`.
- For non-chat modes in `productModes`: promotes existing live `va-<mode>` rows in place with `config.template = mode`, `templateHash`, `role`, `tier`, and `edited: false` (preserving row ids and threads), skips archived rows so deleted agents are never resurrected, and creates missing template rows.
- For existing `tb-` rows: promotes live `config.teamBot === true` rows to `visibility: "workspace"` and marks released `config.teamBot === false` rows with `config.archived = true` across all versions.

## Phase 4: Unified web UI

Files: `apps/web/lib/unified-agents.ts`, `apps/web/components/agents-page.tsx`, `apps/web/components/agent-editor.tsx`, `apps/web/components/agents-page.css`, `apps/web/components/agents-shell.tsx`, `apps/web/components/agent-rail.tsx`, `apps/web/components/agent-home.tsx`, `apps/web/components/agent-chat-pane.tsx`, `apps/web/components/agent-harness-panel.tsx`, `apps/web/src/App.tsx`, `apps/web/src/pages/chat-page.tsx`.

`/agents` and `/agents/:agentId` replace both tabs:

1. **Your agents** lists every desk agent, default first, with name, role, provenance chip, optional template-update badge, Open chat, Edit, Delete, and **New agent**.
2. **Add from templates** shows template cards with guidance (`whatItIsFor`, `whenToPick`, `sampleAsks`), suggested tools, and **Add**.
3. **Build from a brief** turns a brief into proposed drafts with a one-line rationale and editable fields, then installs selected drafts as ordinary agents.

**Agent editor** (`apps/web/components/agent-editor.tsx`):

- edits name, role, system prompt, model tier (`fastest`, `daily`, `reasoning`), and tools grouped by `AGENT_TOOL_GROUPS` with the host ceiling note and locked required worker tools;
- shows template guidance beside the fields, plus **View template**, **Reset to template**, **Keep my edits** when `templateUpdated` is true, and **Save and publish**.

**Rail and chat**:

- `AgentRail` renders one "Your agents" section from `useUnifiedAgents` and removes `rail-team-bots`. Templates never appear in the rail.
- `ChatPage` routes every `/chat?agent=<handle>` through `AgentChatPane`. `AgentHome` and the header read stored agent name, role, and prompt summary; `AgentHarnessPanel` shows agent details, provenance, and an Edit link.
- `/workspaces` (in `chat-first` layout) and `/team` redirect to `/agents`. `/studio/*` stays parked and redirects to `/chat`.

## Phase 5: Unified delegation

Files: `packages/host/src/team-bots.ts`, `packages/host/src/delegation/run-delegation.ts`, `packages/host/src/delegation/session-store.ts`, `packages/host/src/delegation/delegate-tool.ts`.

- `resolveDelegatable` resolves any live non-default agent on the desk by slug, mode shorthand, or name, dropping the mode-versus-bot split.
- `delegationRoster` returns unified `UnifiedDelegationAgent` entries (with `/api/v1/team` deriving legacy `{ modes, bots }` projection).
- `delegationTargetsLine` formats one unified list of delegatable agents.
- `runDelegation` runs the target's stored `version.systemPrompt` with `DELEGATED_RUN_RULES`, clamps tools through `delegateToolKeys` (excluding `delegate`, `image_generate`, and `video_generate`), keeps `DELEGATE_BUDGET`, and preserves egress taint.

## Phase 6: Locales, tests, and docs

- Add EN and ID keys for templates, editor, provenance, and brief drafting in `apps/web/locales/{en,id}/agents.json`. Retire `apps/web/locales/{en,id}/team.json` and remove `"team"` from `apps/web/lib/i18n.ts` (32 namespaces total).
- Cover template catalog, unified CRUD, tool clamping, archive immutability, migration idempotence, brief proposals, unified delegation, and web UI in Vitest and Playwright.
- Refresh `docs/product-modes.md`, `docs/internal/chat-first-plan.md`, the affected maps under `docs/internal/maps/`, the verification recipes under `.cursor/skills/verify-agentforge/features/`, `lanes.json`, and `docs/internal/unreleased.md`.

## Safety invariants (unchanged)

- Users edit prompts and may narrow tool sets, never widen past `FULL_CHAT_TOOLS`. The host owns tool bindings and `FULL_CHAT_BUDGET`.
- Worker-backed templates keep their required worker tool; prompt edits cannot bypass tool or budget checks.
- Paid media permission cards (SR-167), outbound PII masking, and egress guards remain intact.
