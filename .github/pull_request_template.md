<!--
Title: start with the Dev Findings key, for example "DFIND-166: fix the session revoke".
Work is filed in Notion's Dev Findings board, not as GitHub issues.
Keep the "Closes DFIND-###" line below so the Notion card links this PR and moves to Done when it merges.
Use "Refs DFIND-###" instead for a PR that should link the card without closing it.
-->

## What and why

<!-- One or two sentences. -->

Closes DFIND-

## Checks

- [ ] Title starts with the DFIND key (`DFIND-###: ...`)
- [ ] Branched from `origin/dev`; this PR targets `dev` (or is a `dev` → `main` promotion)
- [ ] `pnpm ci:local` passed: `.ci-local/<timestamp>/summary.md`
- [ ] Tests added or updated for the change
- [ ] Touched maps in `docs/internal/maps/` and `docs/internal/unreleased.md` updated, if relevant

Lanes: <!-- enterprise and/or tester; required when touching protected files -->
