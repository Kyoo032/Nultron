# Local CI

Run the same `pnpm ci:local` checks locally that PR validation runs on GitHub-hosted `ubuntu-24.04`. This does not start or deploy the hosted app.

Product: nultron-enterprise · Instance: local Windows or Linux checkout, or GitHub-hosted Ubuntu runner

## Sub-features

- Lint checks the checkout and ignores generated files under the root `evidence/` directory.
- The sandbox integration step fails if the engines are missing or Vitest runs no tests.
- The deployed audit fails if the registry cannot return an advisory report.
- The host suite reports each file format and scanned-PDF refusal as a separate extraction privacy test.
- The formal profile requires both TLA+ runs, the paid-media proof, and usable formal sync records.

## How to get to it (user POV)

On GitHub, open the PR's required `checks` job and confirm it uses the GitHub-hosted `ubuntu-24.04` runner. For a local run, check the checkout's revision and local changes, and run `pnpm where` before any repository edits.

## Driving it with the Nultron harness

1. Confirm `node --version` reports Node 22 or newer and `pnpm --version` reports `9.15.9`.
2. Run `pnpm install --frozen-lockfile`.
3. Run `pnpm sandbox:build`, then `pnpm sandbox:verify`. Expect a verified manifest.
4. Run `pnpm ci:local`. Read `summary.md` and the failed step logs under `.ci-local/<timestamp>/`.
5. Before promoting `dev` to `main`, run `pnpm ci:local --formal` without `--only` or `--skip`. It needs Java 11 or later.

## Gotchas

- Run as a normal user. The portal suite starts embedded PostgreSQL, which cannot run as root.
- Use `pnpm ci:local --only sandbox:integration` to recheck the sandbox without rerunning unrelated steps.
- If `audit:deployed` cannot reach the package registry, rerun it on a runner with registry access.
- The default run does not select the three proofs. When selected, the two TLA+ steps fail if Java 11 or later is unavailable. The paid-media proof uses Vitest, not Java.
- The formal TLA+ runner refuses an unpinned TLC jar. Point `TLA2TOOLS_JAR` at the pinned `tla2tools-1.7.4.jar`.
- Only a run without `--only` or `--skip` verifies all default steps.

## Hosted deploy gates

On Linux, run `node --test scripts/hosted-deploy-gate.test.mjs scripts/hosted-deploy-receiver.test.mjs`. These tests exercise preview evidence, branch and commit checks, the production backup gate, and the receipt. They use temporary local Git and fixture hooks. They do not deploy. For hosted smoke tests and activation, use the [release and sync runbook](../../../../docs/internal/maps/release-and-sync-lanes.md#connect-the-hosted-environments).
