---
name: change-agentforge
description: The ordered sequence for ANY change to this repo. First check where you are (pnpm where, or the two git commands), then pick the row that fits the change: a topic PR to dev or a production promotion to main. Name the lanes, read the map page, check blast radius on shared files, edit only owned paths, refresh the map and recipe, run lane-guard and ci:local, then open the pull request or commit as the row says, then run the sync steps. Use before editing, and when briefing a subagent.
---

# Change agentforge

Agent guardrail, same class as `AGENTS.md`. Not part of any product. It ships in no installer or image.

## Change flow

Target: `nultron-enterprise`. `dev` is integration and private preview. `main` is production. These are the only long-lived branches.

1. Run `pnpm where`. Read [AGENTS.md](../../../AGENTS.md), the [release and sync map](../../../docs/internal/maps/release-and-sync-lanes.md), and the subsystem map in [lanes.json](../../../lanes.json).
2. Fetch origin. Cut a topic branch from `origin/dev` in a topic worktree. Open the PR against `dev` only when Rizky asks. Do not modify an unrelated dirty checkout.
3. Name the affected lanes: `enterprise`, `tester`, or both. Paste [preamble.md](preamble.md) into a subagent brief. Check the blast radius of protected or shared files before editing.
4. Update the subsystem map, matching verification recipe, and unreleased log. Run `pnpm lane-guard`, `pnpm maps:check`, and `pnpm ci:local`. Drive product changes using [verify-agentforge](../verify-agentforge/SKILL.md). Attach the CI summary and verification evidence to the PR.
5. Commit or push only on request. Stage only named paths. Add a `Lanes:` line to commits and PRs that touch protected files.
6. Promote with a `dev` → `main` PR only after the exact candidate passes the private preview and the formal checks. Follow the release and sync map. Never push directly to `main` or deploy from the preview worktree.
