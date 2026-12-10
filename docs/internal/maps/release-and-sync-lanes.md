# Release and sync lanes

Target: `nultron-enterprise`. Lanes: `enterprise`, `tester`.

Last verified: 2026-12-10. Live production `main` is `32b29966` (PR #389); `dev` branch protection now matches `main` (required `checks` and `Devin Review`, resolved conversations, `enforce_admins: true`, no force-push or deletion). `pnpm ci:local --formal` includes `formal:gateway-key`; promotion preview evidence waits up to `PREVIEW_WAIT_SECONDS=1200`; `PROMOTION_REVIEW_BUDGET_LINES=15000` measures the lines Devin Review counts while honoring `.gitattributes` `linguist-generated`; and topic PRs use fail-closed `--affected` CI while promotion PRs still run the full cold formal suite. Earlier process facts on this page were re-read against the live workflows and scripts on this date.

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

## Handling Devin Review diff-size limits (dev → main)

`PROMOTION_REVIEW_BUDGET_LINES=15000` in `scripts/lane-guard.mjs` is the safe working budget. It is not a hard platform boundary: Devin Review accepted a probe at roughly 24k reviewed lines (#362) and skipped one at roughly 35k (#361). Measure with `pnpm lane-guard --branch main origin/main...origin/dev` before merging large work into `dev`, and use `origin/main...HEAD` on topic branches.

1. **Prevent.** Promote the existing `dev` backlog before starting a large wave, then split multi-phase work into independently previewable waves well under the budget. This is the default path.
2. **Probe the grey zone.** For a borderline 15k–25k diff, open a throwaway PR against `main` with the candidate tree, let Devin Review answer, and close it unchanged (the #362 pattern).
3. **Recover without force-push.** If `dev` is already too large, use the staged Park–Promote–Restore path proven by PR #388 → #389 → #390: tag the full tip (`archive/dev-pre-split-YYYY-MM-DD`), merge a normal forward-commit topic PR that parks the tree at `origin/main` plus Slice 1, preview and promote that slice, then restore later slices from the tag in further reviewed PRs until `dev` and `main` converge.
4. **Keep slices live-safe.** Every slice promoted to `main` must be self-contained and green in `pnpm ci:local --formal`. SQLite and Postgres migrations are forward-only, monotonic, and backward-compatible; never revert one to make a slice smaller. Parked features are temporarily absent from preview because `dev` drives preview.
5. **Do not game the count.** `.gitattributes` `linguist-generated` is only for tests, prose, and genuinely generated non-runtime assets. Runtime `.ts`, `.tsx`, `.mjs`, Portal migrations, environment config, and skill scripts stay reviewable.

## Promotion and deploy

1. Open topic PRs against `dev`. Run the lane guard and `pnpm ci:local`. Keep `Lanes: enterprise, tester` on changes that touch both lanes through protected files.
2. Deploy the exact merged `dev` commit to preview. Record the commit SHA and smoke-test result. Do not publish preview links.
3. Open a promotion PR from `dev` to `main`. Check `origin/main...origin/dev` with `pnpm lane-guard --branch main origin/main...origin/dev` so the promotion rules apply even when you run them on `dev`. Run `pnpm ci:local --formal` and require Rizky's approval. If `dev` moves, verify the new candidate before merging. Merge without squash or rebase so production retains the tested history.
4. Once enabled, deploy the exact `main` merge commit. Use the existing Compose path and pin both app and portal artifacts to that SHA. Serialize production deploys. Verify a pre-deploy backup, check both services and public health after rollout, and record the SHA and backup in the deploy log. Rehearse image rollback before activation. A database migration is not undone by rolling back images.
5. Sync `main` back into `dev` when `main` has commits that `dev` does not. Verify the resulting preview before the next promotion.

Until automation is verified and explicitly enabled, the existing manual production approval still applies. Running `scripts/release-web.mjs` publishes a customer deployment bundle; it is not the hosted auto-deploy trigger.
