# Release and sync lanes

Target: `nultron-enterprise`. Lanes: `enterprise`, `tester`.

Last verified: 2026-12-02, working tree over `608a267c`. GitHub and the local preview worktree use `dev`. Hosted preview and production automation are not active.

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
5. Rizky configures `main` protection to require a reviewed PR and the `checks` job from `PR validation`, and to disallow force pushes and deletion. Verify the rule before enabling production automation. The workflow runs the topic checks for PRs to `dev` and the formal profile for promotion PRs from the repository’s `dev` branch.

## Promotion and deploy

1. Open topic PRs against `dev`. Run the lane guard and `pnpm ci:local`. Keep `Lanes: enterprise, tester` on changes that touch both lanes through protected files.
2. Deploy the exact merged `dev` commit to preview. Record the commit SHA and smoke-test result. Do not publish preview links.
3. Open a promotion PR from `dev` to `main`. Check `origin/main...origin/dev` with `pnpm lane-guard --branch main origin/main...origin/dev` so the promotion rules apply even when you run them on `dev`. Run `pnpm ci:local --formal` and require Rizky's approval. If `dev` moves, verify the new candidate before merging. Merge without squash or rebase so production retains the tested history.
4. Once enabled, deploy the exact `main` merge commit. Use the existing Compose path and pin both app and portal artifacts to that SHA. Serialize production deploys. Verify a pre-deploy backup, check both services and public health after rollout, and record the SHA and backup in the deploy log. Rehearse image rollback before activation. A database migration is not undone by rolling back images.
5. Sync `main` back into `dev` when `main` has commits that `dev` does not. Verify the resulting preview before the next promotion.

Until automation is verified and explicitly enabled, the existing manual production approval still applies. Running `scripts/release-web.mjs` publishes a customer deployment bundle; it is not the hosted auto-deploy trigger.
