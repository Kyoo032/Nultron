# Local CI

Run the same `pnpm ci:local` checks on Windows and the Dell Ubuntu runner. This does not start or deploy the hosted app.

Product: nultron-enterprise · Instance: Windows checkout or Ubuntu runner

## Sub-features

- Lint checks the checkout and ignores generated files under the root `evidence/` directory.
- The sandbox integration step fails if the engines are missing or Vitest runs no tests.
- The deployed audit fails if the registry cannot return an advisory report.
- The host suite reports each file format and scanned-PDF refusal as a separate extraction privacy test.
- The formal profile requires both TLA+ runs, the paid-media proof, and usable formal sync records.

## How to get to it (user POV)

On the Dell, connect through Tailscale SSH as `kyo`. Use the dedicated checkout at `~/ci/nultron` and check its revision and local changes before the run. Prefix the `pnpm` commands below with `corepack` on the Dell so they use the version pinned by the repo. Run `pnpm where` before any repository edits.

## Driving it with the Nultron harness

1. Confirm `node --version` reports Node 22 or newer and `pnpm --version` reports `9.15.9`.
2. Run `pnpm install --frozen-lockfile`.
3. Run `pnpm sandbox:build`, then `pnpm sandbox:verify`. Expect a verified manifest.
4. Run `pnpm ci:local` (full parallel suite) or `pnpm ci:local --affected origin/dev` (symbol-aware, route-aware targeted checks via `scripts/affected-tests.mjs` plus incremental `tsc` and changed-file Biome lint; fails closed to full suites on global/root/workflow/config edits or file deletions/renames). Read `summary.md` and any failed step logs under `.ci-local/<timestamp>/`.
5. Before promoting `dev` to `main`, run `pnpm ci:local --formal` without `--only`, `--skip`, or `--affected`. It always runs the full cold suite (no `--affected`, no incremental `tsc` cache) and requires Java 11 or later.

## Formal skill maintenance only

With dependencies and pinned TLC available, run `pnpm formal:sync-check`, `pnpm formal:settle`, `pnpm formal:settle --hazard`, `pnpm verify:paid-gate`, and `pnpm verify:gateway-key`. The standalone commands for `formal:settle:hazard`, `formal:paid-gate`, and `formal:gateway-key` are `pnpm formal:settle --hazard`, `pnpm verify:paid-gate`, and `pnpm verify:gateway-key`; those formal names are `ci:local` steps, not package scripts. These commands do not replace the full promotion gate.

## Gotchas

- Run as a normal user. The portal suite starts embedded PostgreSQL, which cannot run as root.
- Use `pnpm ci:local --only sandbox:integration` to recheck the sandbox without rerunning unrelated steps.
- If `audit:deployed` cannot reach the package registry, rerun it on a runner with registry access.
- The default run does not select the four proofs. When selected, the two TLA+ steps fail if Java 11 or later is unavailable. The paid-media and gateway-key proofs use Vitest, not Java.
- The formal TLA+ runner refuses an unpinned TLC jar. Point `TLA2TOOLS_JAR` at the pinned `tla2tools-1.7.4.jar`.
- Only a run without `--only` or `--skip` verifies all default steps.

## Hosted deploy gates

On Linux, run `node --test scripts/hosted-deploy-gate.test.mjs scripts/hosted-deploy-receiver.test.mjs`. These tests exercise preview evidence, branch and commit checks, the production backup gate, and the receipt. They use temporary local Git and fixture hooks. They do not deploy. For hosted smoke tests and activation, use the [release and sync runbook](../../../../docs/internal/maps/release-and-sync-lanes.md#connect-the-hosted-environments).
