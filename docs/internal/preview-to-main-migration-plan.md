# Preview desks to the main Nultron app: zero-friction migration plan

**Status: Completed 2026-12-01 06:31 UTC (`main` at `47b09970`, PR #302).** All 16 accounts, credentials, data, and 3 Pusat Token keys were migrated live on `43.165.195.135` (`https://app.nultron-ai.xyz` + `https://portal.nultron-ai.xyz`, with Option 1 `/login` & `/app` redirects on `https://nultron-ai.xyz`) after Phase 2 real-box rehearsal passed 16/16 real password logins (`bcrypt` → `scrypt`, cost-10 `225–471 ms`, cost-14 `1.56–1.77 s`) and `191/191` old-image vs new-image HTTP A/B checks (`0` mismatches, `0` secret leaks). Hourly encrypted backups are active (`nultron-backup.timer`) and the 16 original preview volumes remain stopped and untouched as cold reference copies (cleanup awaits D7 approvals). Written 2026-11-30; every fact in section 2 was checked that evening, read-only, on the server and in the code.

Target: `nultron-enterprise` in [`release-targets.md`](release-targets.md), the hosted web app.
Rizky, 2026-11-30: this **is** the main Nultron app. There is no separate Personal app and no
separate Enterprise product on `app.nultron-ai.xyz`. `release-targets.md` and `AGENTS.md` get that
wording when the cutover is logged.

## 1. The plan on one page

**Goal.** Everybody who uses `app.nultron-ai.xyz` today (`nultron`, `tester01` to `tester10`,
`pusat01` to `pusat05`) signs in on the new Nultron login page with the username and password they
already have, and finds their desk exactly as they left it. Nobody is sent a new password. Nobody
pastes a key again. Nobody is asked to do anything. Once a desk has moved it stays moved: we never
go back, so nothing can be lost by going back.

**Five rules that make that true.**

1. **Same credentials.** The portal imports the password hashes the old gate already holds and
   checks the password people already know. No password is read, generated or sent.
2. **Everything moves, and a machine checks it.** The tool stops on any table, file or reference
   it has no rule for. "No exceptions" is a gate, not a promise.
3. **Before and after must be equal.** For every person, what the new app answers is compared
   with what the old desk answered. Equal is the only pass.
4. **One-way door.** Until the switch, stopping costs nothing: the old desks are untouched and
   are started again. After the switch nobody is ever routed back. Problems are fixed forward,
   behind a maintenance page, with hourly backups of the new app.
5. **Owner first.** Rizky's own desk moves first and is used for real. The other 15 move only
   after that, with a tool that has by then already done the job once in production.

**What you do:** approve this plan, say go at each gate, open one link and look at your own
desk. **What a tester does:** nothing. They open `app.nultron-ai.xyz` as always, see the Nultron
login page instead of the browser pop-up, type the same username and password, and are on their
desk.

| Step | What happens | Who notices |
|---|---|---|
| Build | The portal learns to accept the existing passwords. A tested migration tool. The edge switch | Nobody |
| Rehearse | The whole move runs on copies of the real desks, on the box, start to finish, with proofs | Nobody |
| Stage | One planned proxy restart loads the new routing, switched off | A short blip, as with any edge change |
| Move the owner | Rizky's desk moves. Rizky uses the new app for real | Rizky |
| Move everyone else | 15 desks move in one maintenance window | An "upgrading" page for some minutes, then the new login |
| Aftercare | Hourly backups, watching, cleanup with approval | Nobody |

Each step ends at a gate. The switch happens when the gates are green, not when the clock says
so. If they are not green tomorrow, the preview keeps running as it is and waiting costs nothing.

## 2. What is true today (checked 2026-11-30, about 22:50 WIB)

| Fact | Detail |
|---|---|
| Old app | 16 single desks, one container and one data volume each, image `nultron-web:54847b6a5774`, all healthy. Desk mode: no server mode, no portal |
| Old gate | The browser's Basic Auth pop-up at the edge Caddy. The username picks the desk. **No private-link gate is deployed**: the knock files in `nultron-files/` are not what runs on the box |
| Passwords | 16 bcrypt hashes in the edge folder, all `$2a$`, 60 characters. `nultron` and `pusat01-05` at cost 10, `tester01-10` at cost 14. We issued them and the old gate has no way to change one; the hash files and the issue lists carry the same dates |
| Wrap key | One `AGENTFORGE_SECRETS_KEY`, shared by all 16 desks |
| Data | About 34 MB in total. Six desks hold work (table below). Ten are empty desks with one workspace |
| Reverted attempt | The new stack is stopped. Its three volumes still hold the reverted copy and its 16 generated accounts. `migrated-accounts.txt` (those generated passwords) is still on the box, root only |
| DNS | `portal.nultron-ai.xyz` resolves to the box |
| Box | 2 vCPU. About 2 GB of RAM free with all desks up. 13 GB of disk free |
| fail2ban | Jail `nultron-app-auth` is live: 10 answers of 401 on `app.*` within 10 minutes ban the address from every site on the box for an hour |
| Backups | No scheduled backup of the desks exists. One manual archive from this morning |
| Code | PR #301 (the login page) is merged. `main` is at `7fd68097` |

| Desk | Holds | Saved gateway key |
|---|---|---|
| `nultron` | 4 workspaces, 7 threads, 22 messages, 6 runs, 12 tool calls, 6 agents, 6 knowledge sources (18 chunks), 8 graph nodes, 1 artifact, 1 image, 20 usage rows, 6 activity-log rows | Yes, working |
| `tester01` | 1 workspace, 6 agents | Yes. The gateway refuses it today (403) |
| `tester02` | 1 workspace, 5 threads, 7 messages, 4 runs, 14 agents, 8 knowledge sources (27 chunks), 7 graph nodes, 5 artifacts, 1 dataset, 1 desk file, 1 edit project, 1 image, 10 usage rows | Yes. Invalid today (401) |
| `pusat01` | 1 workspace, 1 agent | Yes, working (Pusat Token) |
| `pusat03` | 1 workspace, 2 threads, 6 messages, 3 runs, 2 agents, 3 knowledge sources (5 chunks), 1 image, 5 usage rows | Yes, working (Pusat Token) |
| `pusat05` | 1 workspace | Yes, working (Pusat Token) |
| `tester03-10`, `pusat02`, `pusat04` | 1 empty workspace each | None |

The key states are from this morning's runbook log (11:47 WIB), not re-checked tonight. The
migration carries each state over as it is, including the two keys the gateway refuses: the test
is before = after, not "everything green". The counts will have moved by the switch. The tool
reads them again at the freeze.

## 3. What went wrong on 2026-11-30, and what changes

| What happened | What changes |
|---|---|
| The portal could only hold its own hashes, so I created 16 new accounts with generated passwords and a forced change. That needed you to hand out 16 passwords | The existing hashes are imported. Same username, same password, no forced change (section 5) |
| Everybody was switched at once and checked afterwards. The only way out was to put the old edge config back | Owner first. Nobody is switched before their own final data is proven. Before the switch, stopping is free; after it, there is no going back (section 4) |
| The data move was a script written during the cutover. It failed and was patched against the live box several times: a wrong parser, guessed column names, shell quoting, the wrong key | A tested tool in the repo, with a dry run, rehearsed on copies of the real desks until it is clean twice in a row (sections 6 and 10) |
| The "backup" taken before the import was a 4 KB file. SQLite keeps recent work in the `-wal` file next to the database, so copying the database file alone copies almost nothing | Every snapshot goes through SQLite's own backup and is checked against the live row counts |
| I reported "100% migrated" from row counts and decrypt checks. Nobody had signed in as a tester and looked | Before = after is checked per person through the app itself (section 9) |
| Not noticed: fail2ban counts every 401 on `app.*`. The new app answers 401 to any call before sign-in, so normal use could have banned people, and you, from every site on the box | The jail is narrowed at the stage step and removed with the old gate (section 8) |
| Not noticed: on the hosted app a Pusat user sees the default gateway name and cannot paste their own key | Named and handled before the Pusat group moves (section 7, decision D2) |
| I described private `/k/` links as part of the old gate. They are in local files only | This plan is built on what runs on the box |

## 4. The one-way door: why there is no rollback, and what happens instead

Each person's desk is in one of four states:

`OLD` (live on the old desk) -> `FROZEN` (old desk stopped, snapshot taken, maintenance page) ->
`STAGED` (data and login are in the new app, nobody can reach it) -> `LIVE` (routed to the new app)

**Abort** is leaving before `LIVE`: the new side is thrown away and the old desk is started again.
Nothing was written anywhere while it was stopped, so nothing is lost. Abort is always available
before the switch and is rehearsed.

**Rollback** is going back after `LIVE`. That is the move that loses data, because people have
already worked in the new app. This plan has no rollback. It has four things instead:

1. The switch happens only after every proof in section 9 has passed on the real, final data.
2. A maintenance page that takes one command and no restart.
3. Hourly encrypted backups of the new app and the portal, from the moment the first desk is live.
4. The old desks kept, stopped and untouched, as the reference copy of everything made before the
   move. They are never served again and never deleted without your word.

| After the switch, if | We do | What can be lost |
|---|---|---|
| Somebody cannot sign in | A locked account opens by itself after 15 minutes. A forgotten password is looked up in the original issue list and sent again, for as long as the lists are kept (D7). A reset is the last resort and touches one person | Nothing |
| The new app is down or misbehaving | Maintenance page, fix forward, bring it back | Nothing |
| One desk shows something wrong | Fix forward. The stopped old desk is the reference for everything made before the move | Nothing made before the move |
| The new app's data is damaged | Restore the last hourly backup into the new app | At most the work since that backup |
| The box dies | The same exposure as today, until an offsite copy exists (decision D6) | - |

## 5. Credentials: same username, same password

### 5.1 How

The old gate holds one bcrypt hash per login. The portal holds scrypt hashes. A hash cannot be
converted, but it can be checked. So the portal learns to check a bcrypt hash, and replaces it with
its own scrypt hash at the first moment it can: the person's first correct sign-in, when the
password is in hand anyway. The portal already does this when its own scrypt cost is raised
(`needsRehash`, `apps/portal/src/flows/password-sign-in.ts:318-344`). bcrypt becomes one more case.

- **Import.** The hash goes from the edge's root-only files into the portal over stdin.
  `must_change` is false. No password is read, generated, printed or sent. The old gate has no
  address for anybody and the portal needs one per person, so each import carries a placeholder
  under a reserved domain that cannot receive mail (open item 5).
- **Sign-in.** The same page, the same lock (5 wrong attempts lock the account for 15 minutes, plus
  the 3 grace attempts), the same rate limits, the same single refusal sentence, the same audit rows.
- **Upgrade.** On the first correct password the row becomes a normal scrypt row, in the guarded
  write the portal uses today. Two devices signing in at the same moment are already handled by it.
- **Never signs in.** The row stays bcrypt. It is no weaker than what protects that login today.

### 5.2 Changes, all in `apps/portal`

| Piece | Change |
|---|---|
| `migrations/0019_legacy_password_hash.sql` | `hash_algo` may be `scrypt` or `bcrypt`. A bcrypt row keeps the 60-byte hash in `password_hash` and has no salt and no scrypt parameters (those four columns become nullable). One CHECK ties the row's shape to its algorithm and bounds the bcrypt cost to 10-14, so a hand-written row cannot make a sign-in burn minutes. Existing rows are not touched |
| `src/password/hash.ts` | `PasswordHash` becomes a tagged union. `verify` checks bcrypt with `bcryptjs` on the bytes exactly as typed, which is what Caddy compared. `needsRehash` is true for bcrypt. `hash` only ever makes scrypt. bcrypt checks run one at a time, inside the existing 8-permit ceiling |
| `src/store/postgres/credentials.ts`, `rows.ts` | Reads `hash_algo`. `recordSuccess` and `setPassword` write `hash_algo = 'scrypt'`. The "hash that was proved" guard is unchanged |
| `src/accounts/`, `scripts/account.ts` | New operator command `account import-legacy --hash-stdin`: the org, the person and the credential in one transaction, with the ids the migration names. It refuses a malformed hash, a cost outside 10-14 and any conflict with an existing person. Run twice, it changes nothing. `account list` shows `legacy` until the person has signed in. Each company gets one seat and a `grandfathered_preview` mark for the later payment gate |
| `src/store/postgres/identity.ts`, `src/seed/` | `orgs.create`, `users.create` and `seed` accept an explicit id, for the importer and the first seed only |
| `package.json` | `bcryptjs` pinned to `3.0.3`: pure JavaScript, no install script, published 2026-04. The portal's "no native module" rule holds |
| `locales/{en,id}/portal.json` | Optional: one line on the sign-in page, "Use the username and password you already have for Nultron" |
| Docs | Two security-register entries (ids taken after `git fetch`; `SR-249` is the last on `main`), `maps/portal-service.md`, `maps/portal-session-auth.md`, `apps/portal/AGENTS.md`, `portal/device-code-login.md` |

`src/routes/code-mode-unchanged.test.ts` stays green: a portal in code mode does not change.

### 5.3 Proofs

1. **Unit.** Hashes made by Caddy 2.11 at cost 10 and at cost 14 verify, wrong passwords do not.
   `$2a$`, `$2b$`, `$2y$`. A malformed or out-of-range hash is refused at import and at verify.
2. **Real PostgreSQL.** Import. First sign-in succeeds with no change-password page. The row is
   scrypt afterwards. The second sign-in uses scrypt. A wrong password counts and locks exactly as
   for a scrypt row. A double sign-in. An operator reset landing during a sign-in. Another tenant
   cannot see the row. The CHECK refuses bad shapes.
3. **No leak.** No password and no hash in any log line, audit row, URL or process argument.
4. **On the box, per wave.** Every imported hash equals its source, byte for byte.
5. **With your OK (D3).** On a throwaway copy of the staged portal, each person's issued password
   from the root-only issue lists is tried once, in memory, never printed. 16 of 16 must sign in.
   This is the one proof that every real password works before anybody is switched.
6. **Your own sign-in** in wave 1.

### 5.4 Residuals, recorded in the security register

- **Timing.** A wrong password against an account that has not signed in yet takes longer than
  the portal's usual refusal, because bcrypt at cost 14 is slower than one scrypt. It tells an
  outsider only that a login such as `tester07` exists and has not signed in since the move. The
  lock and the rate limits still bound guessing. It ends per person at their first sign-in.
- **A slow first sign-in.** Cost 14 in JavaScript on this 2 vCPU box is a few seconds, once per
  tester. Measured in the rehearsal. Above 6 seconds, or if it stalls other requests, the check
  moves to a worker thread before the switch.
- **No second factor** on the password sign-in (SR-165, unchanged). SSO stays off, as decided.

## 6. Data: everything moves

### 6.1 What stays and what changes

The fewer things change, the fewer things can break. Only what the hosted app requires changes.

| Thing | Old desk | New app | Why |
|---|---|---|---|
| Wrap key | The preview key | **The same key** | Nothing is re-encrypted. Sealed messages, prompts, artifacts and files are copied byte for byte. Rotation can follow later with the tested drill |
| Organisation id | A random id per desk | **The same id** (the portal org is created with it) | Every row and every file path that names the org stays valid |
| Workspace, agent, thread, message, run, file ids | Random ids | **The same ids** | Nothing to rewrite, nothing to break |
| Tenant | `local-tenant` | The portal's tenant id | Required: one tenant, 16 companies inside it |
| User | `local-owner`, the same on every desk | One portal user id per person, derived from the login | Required |
| Org slug, user address | `personal`, `local@agentforge.local` | `personal-<org id>`, `<user id>@portal.invalid` | Both must be unique. These are the values a normal first sign-in writes (`packages/db/src/portal-owner.ts`) |
| File paths | `<root>/...` | `<root>/tenants/<tenant id>/...` | The rule in `packages/host/src/tenant-paths.ts`, used through its own helpers |

The identity rows are written exactly as the hosted app's first sign-in would write them, so that
sign-in finds nothing to create. That is itself a gate (G10): `ensurePortalOwner` must change zero rows.

### 6.2 The tool

`packages/host/src/preview-migration/` is the engine, tested with real SQLite.
`scripts/migrate-preview-desks.ts` is the command, built like `scripts/rotate-wrap-key.ts`. Both
ship in the app image, so the tool runs on the box in a throwaway container of the new image.

| Command | Does | Writes |
|---|---|---|
| `inventory` | Lists every source desk: schema, row counts, files, hash formats, which desks hold a key | Nothing |
| `preflight` | The whole migration in memory, and every gate that needs no destination | Nothing |
| `import --wave <name>` | One SQLite transaction for all desks of the wave. Files are staged, then moved into place | The destination only |
| `verify` | The gates of section 9, sources against destination | A report |

Properties, each with a test:

- **Sources are never written.** The tool works on snapshots made through SQLite's backup and
  checked for integrity and row counts. Tonight `tester02`'s database file is 4 KB and all of its
  work is in the 4 MB `-wal` file beside it.
- **Fail closed.** A table with rows, a file, a column or a reference that has no rule stops the
  run before anything is written.
- **All or nothing per wave.** A failed gate rolls the transaction back and removes the staged
  files. The destination is as it was.
- **The same result twice.** Ids are derived, not random. A second run of the same wave is a
  no-op, and a rehearsal predicts the real run.
- **No secret in its output.** Reports hold counts, digests and key fingerprints only.

### 6.3 The rules, by kind (the full list is appendix B)

- **Content tables** (agents, threads, messages, runs, tool calls, knowledge, artifacts, media,
  datasets, edit projects, desk files, usage and the rest): copied row for row. Only identity
  columns and stored paths change. Sealed values are copied byte for byte.
- **Search indexes** (`knowledge_chunks`): rows go in through the FTS table. Its shadow tables are
  never copied. An FTS integrity check follows.
- **Activity log** (`audit_events`): it is a hash chain, so rows cannot be copied. Each event is
  re-appended through the app's own `appendAuditEvent`, in its original order and with its original
  time, under the new ids. The chain is then verified with the app's verifier, and the old chain's
  head is recorded in the report.
- **Settings and keys.** On a desk they are files. On the hosted app they are rows: one sealed
  settings row for the tenant with one slice per desk, and one gateway verdict per company
  (`maps/tenant-secrets-backend.md`). Each desk's `settings.enc` is opened with the wrap key and
  its slices are merged in. Its `gateway-gate.json` goes into its company's slot.
- **Pusat keys.** The hosted app uses only a key the portal issued for an assigned endpoint
  (SR-216). So each saved Pusat key is taken out of its desk's settings and piped into
  `account set-endpoint --key-stdin`. It never touches a disk, a log or an argument. It is removed
  from the desk slice once the portal copy is proven, so a Pusat key can never be sent to the
  default gateway later.
- **Files.** Copied under the tenant root. Sealed desk-file objects are copied byte for byte.
  `media/studio-meta.json` is merged. `edit/metrics.jsonl` is appended.
- **Not copied, on purpose.** The model list caches (rebuilt on first use), `workspace-id.txt`
  (the last-open desk is a per-browser choice on the hosted app), and the tables that only the
  hosted app fills. Those must be empty in a desk, or the run stops.

## 7. What behaves differently after the move

Nothing below loses data. Each is a difference between a single desk and the hosted app.

| Area | Today | After | Handling |
|---|---|---|---|
| Sign-in | The browser's pop-up | The Nultron login page, same username and password | - |
| A remembered pop-up password | The browser fills the pop-up | The page is a normal form. The browser offers to save it there, but the first time the person types it | The optional hint line (5.2). A forgotten password is looked up in the issue list and sent again. No reset |
| **Pusat: gateway name** | "Pusat Token" | The app has one gateway name per process, so a Pusat user would read the default name | A small change so the name follows the person's assigned endpoint (appendix A, item 4). It must be in before the Pusat group moves (D2) |
| **Pusat: the key** | The person pastes it in Settings | You issue it with one command. The three saved keys move over automatically. A key pasted in Settings is not used for an assigned endpoint | Accept (D2). `pusat02` and `pusat04` have no key today and still have none after |
| Start over | Every desk has it | "Erase account" is refused on a server that holds several companies. You do it on request | Accept. It only ever deletes |
| Voice | On for the owner's desk | One setting for the app, with an optional list of people | Mirror today (D4) |
| Last-open workspace | Remembered by the desk | Lands on Home the first time, then per browser | Accept |
| Wrong passwords | 10 wrong in 10 minutes bans the address from the whole box for an hour | 5 wrong lock that account for 15 minutes | Better |
| Code runs, billing webhook | Off, 404 | Off, 404 | The same |

## 8. The switch at the edge

The proxy reads its configuration only when it starts, and the 16 desks share its network. So
every edge change today means a restart and a blip for every site on the box. The plan needs
exactly **one** such restart to do the whole move, at the stage step, and none at either switch.
Removing the old gate afterwards is a second one, at cleanup.

- **Flag files.** The app site gains two checks on files in a read-only mounted folder
  (`/opt/tencent/edge/app/cutover/`). `maintenance` present: every request to the app gets a small
  "Nultron sedang diperbarui / Nultron is being upgraded. Your data is safe." page with 503 and
  `Retry-After`. `all-users` present: every request goes to the new app. Creating or removing a
  file takes effect on the next request, with no restart.
- **The owner's link.** `https://app.nultron-ai.xyz/_cutover/<token>` sets a cookie and goes to
  `/`. A request with that cookie goes to the new app. The token only picks the backend. It is
  not a login: the new app still asks for the password. The token lives in a root-only file and is
  cut out of the access log.
- **Everything else is today's Basic Auth block, byte for byte.** Until `all-users` exists, a
  tester sees no change at all.
- **`portal.nultron-ai.xyz`** is served from the stage step. It only knows the accounts that have
  moved.
- **fail2ban.** At the stage step the filter is narrowed to count only Basic Auth refusals (the
  401 answers that carry `WWW-Authenticate: Basic`), so the new app's ordinary 401 answers never
  count. The jail goes away with the old gate at cleanup.
- **Order of the rules:** `maintenance`, then `all-users` or the owner's cookie, then the link,
  then the old gate. All four states are driven against stub desks before the box sees the file,
  and `check-proxy-config.sh` validates the whole configuration before the restart, as today.

## 9. The gates

A gate that fails stops the run. Nothing is waived on the day.

| Gate | Proves |
|---|---|
| G1 Source | Each snapshot passes SQLite's integrity check and has the live desk's row counts at the freeze |
| G2 Schema | Every source table and column exists in the destination |
| G3 Complete | Every table with rows and every file has a rule |
| G4 Ids | No old id (`local-tenant`, `local-owner`) is left anywhere: cells, JSON, opened sealed values, paths |
| G5 Paths | Every stored path points at a file that exists under the tenant root. No source path is left |
| G6 Rows | Per desk and per table, destination rows equal source rows after the declared mapping |
| G7 Files | Every file's SHA-256 matches its source |
| G8 Crypto | Every sealed value opens with the key. Every desk's settings slice is present. Key fingerprints equal the source's |
| G9 SQLite | `foreign_key_check` returns nothing. `integrity_check` is ok. FTS integrity and counts |
| G10 First sign-in | `ensurePortalOwner` changes zero rows for every person |
| G11 Logins | Hashes equal byte for byte. `must_change` is false. With D3, 16 of 16 issued passwords sign in on the copy |
| G12 Before = after | On a throwaway copy of the staged app and portal, on a closed network: sign in as each person, read every list and item the app offers (workspaces, agents, threads, messages, runs, knowledge, artifacts, media, datasets, desk files, edit projects, usage, activity log, key state), and compare with the same reads from that person's old desk, served from its snapshot by the old image. No difference outside a reviewed list of hosted-only fields. The gateway verdict is the same as before for every person |
| G13 Isolation | On the same copy: one person asks for every other person's ids on every by-id route. All refused |
| G14 Audit | The activity-log chain verifies |
| G15 Secrets | No key, password, hash or token in any output of the run |

## 10. Runbook

Deploys are cut from `main` only, with your go at that moment. Images are built from
`git archive` of the merged commit and loaded on the box, as before.

**Phase 1 - Build (no contact with production).** Branch `feat/preview-to-main-migration` from
`origin/main`. Appendix A items 1 to 5. Then: the portal suite on real PostgreSQL, the host suite,
`pnpm ci:local`, an end-to-end run on synthetic desks (old-format desks with bcrypt logins go
through the tool into a real portal and app, a browser signs in with the old password and reads
the desk), and the OWASP harness in `evidence/owasp-login-2026-11-30/` re-run with the new checks.
PR to `main`, your go, merge.
*Gate B: everything green.*

**Phase 2 - Rehearsal on the box (no user impact; the desks keep running).** Needs 5 GB of disk
and 1.5 GB of RAM free, checked first. Snapshots of all 16 desks through SQLite. An isolated
compose project: its own volumes, a closed network, its own certificate authority, no port, no
edge route. Then `preflight`, `import`, G1 to G15, an abort drill (throw the new side away, start
desks from the snapshots, prove them unchanged), a restore drill (restore a backup into an empty
stack, prove it equal), and the bcrypt timing. Every finding is fixed in the repo, not on the box.
The rehearsal copies are deleted at the end.
*Gate R: two clean runs in a row, on fresh snapshots. The report states the measured window.*

**Phase 3 - Stage (your go; one proxy restart at an hour you pick, D5).** Back up the edge files
(`.rollback`, as the runbook does). Ship the new site files, the flag folder mount and the token.
`check-proxy-config.sh`. Recreate the proxy and the desks by the runbook's route. Reconnect
`hyp-edge`. Narrow the fail2ban filter. Start the new stack on fresh, newly named volumes (the
reverted attempt's volumes are not touched). Seed the tenant and the OAuth client.
Check: every co-hosted site answers 200, 16 desks healthy, the app still answers 401 to a
stranger, the portal shows its login page, both flags absent.
Abort: put `.rollback` back and recreate. Nothing else has changed.
*Gate S: the box behaves exactly as before for everybody.*

**Phase 4 - Wave 1, the owner (your go).**

1. Check the owner's desk has no run in flight. Stop that one container. Snapshot. G1.
2. `import --wave owner`. Import the `nultron` login. Hourly backups start.
3. G2 to G11 on the real destination. G12 to G15 on a copy.
4. Start the new app. You read the link on your own terminal over SSH, open it, sign in with
   your existing password and use your desk.
5. Accept: your desk is `LIVE` and your old desk stays stopped. Reject: the new app is stopped,
   your old desk is started, nothing is lost.

Soak for as long as you want. The 15 testers are untouched throughout.

**Phase 5 - Wave 2, everyone else (your go). This is the one-way door.**

1. Create `maintenance`. Everybody, you included, sees the upgrading page.
2. Check no run is in flight. Stop the 15 desks. Snapshot. G1.
3. Stop the new app. Back up its data and the portal, and prove the backup restores.
4. `import --wave rest`. Import 15 logins. Pipe the Pusat keys into the portal.
5. G2 to G11 on the real destination, plus: your own data is unchanged since step 3.
   G12 to G15 on a copy.
6. Start the new app. Health checks.
7. **The switch: create `all-users`, remove `maintenance`.** Two commands, no restart.
8. From outside: the app shows the login page, the API answers 401 to a stranger, the portal is
   healthy, every co-hosted site answers 200, fail2ban counts nothing from the new app.

Abort, at any failure before step 7: restore the backup of step 3, start the new app (you carry
on), start the 15 desks, remove `maintenance`. Nothing is lost. After step 7 section 4 applies.

**Phase 6 - Aftercare.** Hourly backups keep running (`webapp-deploy/systemd/nultron-backup.*`,
local and encrypted). The backup script counts a missing offsite copy as a failed backup by
default. That check is switched off (`BACKUP_REQUIRE_OFFSITE=0`) until the bucket of D6 exists,
and comes back with it. Watch sign-ins, locks and 5xx answers. `account list` shows
who is still on a `legacy` hash, which is simply who has not signed in yet. Then, each only with
your word (D7): delete the reverted attempt's volumes and `migrated-accounts.txt`, prune old
images, archive or delete the issue lists, remove the old gate and the old desks from the edge
(one more planned restart). Log the cutover in `nultron-files/deploy/tencent/README.md` and
`webapp-deploy/DEPLOY-LOG.md`, and update `release-targets.md`, `AGENTS.md`, the maps and
`unreleased.md`.

## 11. Where every secret lives afterwards

| Secret | Where | Notes |
|---|---|---|
| Wrap key | `/opt/nultron/.env`, root, 0600 | The same key as today, copied on the box from the old `app.secrets.env`. The old file stays until cleanup |
| Portal signing key, database passwords | `/opt/nultron/portal.env`, root, 0600 | `portal-db` receives only its own password (SR-249) |
| OAuth client secret | `/opt/nultron/.env`. The portal keeps only its SHA-256 | Minted by `seed` and written straight to the file |
| Password hashes | Portal PostgreSQL, `user_credentials`, behind row-level security. The server connects as `portal_app_login`: no superuser, no `BYPASSRLS` | bcrypt until the first sign-in, scrypt after |
| Toko Token keys | Sealed in the tenant's settings row, in the app's SQLite | They never leave the app |
| Pusat keys | Sealed in the portal (`users.gateway_key_sealed`) | Handed to the app per session, never mixed with the default gateway |
| Backup key | `/etc/nultron/backup.env`, root, 0600 | New. Generated on the box |
| Cutover token | `/opt/tencent/edge/app/cutover.env`, root, 0600 | Picks the backend. Not a login |
| Issue lists (the issued passwords, plain) | `/opt/tencent/edge/app/*.txt`, root, 0600 | They exist today. After the move they are the live passwords: archive or delete is D7 |

None of these is in git, in chat, in a log, in an evidence file or in a process argument.

## 12. Decisions I need from you

| # | Decision | What happens if you just say "go" |
|---|---|---|
| D1 | Owner first, then the other 15 | Yes |
| D2 | The Pusat group | They move with everyone in wave 2. Their three saved keys move into the portal automatically. I add the gateway name per endpoint so they keep reading "Pusat Token". From then on you issue or change a Pusat key with one command and the person can no longer paste one. If the name change is not ready, wave 2 waits and the preview keeps running |
| D3 | Prove all 16 issued passwords on a throwaway copy, from the root-only issue lists, in memory, never printed | Yes |
| D4 | Voice | Mirror today: on for you, and whatever testers effectively have now |
| D5 | The hour of the stage restart and of the wave-2 window | You name it. The quietest is late evening WIB |
| D6 | An offsite copy of the backups (needs a COS bucket and its credentials from you) | Later. Hourly backups stay on the box until then |
| D7 | Deletions | Never automatic. Asked one by one after you accept the move |

## 13. Open items the build must settle (not yet verified)

1. **Gateway name per endpoint.** Whether `GET /api/v1/ping` resolves the signed-in person's
   assigned endpoint, so the name can follow it there. If not, the name travels in the settings
   answer and the renderer's brand reads it after sign-in.
2. **Caddy.** The flag-file matcher and the cookie rule behave as section 8 says, in all four
   states, against stub desks.
3. **fail2ban.** The narrowed pattern against real log lines of both kinds.
4. **bcrypt cost 14** on this box: the measured time and what it does to other requests.
5. **The portal's address rule** accepts the placeholder address for people who have no address.
6. **`studio-meta.json` and `edit/metrics.jsonl`:** the exact merge, read from
   `packages/host/src/studio-media-meta.ts` and `packages/host/src/edit/metrics.ts`.
7. **Voice** as testers have it today, to mirror it with `AGENTFORGE_VOICE_OWNERS`.
8. **The storage counter** fills itself from a measurement on first read (`tenant-storage.ts`),
   so no row needs writing.
9. **The audit verifier** accepts a chain that holds re-appended events with past times.

## 14. Not in this plan

SSO (off, the code stays ready). Payments and subscriptions: `portal.nultron-ai.xyz` is the gate
in front of the app, migrated companies are marked as grandfathered in the portal, and the billing
webhook stays blocked until a provider is wired. Rotating the wrap key. Moving the product
database off SQLite, which is not planned.

## Appendix A: work items

| # | Where | What |
|---|---|---|
| 1 | `apps/portal` | Section 5.2, with the tests of 5.3 |
| 2 | `packages/host/src/preview-migration/`, `scripts/migrate-preview-desks.ts` | Section 6.2, the rules of appendix B and the gates of section 9, tested on desks built with the real schema |
| 3 | `nultron-files/deploy/tencent/edge/` | The staged `sites/app.caddy`, `sites/portal.caddy`, the flag mount, the stub routing test for the four states, the fail2ban filter. Server-side scripts that run the waves |
| 4 | `packages/core/src/gateway.ts`, the settings answer, `apps/web/lib/product-brand.tsx` | The gateway name follows an assigned endpoint, from an operator-set map in the app's environment. `Toko Token` stays the default and neither name is hard-coded in shared code |
| 5 | `webapp-deploy/`, `/opt/nultron/compose.yml` | Newly named volumes, the adopted wrap key, voice, the backup timer and its key |
| 6 | Docs | Security register, maps, `apps/portal/AGENTS.md`, verify recipes, in the same change as the code |

## Appendix B: the rule for every table and file

| Tables | Rule |
|---|---|
| `tenants`, `user`, `organizations`, `organization_members`, `workspaces`, `workspace_members` | Written as a first sign-in would write them (6.1). Workspaces keep their ids, names and slugs |
| `agents`, `agent_versions`, `agent_tool_bindings`, `agent_tool_allowlist`, `agent_api_keys`, `threads`, `messages`, `runs`, `tool_invocations`, `artifacts`, `media`, `datasets`, `edit_*`, `desk_files`, `desk_file_versions`, `file_proposals`, `knowledge_*` (not the FTS tables), `tenant_usage`, `customer_*`, `channel_endpoints`, `email_*`, `data_sources`, `data_source_sync_runs`, `destination_allowlist`, `api_jobs`, `tools` | Row for row. Identity columns and stored paths change. Sealed values byte for byte |
| `knowledge_chunks`, `market_news_fts` | Through the FTS table. Shadow tables never copied |
| `audit_events` | Re-appended through `appendAuditEvent` |
| `market_cache` | Insert or ignore: it is a shared cache of public prices |
| `auth_sessions`, `tenant_state`, `tenant_plan`, `tenant_seat`, `tenant_storage`, `tenant_reset_audit`, `billing_events`, `audit_checkpoints` | Hosted-only. Must be empty in a desk, or the run stops |
| `__drizzle_migrations`, `audit_purge_window`, SQLite's own tables | Never copied. The destination has its own |
| Any other table with rows | The run stops |

| Files in a desk's data folder | Rule |
|---|---|
| `agentforge.sqlite`, `-wal`, `-shm` | Snapshot through SQLite. Never a bare copy |
| `settings.enc` | Opened, merged into the tenant's sealed settings row, user preferences re-keyed |
| `gateway-gate.json` | Into the company's verdict slot |
| `media/<org>/...`, `media/desk-files/...`, `datasets/...`, and `legal/`, `meetings/`, knowledge uploads when present | Copied under the tenant root with the app's own path helpers. Stored paths follow |
| `media/studio-meta.json` | Merged into the tenant's file |
| `edit/metrics.jsonl` | Lines appended to the tenant's file |
| `models-cache.json`, `models-dev-cache.json`, `models-dev-cache.meta.json` | Not copied. Rebuilt on first use |
| `workspace-id.txt` | Not copied. No meaning on the hosted app |
| Anything else, including a queued "Start over" | The run stops and asks |
