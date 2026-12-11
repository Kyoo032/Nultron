---
name: verify-gateway-key-isolation
description: Formally checks assigned-endpoint gateway key isolation (SR-216 / SR-290 / SR-297): a key never crosses gateways or coworkers, self-serve keys on assigned endpoints never touch org-shared settings, and probes never hit the wrong gateway. Use when a change touches any covered file (listed below), changes how gateway keys are resolved, stored, or probed, adds a new call into withAssignedGatewayEndpoint, or before promoting such a change.
---

# Verify gateway key isolation

Agent guardrail, same class as `AGENTS.md`. Not part of the Nultron app. Made with pstack `/create-formal-verification-skill`; keep it true with `/pstack:maintain-formal-verification-skill`.

**The promise.** On a hosted desk assigned to a second gateway group (Pusat), a bearer key never crosses gateways or people: the org's stored `settings.openaiApiKey` and `OPENAI_API_KEY` never resolve onto the assigned endpoint; the assigned endpoint's key never leaks to the pinned main gateway, to another endpoint, or to another user on the same endpoint; a user's self-service key lives in per-user storage and never lands in org-shared settings; and a key probe is always aimed at the gateway the key will actually be used against.

**The harm if it breaks.** A Toko key is billed through the Pusat gateway (or the reverse), one coworker's self-paid key answers another coworker's prompts, or a user who rotates a key is locked out or silently probes the wrong gateway — in every case with no error shown, because the request succeeds against the wrong account.

Where the promise lives: [SR-216](../../../docs/internal/security-register.md#sr-216), [SR-290](../../../docs/internal/security-register.md#sr-290), [SR-297](../../../docs/internal/security-register.md#sr-297).

## Use it when

- You edit any file in the coverage table below.
- You add a new `withAssignedGatewayEndpoint(...)` call, or change how a call site binds its key. The AST scan (I13) fails until every production call passes the paired key.
- You change how settings keys are stored, resolved, rotated, rolled back, or cleared.
- You change `resolveKeyProbeEndpoint` or anything that decides which gateway a key probe hits.
- You promote or merge a change that did any of the above (lanes `enterprise` and `tester`).

## Run it

One command from the repo root. It needs `pnpm install` done, nothing else.

```
pnpm verify:gateway-key
```

That is `node .cursor/skills/verify-gateway-key-isolation/scripts/check.mjs`. It runs two vitest groups:

| Group | Files | Proves |
|---|---|---|
| `core` | `packages/core/src/gateway/key-isolation.property.test.ts`, plus `secrets.test.ts` and `gateway.test.ts` | `resolveProviderKeys` / `hasLiveProvider` never resolve an org or env key onto an assigned endpoint, and never borrow an assigned key for another provider dialect |
| `host` | `packages/host/src/gateway-key-isolation.property.test.ts` (I1–I17), plus `endpoint-key-isolation.test.ts`, `per-user-gateway-endpoint.test.ts`, `handlers/settings.test.ts`, `handlers/settings-key-roles.test.ts` | End-to-end key isolation across router, settings handlers, voice, email, and rollback |

Green looks like `pass  core: N tests` and `pass  host: N tests`. Red lists the failing test names. A run that finds no tests is red too.

Flags: `--only core` or `--only host` runs one group. `--property-only` runs only the two property files. `--teeth` is described below. The exit code is 0 when every check passes (and, with `--teeth`, every break is caught), and 1 otherwise.

## What a pass covers

Within these bounds, and no further:

- **I1+I2**: a fresh assigned-endpoint user with no portal key probes only the assigned endpoint, never the pinned main gateway, and the first-key waiver opens the gate.
- **I3+I4**: the org's Toko key never leaks to the assigned endpoint, and two coworkers on the same org and same assigned endpoint stay strictly isolated.
- **I5**: reassigning a user between endpoints (or clearing the assignment) never sends one endpoint's saved key to another endpoint or to the main gateway.
- **I6–I10**: a migrated portal-key user sees `hasOpenai=true`, rotates with step-up, rolls back on the assigned endpoint, clears without portal revival, and accepts a new operator-issued portal key (supersession).
- **I11**: the first-key probe race on a hosted assigned endpoint fails closed with `403 reauth_required`.
- **I12**: a saved assigned-endpoint key works across multiple desks, survives wrap-key rotation, and never leaks in responses.
- **I13**: an AST scan proves every production `withAssignedGatewayEndpoint` call binds its paired key, and `resolveKeyProbeEndpoint` never reroutes to the pinned base URL.
- **I14**: fast-check randomized multi-user/multi-endpoint state sequences never cross-leak keys between endpoints or users.
- **I15–I17**: after Portal key rotation, saving or clearing never resurrects stale pre-supersession keys into the rollback slot; mid-probe endpoint reassignment during first-key save fails closed with `403 reauth_required`; mid-probe Portal rotation during rollback fails closed with `404 no_previous_key`.
- **Core properties**: org `settings.openaiApiKey` and env `OPENAI_API_KEY` never resolve onto an assigned endpoint in server mode; an assigned key is never borrowed for Anthropic/Google/Volcengine dialects.
- **The check can fail.** `--teeth` (see below) applies ten mutation breaks to the real product code (org-key leak in `resolveProviderKeys` and `hasLiveProvider`, dialect borrowing, probe rerouting to the pinned gateway, self-serve key written into org settings, the router ignoring the stored self-serve key, supersession and clearing disabled, the first-key race guard removed, and a scratch unkeyed `withAssignedGatewayEndpoint` call) and every one must turn a check red. Each file is restored byte-for-byte (CRLF/LF preserved) even on interrupt.

## What it does not cover

- **The renderer.** Nothing here drives the Settings UI; coverage is at the host HTTP boundary.
- **A real gateway.** All probes and completions run against local stub servers; no real key touches a real provider.
- **Portal issuance itself** (`apps/portal` `account set-endpoint`): covered here only as a sealed session row, not as the CLI that writes it.
- **Non-gateway providers' live behavior** beyond the dialect-borrowing rule.
- **Why a record is superseded** beyond fingerprint inequality: key rotation ordering inside the portal is the portal's own concern.

## Prove it can fail (`--teeth`)

```
node .cursor/skills/verify-gateway-key-isolation/scripts/check.mjs --teeth
```

Applies ten breaks to the real source one at a time (org key leaking in `resolveProviderKeys` and `hasLiveProvider`, dialect borrowing, the probe rerouting to the pinned gateway, a self-serve save polluting org settings, the router ignoring the stored key, supersession disabled, the clear tombstone deleted, the first-key race guard removed, and a scratch unkeyed `withAssignedGatewayEndpoint` call), requires the right group to go red, restores each file byte-for-byte in its own line endings (LF or CRLF), and runs the checks clean at the end. A break reported `NOT RUN` means the code changed shape: update `BREAKS` in the script. `MISSED` means the check has lost a tooth: fix the check.

Last full run (2026-12-10, base `6485faca`, on Linux): ten of ten caught, none missed, none not run (`core: 55 tests`, `host: 110 tests`), and `git status` was the same before and after.

## When it goes red

1. Read the failing test name. The invariant numbers above say which promise broke.
2. **If a step of the counterexample cannot happen in the real code**, the verification is wrong: fix the test or the specification and say why. **If every step can happen, it is a bug in the code**: report it with the steps and the harm, and register it in the security register. Do not weaken a property or enlarge a bound to turn it green, and do not edit product code unless asked.
3. A new unkeyed `withAssignedGatewayEndpoint` call is not a bug by itself. Bind the paired key (preferred), or justify the exception in the scan's allowlist with the reason.

## When the change is intended

The promise changed on purpose (Rizky rules it, the register row says so): change the property and quote the evidence in the commit — old wording, new wording, evidence.

## Coverage record

**Sync commit: `10e8c883`** (`dev`, 2026-12-11). Since `6485faca`, commits `fa79d1b3` (two Chat tiers), `ce0c017a` (a dev merge), and `10e8c883` (PR #404, failover on the gateway's raw answer) touched `packages/host/src/runs.ts`. None changed the assigned-endpoint key binding, probe targeting, race guards, or invariants I1–I17. `pnpm verify:gateway-key` passed (`core: 55`, `host: 110`) and `--teeth` caught 10/10 on `10e8c883`. To see whether covered files moved since: `pnpm formal:sync-check` (or `git log --oneline 10e8c883..HEAD -- <files above>`). After you confirm the tests still describe the code, write the new commit here.

Earlier sync (`6485faca`, `docs/repo-refresh-and-no-comments`, 2026-12-10). Since `99f527d7`, commit `6485faca` trimmed two narration comments in `packages/host/src/handlers/settings.ts` during the `/no-comments` pass with zero behavioral change to self-serve save/rollback/clear, probe targeting, race guards, or invariants I1–I17. `pnpm verify:gateway-key` passed (`core: 55`, `host: 110`) and `--teeth` caught 10/10 on `6485faca`.

Earlier sync (`99f527d7`, `dev`, 2026-12-10). Since `c793ceae`, commit `0ecc19cb` (SR-277, PR #391) removed the `requireActionProof(..., "gateway_key_delete", ...)` call from `handleResetApp`'s `scope === "key"` branch in `packages/host/src/handlers/settings.ts`, per the owner ruling of 2026-12-10: clearing the gateway key needs the `confirmKeyReplace` click and, hosted, an owner or admin, and no fresh proof; the first-key waiver, rollback proof, tenant erase, the post-probe race guard, and every isolation invariant I1–I17 are unchanged. `pnpm verify:gateway-key` passed with `core: 55` and `host: 110`, and `--teeth` caught ten of ten with none missed and none not run on `0ecc19cb`.

Earlier sync (`c793ceae`, `chore/restore-dev-batch-after-pusat-hotfix`, 2026-12-09). (`chore/restore-dev-batch-after-pusat-hotfix`, 2026-12-09). The restore commit re-applies the exact pre-hotfix dev tree (SR-297 Option 1a plus the restored dev PRs) on top of the isolated SR-297 main promotion; the tree is byte-identical to `136451dc`. `pnpm verify:gateway-key` passed with `core: 55` and `host: 109`, and `--teeth` caught ten of ten with none missed and none not run on `c793ceae`.

_Earlier sync (history): `0c3decb9` (`fix/pusat-self-serve-key`, 2026-12-09). Hardened supersession rollback (`saveUserEndpointKey` / `clearUserEndpointKey`), mid-probe endpoint reassignment (`403 reauth_required`), and mid-probe Portal rotation during rollback (`404 no_previous_key`), added I15–I17, and updated Break 9's anchor in `check.mjs`: `pnpm verify:gateway-key` passed with `core: 55` and `host: 109`, and `--teeth` caught ten of ten with none missed and none not run on `0c3decb9`._

| Product file | What the check covers |
|---|---|
| `packages/core/src/gateway/pinned.ts` | pinned endpoint identity used by isolation rules |
| `packages/core/src/gateway.ts` | endpoint normalization and assignment env parsing |
| `packages/core/src/secrets.ts` | `resolveProviderKeys` / `hasLiveProvider` isolation guards, dialect borrowing |
| `packages/host/src/gateway-endpoint-scope.ts` | ALS scope carrying endpoint + key + portal fingerprint |
| `packages/host/src/settings-store.ts` | per-user `endpointKeys` records, supersession, clearing, rollback |
| `packages/host/src/router.ts` | per-request key binding in `gate()` / `dispatch()` |
| `packages/host/src/tenant.ts` | tenant context carrying endpoint assignment |
| `packages/host/src/gateway-gate.ts` | gate evaluation under the assigned endpoint's key |
| `packages/host/src/handlers/settings.ts` | self-serve save/rollback/clear flow, probe targeting, race guard |
| `packages/host/src/model-cache.ts` | model cache refresh under the correct key scope |
| `packages/host/src/voice/upgrade.ts` | voice upgrade key binding |
| `packages/host/src/voice/ask.ts` | voice ask key scope |
| `packages/host/src/channels/email/run.ts` | email channel key binding |
| `packages/host/src/runs.ts` | chat run key scope inheritance |
