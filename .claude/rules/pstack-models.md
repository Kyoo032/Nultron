# pstack model configuration. One line per role. Delete a line to fall back to the skill default.
# Canonical source: ~/.t3/pstack/pstack-models.md (synced via ~/.t3/pstack/sync-pstack.sh).
# Synced to: ~/.gemini/config/rules/pstack-models.md (with Antigravity frontmatter), ~/.t3/userdata/providers/antigravity/*/config/rules/, ~/.claude/rules/pstack-models.md, ~/.codex/AGENTS.md, ~/.cursor/rules/pstack-models.mdc, ~/.grok/rules/pstack-models.md, and repo .claude/rules/pstack-models.md.
# `inherit-parent` or `auto` as a value: the role runs on the parent chat model (omit model override). Alias entries in a panel list still count toward its fan-out.
# Constraints (owner, 2026-12-03): never use fast mode (`fastMode: false` / `speed: "standard"`), and never use `claude-fable-*` (Pro subscription has no Fable access).
# How to spawn each model inside T3 Code (call `orchestrator_capabilities` once per thread before the first `delegate_task`):
# - `swe-2-1-medium` (Devin SWE-2.1): `delegate_task` with `{ providerInstanceId: "acpRegistry_devin", model: "swe-2-1-medium", options: { thought_level: "<effort>", speed: "standard" } }`. Efforts: low, medium, high, xhigh.
# - `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`: in Claude Code, native `Agent` with `model: "opus"|"sonnet"|"haiku"` and `effort: "<effort>"` (no fast mode); in T3 Code / non-Claude hosts (or background / worktree delegates), `delegate_task` with `{ providerInstanceId: "claudeAgent", model: "<slug>", options: { effort: "<effort>", fastMode: false } }`. Efforts: low, medium, high, xhigh.
# - `gemini-4-neon`, `gemini-4-hydrogen`, `gemini-4-carbon`: `delegate_task` with `{ providerInstanceId: "antigravity", model: "<slug>", options: { thought_level: "<effort>" } }` (or native `invoke_subagent` when running on the parent Antigravity model with no override). Efforts: low, medium, high, xhigh (`gemini-4-carbon` caps at high).
# - `gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6.1-terra`, `gpt-6.1-sol`: `delegate_task` with `{ providerInstanceId: "codex_98f2b5d4-dd86-4b94-b768-e7c56c6df49b", model: "<slug>", options: { reasoningEffort: "<effort>" } }`. Efforts: low, medium, high, xhigh.
# Vendors (for cross-judge checks): claude (opus, sonnet, haiku), gemini, devin (swe-2-1-medium), openai (gpt-*).
# defaults: 3
# budget: medium (high)
feature, refactoring: swe-2-1-medium high
bug-fix: swe-2-1-medium high
perf-issue: claude-opus-5-5 high
hillclimb: swe-2-1-medium high
judgment and prose: gemini-4-neon high
arena runners: claude-opus-5-5 medium, gemini-4-neon high, swe-2-1-medium medium
arena cross-judge pool: claude-opus-5-5 medium, gemini-4-neon high, gpt-6.2-sol medium
swarm workers: swe-2-1-medium medium
interrogate reviewers: claude-opus-5-5 medium, gemini-4-neon high, gpt-6.2-sol medium
