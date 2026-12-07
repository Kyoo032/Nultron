# Release and sync lanes

Target: `nultron-enterprise`. Lanes: `enterprise`, `tester`.

Last verified: 2026-12-07 on `dev` (live production `main` at `c4e2167f`). Branch trigger and promotion gates are live: `main` branch protection is active (required `checks` and `Devin Review` status checks, conversation resolution, `enforce_admins: true`, no force-push or deletion), `PR validation` runs same-repo checks on the isolated Dell `nultron-ci` runner (kept apart from `nultron-deploy`, SR-267), and the GitHub environments `preview` (restricted to `dev`) and `production` (restricted to `main`) are configured with `NULTRON_PREVIEW_ENABLED=true` and `NULTRON_PRODUCTION_ENABLED=true`. Automated preview and production rollouts are live — verified in production through `c4e2167f` on 2026-12-06 (PR #310 on 2026-12-03 at `c7be54ef`, PR #316 on 2026-12-04 at `48d06dc7`, PR #330 on 2026-12-06 at `c4e2167f`; see the [deploy log](../../../webapp-deploy/DEPLOY-LOG.md)). On `dev`: `scripts/ci-local.mjs` executes steps in three safe phases (serial preflight → parallel heaviest-first static/tsc/audit/lane-guard/bundle pool, configurable via `--concurrency` → exclusive per-suite Vitest/sandbox/TLC phase), caches incremental `--noEmit` TypeScript `.tsbuildinfo` per checkout root on non-`--formal` runs (`tscBuildInfoPath`, `CI_LOCAL_TSC_CACHE_DIR`), and pairs fail-closed `--affected [baseRef]` targeting with `scripts/affected-tests.mjs` (symbol-aware barrel filtering, route-aware hubs on `packages/host/src/router.ts`, `packages/host/src/register-tools.ts`, and `apps/portal/src/routes/index.ts`, literal `readFileSync` wiring edges, mandatory fast security-invariant sweeps, changed-file Biome checks, and fail-closed fallback to full suites on deletions/renames/configs/global triggers). `.github/workflows/pr-validation.yml` runs `CI_LOCAL_TSC_CACHE_DIR="${HOME}/.cache/nultron-tsc" pnpm ci:local --affected "$BASE_SHA"` on topic PRs to `dev` (skipping redundant `pnpm` reinstalls and unaffected sandbox rebuilds), while promotion PRs to `main` still run the full cold `pnpm ci:local --formal` suite without `--affected` or incremental caches and use `node scripts/hosted-deploy-gate.mjs ancestry "$BASE_SHA" "$PREVIEW_SHA"` (PR #342) so pure `dev` → `main` promotion merge commits do not force ceremonial sync PRs. Earlier on 2026-12-07 (`t3/unified-agents-orchestrator-rollout`): added four Unified Agents ownership globs to `lanes.json` (`packages/core/src/agents/{templates,unified-agent}*.ts`, `packages/host/src/{agent-templates,unified-agents*}.ts`, `apps/web/components/{agents-page,agent-editor}.{tsx,css}`, `apps/web/lib/unified-agents*.ts`), all mapped to `docs/internal/maps/virtual-agents.md` under lanes `["enterprise", "tester"]`.

## Branch and environment map

| Ref | Role | Deployment |
|---|---|---|
| Topic branch from `origin/dev` | Changes reviewed in a PR to `dev` | No hosted deploy |
| `dev` | Integration; only source for hosted previews | Private preview with separate services, credentials, databases, and volumes |
| `main` | Production; accepts promotion PRs from `dev` | Production, after automatic deployment is enabled |

The existing live Compose stack is under `/opt/nultron`. See the [deploy log](../../../webapp-deploy/DEPLOY-LOG.md). Do not reuse its databases, secrets, or volumes for previews. The retired single-desk volumes are cold references, not a preview environment.

## Bootstrap

1. Preserve uncommitted work and any branch tips not accounted for by `main` or `dev`. Verify merged PRs and linked worktrees before deleting topic branches. Do not delete or force-push `main` or `dev`.
2. Fetch origin and verify that `origin/dev` is an ancestor of `origin/main`. Fast-forward `dev` to that baseline before the first topic PR. If the branches have diverged, reconcile them by PR instead of resetting either branch.
3. Configure the private preview host and run a smoke test without production credentials or data. Test app sign-in, portal health, and database preparation before using preview results to approve a promotion.
4. Verify strict local CI in the deployment runner. Missing Java or pinned TLC must fail the formal gate. A skipped proof or an unreachable audit registry is not a pass.
5. `main` protection is active (2026-12-03): it requires a reviewed PR, the `checks` job and `Devin Review` from `PR validation`, conversation resolution, and `enforce_admins: true`, and disallows force pushes and deletion. Re-verify the rule before changing production automation. The workflow runs topic checks for PRs to `dev`. Promotion requires a successful preview rollout for the exact PR head SHA, `main` already in that candidate’s history, and passing formal checks.

## Connect the hosted environments

1. Create GitHub environments `preview` and `production`. Restrict `preview` to `dev` and `production` to `main`. Do not store these credentials as repository-wide secrets. Keep both deployment flags off while provisioning.
2. Set `DEPLOY_HOST` and `DEPLOY_USER` separately in each environment. Supply a scoped `DEPLOY_SSH_KEY` and an independently verified `DEPLOY_KNOWN_HOSTS` entry. The SSH account must have a forced deploy command, not general shell access or forwarding.
3. Install `webapp-deploy/scripts/receive-hosted-deploy.sh` outside the candidate checkout, owned by the operator and not writable by the SSH account. Bind it as the key's forced command with three fixed arguments: `preview` or `production`, the absolute directory of trusted rollout hooks, and an absolute deploy state directory writable by that account. Initialize `<state>/source` as a dedicated clone with read-only access to the canonical origin. Do not use a live checkout or put hooks in the candidate tree. The receiver locks the target, fetches the assigned ref, refuses stale commits, and issues a receipt only after the required hooks succeed. Rotate the owner-only logs under `<state>`.
   - Each trusted hook receives the branch, the exact SHA, and the source clone path. The production `backup` hook must create and verify an encrypted pre-deploy backup. A failure stops the rollout.
   - `rollout` must build and deploy exactly the supplied SHA with the target's reviewed Compose procedure. It owns rollback on rollout failure. `verify` checks the app and portal running versions, health, and sign-in, and records the deployment. An SSH connection or exit code without the receiver's SHA receipt is not proof.
4. Set `NULTRON_PREVIEW_ENABLED=true` only when the private target is ready. Verify a `dev` rollout, and check that a stale SHA and a failed health probe do not receive a receipt.
5. Set `NULTRON_PRODUCTION_ENABLED=true` only after Rizky authorizes cutover. The production job refuses an unprotected `main`, an unverified preview, a direct push rather than a `dev` promotion merge, a tree that differs from preview, or a superseded commit. Verify the recorded production SHA, backup, and health on the first authorized deploy.

## Promotion and deploy

1. Open topic PRs against `dev`. Run the lane guard and `pnpm ci:local`. Keep `Lanes: enterprise, tester` on changes that touch both lanes through protected files.
2. Deploy the exact merged `dev` commit to preview. Record the commit SHA and smoke-test result. Do not publish preview links.
3. Open a promotion PR from `dev` to `main`. Check `origin/main...origin/dev` with `pnpm lane-guard --branch main origin/main...origin/dev` so the promotion rules apply even when you run them on `dev`. Run `pnpm ci:local --formal` and require Rizky's approval. If `dev` moves, verify the new candidate before merging. Merge without squash or rebase so production retains the tested history.
4. Once enabled, deploy the exact `main` merge commit. Use the existing Compose path and pin both app and portal artifacts to that SHA. Serialize production deploys. Verify a pre-deploy backup, check both services and public health after rollout, and record the SHA and backup in the deploy log. Rehearse image rollback before activation. A database migration is not undone by rolling back images.
5. Sync `main` back into `dev` when `main` has commits that `dev` does not. Verify the resulting preview before the next promotion.

Until automation is verified and explicitly enabled, the existing manual production approval still applies. Running `scripts/release-web.mjs` publishes a customer deployment bundle; it is not the hosted auto-deploy trigger.
