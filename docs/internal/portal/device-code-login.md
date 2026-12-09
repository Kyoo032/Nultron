# Device-code login: DPSBuddy client ↔ Toko Token AI portal

> **Read the client-integration sections as the Electron path.** The **Personal** app (current cut `0.15.0`) uses this flow through
> `device.json` / `session.enc` in a local data dir. **Enterprise**, the hosted web app, needs a browser-session variant of it
> instead. That is open decision 2 in
> [`web-pivot-2026-09-18.md`](../web-pivot-2026-09-18.md). The portal-side flow below is unchanged.

Status: design, not implemented. Backend team implements the portal side; client team wires the app side.
Companion doc: `docs/internal/portal/schema.md` (tables, RLS, DB functions). Names here match that contract.

> **Nultron implementation note (SR-300, 2026-12-09).** Nultron's Electron client is retired, so this
> device-grant surface is not active in the hosted production portal. `apps/portal` keeps the flow only
> behind `PORTAL_DEVICE_AUTH=1` outside production for legacy integration coverage; production refuses that
> switch, both Caddy edges answer `/auth/device*` 404, and a legacy device-token or unauthenticated
> refresh body never contains `gateway_key`. Treat the device sections below as the historical backend
> contract, not as routes a Nultron production deployment exposes.

Portal origin in this doc: `https://api.tokotokenai.com` (gateway `/v1` lives on the same origin).

## Goals and non-goals

Goals

- Portal is the control plane. The app holds no licence state and makes no entitlement decision of its own.
- A user signs in on a machine once, gets a device-bound session, and the app silently refreshes it.
- Every `/v1` call carries org + user + device so the gateway can meter spend, enforce caps, and write an immutable `usage` row.
- Whitelabel is tenant config fetched at login (branding, model allowlist, feature flags). One binary for JAST / Metranet / direct.
- Revocation is fast: an admin revoking a device or a session stops that machine within one access-token lifetime (~1 h) and immediately on the next refresh.
- The app boots fully offline. No network call is on the startup critical path.

Non-goals (v1)

- **BYO-key mode is untouched.** Pasting a raw gateway key into Settings keeps working exactly as today: no org, no seat, no support. Login is a second, additive door. No migration, no forced upgrade. **Where BYO spend is billed is an open question, not a decision this doc makes** — see open question 9; `wallet_ledger.org_id` is NOT NULL and there is no per-user wallet, so nothing here may claim the spend lands on a user wallet.
- No SSO in v1. The hook is reserved: `tenant_config.feature_flags.sso_provider`; when set, `GET /activate` redirects to the tenant's OIDC provider instead of rendering the email+OTP form. Nothing else in the flow changes. `sso_provider` (text or null) is the only non-boolean entry in the flag vocabulary, and there is no separate boolean `sso`: the full list is in `schema.md`, "Plan gates are columns and flags".
- No offline licence file, no grace tokens signed for offline use beyond the cached-session grace described below.
- No mobile/Android client. Desktop Electron only.
- No password login, ever (see `GET /activate`).

## Actors and identifiers

| Actor | What it is | Lifetime |
|---|---|---|
| tenant | Whitelabel partner. Owns branding, model allowlist, feature flags. | permanent |
| org | Billing + seat boundary inside a tenant. Owns the wallet and `seat_cap`. | permanent |
| user | A person in one org. `users.status`. | permanent |
| device | One installation on one machine. `devices` row, unique on `(user_id, install_id)`. | until revoked or uninstalled |
| session | One login of one user on one device. `sessions` row. | until revoked, or refresh chain expires |

**Two device identifiers, and they are not interchangeable.** Conflating them is the easiest bug to write here, so this doc keeps them strictly apart:

| name | who mints it | type | where it lives | used for |
|---|---|---|---|---|
| `install_id` | the **client**, once per installation | opaque string (UUIDv4) | `devices.install_id`, `device_codes.install_id` | identifying the machine *before* it has a device row; unauthenticated rate-limit buckets |
| `device_id` | the **server**, on first approval | uuid | `devices.id` → `sessions.device_id`, `device_codes.device_id` | the `did` JWT claim, refresh device binding, `login_precheck`, admin revocation |

`devices` is unique on `(user_id, install_id)` (`uq_devices_user_install`), so one installation
signed into by two users gets two device rows and two `device_id`s. The client sends `install_id` on
the two unauthenticated endpoints (`/auth/device/code`, `/auth/device/token`) because it has no
`device_id` yet; from the token response onwards it holds and sends `device_id`.

**install_id — minting and persistence.** The client mints a UUIDv4 on first run. It is an opaque identifier, not a secret, but it must be *stable*: an install_id that changes on every reinstall churns the seat cap and floods `devices`.

- Primary store: `<localDataDir()>/device.json`, mode `0600`, content `{ "installId": "<uuid>", "createdAt": "<iso>" }`. `localDataDir()` is `packages/db/src/vault-key.ts`; this sits next to `.master-key` and `settings.enc`.
- Mirror: the same uuid inside `session.enc` (below), so a deleted `device.json` is recovered rather than re-minted.
- Read order: `device.json` → `session.enc` mirror → mint new, write both.
- Explicitly **not** the keychain: the keychain slot is owned by the desktop shell (`apps/desktop/main.cjs:168-184`) and adding a slot is a shell change we do not want for this.
- Never derived from hardware (MAC, disk serial, machine GUID). Fingerprinting is a privacy liability and breaks under VM cloning / NIC changes anyway.

**Device metadata sent at registration** (`POST /auth/device/code`). No `devices` row exists yet, so the metadata is parked on the `device_codes` row and copied onto `devices` at approval: `label` → `device_codes.client_name`, `app_version` → `device_codes.client_version`, `install_id` → `device_codes.install_id`. **`platform` has no column on `device_codes`** in `0002_core_tables.sql`, which is a gap: `/activate` below promises to show the requesting device's platform, and today it could not. Either add `device_codes.platform` or drop that from the page — do not let the client re-send it at approval time, because the browser half is a different party and must not be able to restate what the device claimed.

- `platform`: the raw Node.js `process.platform` value — `"win32" | "darwin" | "linux"` for the Electron client. Needed for support and for update targeting. **The client sends `process.platform` verbatim; the portal maps it to the stored vocabulary** before writing `devices.platform`, whose CHECK (`devices_platform_chk`) allows `windows | macos | linux | android | ios | web`. The mapping is the portal's, not the client's, so a future client (mobile, web) does not have to know the storage vocabulary:

  | `process.platform` (sent) | `devices.platform` (stored) |
  |---|---|
  | `win32` | `windows` |
  | `darwin` | `macos` |
  | `linux` | `linux` |

  Anything else — `freebsd`, `openbsd`, `aix`, `sunos`, or an unknown string — is rejected with `400 invalid_request`, because Electron ships on exactly these three and an unmapped value must not silently become a wrong one. `android`, `ios` and `web` are reserved for clients that do not exist yet; they are stored directly by whatever client introduces them, never produced by this mapping.
- `app_version`: e.g. `"0.14.25"` — needed to answer "is this machine on a build with the fix".
- `label`: user-editable display name, defaults to `"<platform> device"` (e.g. `"Windows device"`). **Hostname is NOT sent.** Hostnames in Indonesian corporate fleets routinely carry the employee's name or NIK; that is personal data we have no reason to hold. The user may rename the device in the portal, which is consent-shaped.
- Nothing else. No username, no locale-derived geo, no IP beyond what the TLS connection already reveals (the portal may log the IP on `audit_log` for security events; that is standard and disclosed).

**Tenant identification at first run.** Primary: **branded build config.** `apps/desktop/branding/<brand>/brand.json` already carries `id`, `gatewayName`, `gatewayBaseUrl` (see `apps/desktop/branding/metranet/brand.json`). Add `tenantSlug` there; the shell already surfaces brand fields to the host via `host-status.json` and to the renderer via `desktop-bridge.ts`. The client sends `tenant_hint: "<tenantSlug>"` on `POST /auth/device/code`. This is right because the whitelabel installer is per-partner anyway — the user should never have to know what a tenant is.

Fallback: **resolve from the approving user.** If `tenant_hint` is absent (generic build) or unknown, the portal leaves `device_codes.tenant_id` null and fills it at `/auth/device/approve` from the signed-in user's own tenant. Rejected alternative: tenant lookup by email domain — domains are shared (`@gmail.com`), spoofable at the form, and partners resell to orgs on arbitrary domains.

If `tenant_hint` is present *and* the approving user belongs to a different tenant, the approval fails with `tenant_inactive` (do not silently cross tenants; a Metranet build must not sign into a JAST org).

## Endpoints

All error bodies share one shape. `reason` is from the fixed reason-code list; `message_en`/`message_id` are display-ready and the client shows them verbatim when it has no better copy.

```json
{ "error": "invalid_grant", "reason": "seat_cap_reached",
  "message_en": "Your organisation has no seats left.",
  "message_id": "Organisasi Anda tidak memiliki kursi tersisa.",
  "retry_after": 5 }
```

`error` is the RFC 6749/8628 family (`invalid_request`, `invalid_grant`, `invalid_client`, `authorization_pending`, `slow_down`, `access_denied`, `expired_token`); `reason` is ours and is what the client branches on.

Rate limits are per-IP **and** per-`install_id` unless stated — the unauthenticated endpoints have no `device_id` to bucket on. All limits return `429` with `retry_after`.

---

### `POST /auth/device/code`

Unauthenticated. Starts a login.

```jsonc
// request
{ "install_id": "3f2a…", "tenant_hint": "metranet",
  "platform": "win32", "app_version": "0.14.25", "label": "Windows device" }
// 200
{ "device_code": "<43-char base64url>", "user_code": "K7M4-PQ9T",
  "verification_uri": "https://api.tokotokenai.com/activate",
  "verification_uri_complete": "https://api.tokotokenai.com/activate?code=K7M4-PQ9T",
  "expires_in": 600, "interval": 5 }
```

- `user_code`: 8 chars from `ABCDEFGHJKLMNPQRSTUVWXYZ23456789` (no `0 O 1 I`), displayed `XXXX-XXXX`. Compare case-insensitively, strip the dash.
- `device_code`: 32 random bytes base64url. Stored as `device_codes.device_code_hash` = sha256(raw). Raw never persisted.
- TTL 600 s. `status = 'pending'`.
- Writes: `device_codes` (one row, carrying `install_id`, `client_name`, `client_version`; `device_id` stays NULL until approval). Upserts `devices` **only after approval**, not here — an unapproved poll must not create a device row (else anyone can enumerate seats).
- Rate limit: 5 / 10 min per install_id, 30 / 10 min per IP.
- audit_log: `device_code.requested`.

Errors: `400 invalid_request` (bad install_id shape — `devices_install_id_chk` wants 8–128 chars — or a `platform` outside the mapping table above), `403 tenant_inactive` if `tenant_hint` names a suspended tenant.

---

### `GET /activate`

A browser page, not an API. Rendered with the tenant's branding when `?code=` resolves to a tenant, otherwise neutral.

Shows: the `user_code` field (prefilled from `?code=`), the requesting device's `platform` + `label` + approximate location from IP ("Jakarta, ID"), and a plain sentence: *"Only continue if you just started a sign-in on that device."* On submit of a valid pending code it asks the user to sign in, then renders **Approve / Deny** with the device details repeated.

**Sign-in method: email + one-time code (OTP), no password.** Justification: (1) we would otherwise own a password database for every whitelabel partner with no shared IdP — the worst possible asset to hold; (2) credential stuffing is the dominant attack on Indonesian SME SaaS and OTP removes it entirely; (3) partners who later want SSO drop in OIDC without a password migration; (4) the user is already at a browser, so there is no UX cost. OTP is 6 digits, 10 min TTL, 5 attempts, one-time, rate limited 3 sends / 15 min per email. A session cookie on the portal (30 days) means the second and third device activation need no OTP at all.

This is the `login_otps` table (`0002_core_tables.sql`): `otp_hash = sha256(code)` only — the raw six digits exist in the email and nowhere else — with `attempts` capped at 5 by a CHECK, `expires_at` at `created_at + 10 minutes`, and `consumed_at` set in the same transaction that signs the user in, which is what makes the code single-use rather than merely short-lived. The 3-sends-per-15-minutes limit is counted from the rows themselves over `ix_login_otps_tenant_email (tenant_id, email, created_at DESC)`, so there is no counter to reconcile; `prune_login_otps()` keeps 24 h precisely so the send window stays countable. `login_otps.tenant_id` is NOT NULL: the tenant is resolved *before* a code is minted — from `device_codes.tenant_id` when `?code=` carried a `tenant_hint` — and an address matching users in more than one tenant sends nothing while still rendering the same neutral "check your email" page. Note the gap: the "resolve the tenant from the approving user" fallback cannot be done with a plain `users` lookup, because `portal_app` reads `users` under RLS and has no `app.tenant_id` to set yet. A generic (unbranded) build therefore needs an explicit resolution path — a `portal_admin`-owned `SECURITY DEFINER` lookup that returns at most a tenant id, or a per-tenant loop — and that function does not exist in `0005_functions.sql` yet. Branded builds, which are every shipped installer today, always carry `tenant_hint` and never hit this.

**Since 2026-10-07 this is the default, not the only method.** A deployment can run the portal with `PORTAL_SIGNIN_MODE=password` (owner decision), and then the e-mail step, the invite step and the code step do not exist and a username and a password take their place: see "Password sign-in" below. The four reasons above are the reasons the e-mailed code is the default; the owner chose to hold a password database for a deployment that selects it, with a second factor being designed, and the residual risks are recorded as SR-165.

SSO hook: if `tenant_config.feature_flags.sso_provider` is set for the resolved tenant, `/activate` redirects to that OIDC provider and skips the OTP form. Everything downstream is identical.

**Stand-in addition: the invite-gated first sign-in (owner decision 2026-10-01; `apps/portal`, `migrations/0011_invites.sql`).** The backend team's design above signs in anyone who has a `users` row. The stand-in portal adds one gate and one screen flow, and the real portal should take the same shape. Nobody signs up: an operator invites an address (`users.status = 'invited'`, the status `0002` has always had) and the portal e-mails an **invite code** to it. A first sign-in is the address plus that code; redeeming it moves the member to `active` and gives them the invite's role; the e-mailed six-digit code then follows, because the invite does not prove the inbox. Every later sign-in is the address plus the e-mailed code. The e-mail step is a state machine that tells the person which situation they are in — an activated member ("we sent a code to <address>"), an invitee ("enter the invite code we e-mailed you", no code sent), a spent or expired invite ("ask your admin"), no access ("ask your company admin to invite you"), a lock — and that is a **deliberate change to the enumeration defence this section otherwise describes**: it is no longer one neutral page. It is limited instead (15 e-mail steps a quarter hour per IP, 6 per address, 10 typed invite codes a quarter hour per IP, one invite e-mail a minute and four an hour per address, plus the OTP limits above, and 5 wrong codes lock an invite). Tables: `invites` in `schema.md`.

audit_log: `activate.viewed`, `otp.sent`, `otp.verified`, `otp.failed`, `otp.locked`, and the stand-in's `otp.withheld` (reason `invite_required | invite_unusable | invite_locked | user_disabled | otp_locked | seat_cap_reached`), `invite.issued`, `invite.mailed`, `invite.resent`, `invite.send_failed`, `invite.redeemed`, `invite.refused` (reason `seat_cap_reached` among others: since 2026-10-01 a full org is refused at the e-mail and invite steps, before an invite is redeemed or a code sent), `member.role_changed`.

---

### `POST /auth/device/approve`

Called by the `/activate` page, authenticated by the portal session cookie + CSRF token. Not called by the app.

```jsonc
// request
{ "user_code": "K7M4PQ9T", "decision": "approve" }   // or "deny"
// 200
{ "status": "approved", "device_label": "Windows device" }
```

Server work, in one transaction:

1. Load `device_codes` by `user_code`, status `pending`, not expired. Else `410 device_code_expired`.
2. Resolve tenant: `device_codes.tenant_id` if set, else the user's tenant. Mismatch → `403 tenant_inactive`.
3. On `deny`: `status='denied'`, audit `device_code.denied`, return.
4. Upsert `devices` on **`(user_id, install_id)`** — the `uq_devices_user_install` unique index, using the `install_id` carried on the `device_codes` row and the id of the user who just signed in. The upsert returns `devices.id`, which is the **server-side `device_id`** from here on. If the row already exists and `revoked_at IS NOT NULL`, fail `403 device_revoked` (a revoked device cannot be re-approved without an admin clearing it). There is no `(tenant_id, device_id)` constraint and there never was: the tenant is implied by the user, and `device_id` is what this step *produces*, not what it looks the row up by.
5. Run the login gate: tenant active, `orgs.status` active, `users.status` active, and if this user is not already an active user, `count_active_users(org_id) < orgs.seat_cap`. Any failure → `403` with the matching reason code, `device_codes.status='denied'`, audit `login.denied` with the reason. The user sees the reason **in the browser**, where an admin can act — this is deliberate: seat-cap failures are an admin problem, not a desktop-app problem.
6. `status='approved'`; set `device_codes.user_id` (the approving user — there is no `approved_by_user_id` column), `device_codes.org_id`, `device_codes.tenant_id` if it was still NULL, and `device_codes.device_id` = the `devices.id` from step 4. `device_codes_approved_chk` requires all three of tenant/user/org to be non-NULL once the status is `approved`, so this is one UPDATE, not several.

Writes: `device_codes`, `devices`. Reads: `tenants`, `orgs`, `users`, `sessions` (via `count_active_users`).
audit_log: `device_code.approved` | `device_code.denied` | `login.denied`.
Rate limit: 10 / 10 min per portal user.

---

### `POST /auth/device/token`

Unauthenticated (the `device_code` *is* the credential). The app polls this.

```jsonc
// request
{ "device_code": "<raw>", "install_id": "3f2a…" }
// 200  — device_id here is the server-side devices.id, the `did` claim; the client stores it
{ "access_token": "<jwt>", "token_type": "Bearer", "expires_in": 3600,
  "refresh_token": "<43-char base64url>", "refresh_expires_in": 2592000,
  "session_id": "…", "device_id": "…", "org_id": "…", "user_id": "…", "tenant_id": "…",
  "role": "member" }   // owner | admin | member — the member's role in their org; see "Token design"
```

Pending responses are `400` with `reason: "authorization_pending"` (keep polling at `interval`) or `reason: "slow_down"` + `retry_after` (client adds 5 s to its interval, permanently for this attempt). Terminal: `410 device_code_expired`, `403 device_code_denied`, plus any login-gate reason if state changed between approve and poll.

Server work:

1. sha256 the `device_code`, look up `device_codes`. Unknown hash → `400 invalid_grant` after a constant-time delay. Status `pending` → `authorization_pending`. `denied` → `device_code_denied`. `expired`/past `expires_at` → `device_code_expired`. `redeemed` → `400 invalid_grant` **and** audit `device_code.replayed`.
2. `install_id` in the body must equal `device_codes.install_id`. Mismatch → `400 invalid_grant`, audit `device_code.device_mismatch`. (The client still has no `device_id` at this point; the row's `device_id` was filled in at approval and is what the next step uses.)
3. Re-run `login_precheck(user_id, device_id, NULL)` with `device_codes.device_id` — the server-side `devices.id`, which is what `login_precheck` looks up in `devices`. A non-`'ok'` result is returned as that reason (state can change in the 10 s between browser approval and the poll).
4. Create `sessions` row (`sessions.device_id` = that same `devices.id`, `last_seen_at = now()`), issue access JWT with `did` = `devices.id`, issue refresh token generation 1.
5. `device_codes.status='redeemed'`, `used_at = now()`, `session_id` set — single use, enforced by the same transaction. (`redeemed` is the terminal status in `device_codes_status_chk`; there is no `consumed`.)

Writes: `device_codes`, `sessions`, `refresh_tokens`. audit_log: `session.created`.
Rate limit: polling is bounded by `interval`; more than 2 polls inside one interval window → `slow_down` (`device_codes.poll_count` and `last_polled_at` are what drive both). More than 200 polls on one `device_code` → expire it and audit `device_code.poll_abuse`.

---

### `POST /auth/token` (`grant_type=refresh_token`)

```jsonc
// request  — device_id is the server-side devices.id from the token response, not install_id
{ "grant_type": "refresh_token", "refresh_token": "<raw>", "device_id": "9c1e…" }
// 200  — same body as the token endpoint, with a NEW refresh_token
```

**The portal generates the successor token before it calls the database.** `rotate_refresh_token` takes six arguments, and the second is not optional:

```sql
SELECT * FROM rotate_refresh_token(
  p_token_hash     => sha256($presented_raw),   -- the token the client just sent
  p_new_token_hash => sha256($new_raw),         -- the successor the caller generated a moment ago
  p_device_id      => $device_id,               -- devices.id; compared against sessions.device_id
  p_ttl            => interval '30 days',       -- the sliding window; defaulted, pass it explicitly
  p_ip             => $ip,
  p_user_agent     => $user_agent);
```

So the sequence in the handler is: read 32 random bytes → keep the base64url form to return to the client → hash both the presented and the new token → call the function → return the new raw token in the response body. **The database never sees a raw refresh token, in either direction.** It stores and compares `sha256` only, and it cannot mint a token itself, which is why `p_new_token_hash` is a required positional argument rather than something the function generates. Any call site written as `rotate_refresh_token(token_hash, device_id)` is wrong twice over: it is missing the successor, and it passes the device id into the successor's slot, where it will fail the `bytea` type check.

That function, in one transaction: finds the row by hash (`FOR UPDATE`, which is what serializes two racing refreshes); if `used_at IS NOT NULL` or the row is already revoked → **reuse detected**: revoke every `refresh_tokens` row in the chain, set `sessions.revoked_at`, return `refresh_reused`. Otherwise checks `expires_at` and `sessions.absolute_expires_at` (→ `refresh_expired`), checks the **session's** `device_id` against `p_device_id` (below), runs `login_precheck(user_id, device_id, session_id)`, then inserts the new row at `generation + 1` with `p_new_token_hash`, marks the old row `used_at = now()`, `replaced_by = <new id>`, and bumps `sessions.last_seen_at` and `devices.last_seen_at`. An unknown hash returns `refresh_expired`, deliberately indistinguishable from an aged-out one.

Sliding TTL 30 days on each new row; absolute cap 90 days from `sessions.created_at` — past that the user signs in again.

Errors: `401` + the precheck reason (`session_revoked`, `device_revoked`, `user_inactive`, `org_inactive`, `org_past_due`, `seat_cap_reached`, `tenant_inactive`) or `refresh_reused` / `refresh_expired`.
Writes: `refresh_tokens`, `sessions`. audit_log: `token.refreshed`, or `token.reuse_detected` + `session.revoked`.
Rate limit: 20 / h per session_id — a healthy client refreshes ~24×/day.

---

### `POST /auth/logout`

Bearer access token. Body `{ "all_devices": false }`. Sets `sessions.revoked_at` for this `sid` (or every session of the user when `all_devices`), marks outstanding refresh rows spent. Idempotent, always `204`. audit_log: `session.revoked` (`actor: "user"`).

### `GET /auth/session`

Bearer access token. Returns `{ user: {id,email,name,role}, org: {id,name,status,plan,seat_cap,seats_used}, tenant: {id,slug}, device: {id,label,last_seen_at}, session: {id,created_at} }`. This is the only endpoint that hits the DB for status on demand; the app calls it after login and on the Account screen, not per request. `200`, or `401` + reason. Rate limit 60 / h per session.

### `GET /tenant/config`

Bearer access token (or `?tenant=<slug>` unauthenticated for pre-login branding — returns branding only, never flags or allowlist).

```json
{ "tenant_id": "…", "slug": "metranet", "etag": "W/\"c9…\"",
  "branding": { "product_name": "AIHub Metranet", "logo_url": "…", "accent": "#0B5" },
  "model_allowlist": ["gpt-4o-mini", "…"],
  "feature_flags": { "allow_byo_key": true, "sso_provider": null,
                     "spend_caps": true, "model_allowlist": true, "usage_reports": true } }
```

Reads `tenant_config`. Flag names come from the single vocabulary in `schema.md` ("Plan gates are columns and flags") — every flag is a boolean except `sso_provider`, which is text or null. A key outside that list is a bug, not an extension point: the client branches on `allow_byo_key` and the portal on `sso_provider`, and both must be able to assume the same list the CHECK comments in `0002_core_tables.sql` name. Supports `If-None-Match` → `304`. Client caches the body and the etag on disk indefinitely and revalidates in the background. Rate limit 60 / h per device.

### `GET /.well-known/jwks.json`

Unauthenticated, cacheable (`Cache-Control: public, max-age=3600`). Ed25519 public keys, `{"keys":[{"kty":"OKP","crv":"Ed25519","kid":"…","x":"…","use":"sig","alg":"EdDSA"}]}`. Always publishes the current key plus the next key (pre-published 24 h before it signs) plus the previous key (kept 24 h after retirement). Consumed by the gateway, not by the app.

The document is a straight read of `jwks_keys` (`0002_core_tables.sql`) — one row per key, `x` is base64url of the 32-byte `public_key` column:

```sql
SELECT kid, public_key FROM jwks_keys
 WHERE publish_at <= now() AND (unpublish_at IS NULL OR unpublish_at > now());
```

`publish_at` is `activate_at - 24 h` and `unpublish_at` is `retired_at + 24 h`, so the two windows are data, not a deployment ritual someone has to remember.

## Sequence diagrams

### (a) First login

```mermaid
sequenceDiagram
    participant U as User
    participant App as DPSBuddy (host process)
    participant Br as Browser
    participant P as Portal
    App->>P: POST /auth/device/code {install_id, tenant_hint, platform, app_version}
    P-->>App: user_code K7M4-PQ9T, device_code, verification_uri, interval 5s
    App->>U: show K7M4-PQ9T + "Open portal" button
    App->>Br: open /activate?code=K7M4-PQ9T
    loop every 5s until 600s
        App->>P: POST /auth/device/token {device_code, install_id}
        P-->>App: 400 authorization_pending
    end
    U->>Br: enter email
    Br->>P: request OTP
    P-->>U: 6-digit code by email
    U->>Br: enter OTP, press Approve
    Br->>P: POST /auth/device/approve {user_code, approve}
    P->>P: upsert devices on (user_id, install_id) -> device_id; login gate (tenant/org/user/seat_cap)
    P-->>Br: approved
    App->>P: POST /auth/device/token
    P->>P: create session (device_id) + refresh gen 1; device_code -> redeemed
    P-->>App: access_token(1h) + refresh_token + device_id
    App->>App: refresh -> keychain-wrapped session.enc; access token in memory
    App->>P: GET /tenant/config (Bearer)
    P-->>App: branding, model_allowlist, feature_flags
```

### (b) Silent refresh at boot / before a `/v1` call

```mermaid
sequenceDiagram
    participant App as DPSBuddy
    participant P as Portal
    participant G as Gateway /v1
    App->>App: boot; render UI from disk state (no network)
    App->>App: hasSession? access token expired or <5 min left?
    App->>P: POST /auth/token {grant_type:refresh_token, refresh_token, device_id} (3s timeout)
    alt success
        P-->>App: new access_token + rotated refresh_token
        App->>App: replace stored refresh token atomically, bump timer
        App->>G: POST /v1/chat/completions (Bearer access_token)
        G-->>App: 200 + usage row written
    else network unreachable
        P--xApp: timeout
        App->>App: stay signed in (grace), retry with backoff 30s/2m/10m
    end
```

### (c) Refresh-token reuse detected

```mermaid
sequenceDiagram
    participant A as App instance A (legit)
    participant T as Thief (copied session.enc)
    participant P as Portal
    A->>P: refresh (gen 4)
    P-->>A: gen 5 issued; gen 4 marked used_at
    T->>P: refresh (gen 4, stale copy)
    P->>P: rotate_refresh_token sees used_at set
    P->>P: revoke whole chain; sessions.revoked_at = now()
    P-->>T: 401 refresh_reused
    A->>P: refresh (gen 5)
    P-->>A: 401 session_revoked
    A->>A: clear session, show "Signed out for security. Sign in again."
```

### (d) Admin revokes a device while the app is running

```mermaid
sequenceDiagram
    participant Ad as Org admin
    participant P as Portal
    participant G as Gateway
    participant App as DPSBuddy
    Ad->>P: revoke device D
    P->>P: devices.revoked_at = now(); revoke sessions on D; audit device.revoked
    App->>G: POST /v1/... (access token still valid, <=1h)
    G->>G: sid status cache miss (60s TTL) -> DB check
    G-->>App: 401 {reason:"device_revoked"}
    App->>P: POST /auth/token (refresh)
    P-->>App: 401 device_revoked
    App->>App: clear session; gate falls back to BYO key or onboarding
```

### (e) Seat cap reached

```mermaid
sequenceDiagram
    participant U as New user
    participant Br as Browser (/activate)
    participant P as Portal
    participant Ad as Org admin
    U->>Br: sign in, press Approve
    Br->>P: POST /auth/device/approve
    P->>P: count_active_users(org) = seat_cap
    P-->>Br: 403 seat_cap_reached + message_en/message_id
    Br->>U: "No seats left. Ask your admin to free a seat or add one."
    P->>Ad: notify (email) seat_cap_reached
    Note over U,P: device_codes.status = denied; the app polls once more and shows the same reason
```

## Token design

**Access token** — Ed25519 (EdDSA), 1 h. No refresh grace inside the token; the client refreshes at T−5 min.

```jsonc
// header
{ "alg": "EdDSA", "typ": "JWT", "kid": "2026-09-a" }
// claims
{ "iss": "https://api.tokotokenai.com", "sub": "usr_01J…", "tid": "tnt_metranet",
  "oid": "org_01J…", "did": "dev_9c1e…", "sid": "ses_01J…",
  "scope": "v1.chat v1.models v1.usage", "role": "member", "iat": 1789000000, "exp": 1789003600 }
```

**`role` (added 2026-10-01).** The member's role in their org: exactly one of `owner`, `admin`, `member` (the `users.role` vocabulary). It is set by the invite the member redeemed (`invites.role`, default `member`) and read from the member's `users` row at every sign-in and every refresh, so a role an operator changes arrives with the next token. The same value is the `role` field of every token response body (`/auth/token` for both grants, `/auth/device/token`) and of `user` in `/auth/session`. It exists because the host provisions a first-time sign-in's membership from it: with no role in the token the host gave `owner` to everyone, so any colleague could erase the whole company. A token minted before the claim existed (still inside its hour) lacks it; a consumer must treat a missing role as *no role* — never as `owner` — and the portal itself falls back to `member` for a member it cannot read. The gateway ignores claims it does not know.

`did` is `devices.id`, the server-side device id — never the client-minted `install_id`, which no token ever carries. No `aud` beyond `iss`-scoped use; the gateway and the portal are one origin. `scope` is coarse and is set from `tenant_config.feature_flags` at issue time.

**Why verification needs no DB.** The gateway holds the JWKS in memory (refreshed hourly, plus on an unknown `kid`). Signature + `exp` + `iss` verification is pure CPU, so the p99 auth cost on a `/v1` call is microseconds and the gateway survives a portal-DB outage for in-flight sessions. Ed25519 over RS256 because verification is ~20× cheaper and keys are 32 bytes.

**Key rotation.** Keys live in `jwks_keys` (`0002_core_tables.sql`): `kid` as the primary key, the raw 32-byte `public_key`, a `private_key_ref` pointing into the KMS — the private half is never in a row — and `status` in `active | next | retired`, with a partial unique index allowing exactly one `active` signing key. A new key is inserted as `next` and published to JWKS 24 h before it starts signing (`publish_at = activate_at - 24 h`), and the retired key stays published 24 h after (`unpublish_at = retired_at + 24 h`). So a gateway with a stale hourly cache never meets an unknown `kid` and never rejects a valid token. Rotation cadence: 90 days, or immediately on suspected compromise — in which case `unpublish_at` is set to `retired_at`, the key leaves JWKS at once, and every session is force-refreshed. `jwks_keys` is the one table outside RLS (it is portal-wide, and the gateway verifies a signature before it knows the tenant); `portal_app` holds `SELECT` only, so rotation is an ops action run as `portal_admin` with the KMS in hand.

**What the gateway still checks in DB per `/v1` call.** Only what the token cannot carry, because it changes mid-token-life:

- `sessions.revoked_at`, `devices.revoked_at`, `users.status`, `orgs.status` — cached **60 s keyed by `sid`**, negative results not cached (a revoke must take effect within 60 s; an un-revoke is rare and can wait).
- Wallet balance and the per-user spend cap — read live from `wallet_ledger` aggregates, never cached, because two concurrent requests must not both pass a cap check. Use a row lock or an atomic decrement on a reservation counter.
- The `usage` row write, which is unconditional and immutable.

So the worst-case exposure after a revoke is 60 s of `/v1` calls on a valid access token, bounded further by the spend cap. That is the deliberate trade: 60 s of over-permission in exchange for no DB hit on the hot path.

**Refresh token binding to device — what it means.** The binding is **not** on the refresh token. `refresh_tokens` has no `device_id` column; it carries `tenant_id`, `session_id`, `token_hash`, `generation`, `used_at` and `replaced_by`, and nothing else. The device lives one level up, on **`sessions.device_id`** (NOT NULL, FK to `devices.id`), which is set once when the session is created and never moves — every token in a rotation chain hangs off that one session row and therefore inherits exactly one device.

What enforces it is `rotate_refresh_token`'s `p_device_id` argument: the function loads the session behind the presented token (`SELECT … FROM sessions … FOR UPDATE`) and compares `p_device_id <> r_sess.device_id`. A mismatch is **not** a soft rejection — it calls `revoke_session_chain(..., 'refresh_reused', cause 'device_mismatch')`, killing every refresh row in the chain and the session, and returns `refresh_reused`. The reasoning is in the function's own comment: a valid refresh token arriving with the wrong device id means the token has left the device it was bound to, which is the replay threat model exactly, and anyone who can trip it already holds the token.

Two consequences worth stating plainly. First, `p_device_id` defaults to NULL and the comparison is skipped when it is NULL, so an internal caller that omits it gets no binding at all — the portal's refresh handler must always pass it. Second, this is still a *bearer* token bound by a *claimed* identifier: it stops a stolen token being replayed from a machine that does not know the `device_id`, which in practice means nothing against an attacker who copied the whole data directory — the `device_id` is in `session.enc` beside the token.

The real defence in v1 is therefore **rotation + reuse detection + keychain-wrapped storage**: any use of a spent generation kills the chain (diagram c), so a thief gets at most one window and the legitimate user is signed out loudly rather than silently shadowed.

The stronger option is a per-device Ed25519 keypair with the private key in the OS credential store and a DPoP-style signed proof on every refresh — that survives disk theft outright. It is **not** v1 because the private key belongs in the OS credential store, and the credential-store slot is owned by the desktop shell (`apps/desktop/main.cjs:168-184`); adding a slot for a feature violates the shell-vs-app rule and needs Rizky's call (open question 2). Note that `devices` in `0002_core_tables.sql` has **no** `public_key` column — the migration does not reserve one — so v1.1 is a code change *plus* a one-column `ALTER TABLE`. That is cheap on a `devices` table this size; it is called out here only so nobody plans v1.1 believing the column already exists.

## Login checks and reason codes

| Check | reason | Evaluated at | App copy EN | App copy ID | Recoverable by |
|---|---|---|---|---|---|
| tenant active | `tenant_inactive` | approve, token, refresh, gateway | Your provider's account is not active. Contact support. | Akun penyedia layanan Anda tidak aktif. Hubungi tim dukungan. | Toko Token AI ops |
| org active | `org_inactive` | approve, token, refresh, gateway | Your organisation is not active. | Organisasi Anda tidak aktif. | org admin → partner |
| org not past due | `org_past_due` | approve, token, refresh, gateway | Your organisation's payment is overdue. | Pembayaran organisasi Anda tertunggak. | org admin (pay) |
| user active | `user_inactive` | approve, token, refresh, gateway | Your account is disabled. | Akun Anda dinonaktifkan. | org admin |
| active users ≤ seat_cap | `seat_cap_reached` | approve, token | No seats left in your organisation. | Semua seat di organisasi Anda sudah terpakai. | org admin (free/add a seat) |
| device not revoked | `device_revoked` | approve, token, refresh, gateway | This device was signed out by an admin. | Admin telah mencabut akses akun Anda dari perangkat ini. | org admin |
| session not revoked | `session_revoked` | refresh, gateway | You were signed out. Please sign in again. | Anda telah keluar. Silakan masuk lagi. | user (sign in) |
| refresh not replayed | `refresh_reused` | refresh | Signed out for security. Please sign in again. | Anda dikeluarkan demi keamanan. Silakan masuk lagi. | user (sign in) |
| refresh not expired | `refresh_expired` | refresh | Your session expired. Please sign in again. | Sesi Anda sudah berakhir. Silakan masuk lagi. | user (sign in) |
| device_code fresh | `device_code_expired` | token | The code expired. Start sign-in again. | Kode sudah kedaluwarsa. Mulai proses masuk lagi. | user (retry) |
| device_code approved | `device_code_denied` | token | Sign-in was denied. | Permintaan masuk ditolak. | user (retry) |
| poll timing | `authorization_pending` | token | *(no copy — keep polling)* | — | — |
| poll timing | `slow_down` | token | *(no copy — widen interval by 5 s)* | — | — |

The gateway column matters: a `/v1` call can fail with `org_past_due` mid-session. The app must map a `401` with any of these reasons onto the same UI as a failed refresh, not onto a generic "API error".

## Client integration plan

Real files referenced below: `packages/core/src/secrets.ts`, `packages/core/src/runtime/create-runtime.ts`, `packages/host/src/settings-store.ts`, `packages/host/src/router.ts`, `packages/host/src/handlers/settings.ts`, `packages/core/src/gateway/account.ts`, `packages/core/src/crypto/envelope.ts`, `apps/web/src/App.tsx`, `apps/web/lib/api-client.ts`.

**New struct, not new `StoredSecrets` fields.** `StoredSecrets` (`packages/core/src/secrets.ts:5-51`) is **per-workspace** (`resolveSettingsWorkspaceId`, `settings-store.ts:186`) and its masked projection is a renderer-facing surface. A session is per-machine and per-user; putting it in `StoredSecrets` would give one machine N sessions and would tempt someone to add a token field to `MaskedSecrets`. So: a sibling `StoredSession` in a new machine-scoped `packages/core/src/session.ts`, persisted to `<localDataDir()>/session.enc` by a new `packages/host/src/session-store.ts` that reuses `encryptJson`/`decryptJson` from `packages/core/src/crypto/envelope.ts`.

```ts
export type StoredSession = {
  installId: string;             // client-minted, mirrors device.json
  deviceId: string;              // server-side devices.id; the `did` claim and the refresh binding
  tenantId: string; orgId: string; userId: string; sessionId: string;
  refreshToken: string;          // raw; the only secret in this file
  refreshExpiresAt: number;      // epoch ms, sliding
  absoluteExpiresAt: number;     // epoch ms, 90 days
  tenantConfig?: TenantConfig;   // cached
  tenantConfigEtag?: string;
  lastRefreshOkAt?: number;      // drives the offline grace window
};
```

**Where the raw refresh token lives: `session.enc`, not a new keychain slot.** `session.enc` is encrypted under `HKDF(wrapKey, "session-v1")` where `wrapKey` is the existing keytar-held 32-byte secret the shell already passes to the host — so no change to `apps/desktop/main.cjs`, and the file is useless without the OS credential store. Honest limit: an attacker with *both* the credential store and the data dir gets the refresh token, exactly as they get the BYO key today. Rotation + reuse detection bounds that to one refresh. Moving it to its own credential-store slot is strictly better and is open question 2.

**The access token is never written to disk.** It lives in host process memory only. A cold start always refreshes.

**New host routes** in `packages/host/src/router.ts`, handlers in a new `packages/host/src/handlers/auth.ts`:

- `POST /api/v1/auth/device/start` → `handlePostAuthDeviceStart` (calls the portal, returns `user_code` + `verification_uri` to the renderer, starts the poll in the background)
- `GET  /api/v1/auth/device/status` → `handleGetAuthDeviceStatus` (poll state for the UI: `pending | approved | denied | expired | error` + reason)
- `POST /api/v1/auth/device/cancel` → `handlePostAuthDeviceCancel`
- `GET  /api/v1/auth/session` → `handleGetAuthSession` (masked: ids, email, org name, seats, device label, `expiresAt` — **never** tokens)
- `POST /api/v1/auth/logout` → `handlePostAuthLogout`
- `GET  /api/v1/auth/tenant-config` → `handleGetAuthTenantConfig` (serves the cache, revalidates in background)

The renderer reaches these through `apps/web/lib/api-client.ts` like everything else; `apps/web/lib/desktop-bridge.ts` stays the only file touching `window.agentforge`. No token ever crosses IPC.

**Renderer gate.** `apps/web/src/App.tsx:67-94` becomes `setGate(payload.hasOpenai || payload.hasSession ? "app" : "onboarding")`. `hasSession` is added to the `GET /api/v1/settings` response by `packages/host/src/handlers/settings.ts` and read purely from disk — no network, so the gate decision is as fast offline as online. The shell's `host-status.json` (`apps/desktop/main.cjs:429-433`) keeps writing `hasOpenai` unchanged; it is a shell status file and gains nothing here.

**Choosing the `/v1` Bearer.** One choke point: `resolveProviderKeys` in `packages/core/src/secrets.ts:298`, called from `packages/core/src/runtime/create-runtime.ts:33`. Rule, in order:

1. Workspace has an explicit `openaiApiKey` **and** `tenant_config.feature_flags.allow_byo_key` is not `false` → use the BYO key (explicit user intent).
2. Live session exists → use the in-memory access token, base URL from the session's tenant config.
3. Neither → stub mode, as today.

This ordering does not create a seat-cap loophole: a BYO key carries no `oid`, so it cannot spend the org wallet and the call is not billed to an org. Where it *is* billed is open question 9 — do not write client or portal code that assumes a per-user wallet, because there is none. An org that wants BYO blocked sets `allow_byo_key: false`, and rule 1 then falls through to rule 2.

**Boot sequence and timeouts.** Nothing below blocks first paint.

| Phase | Work | Timeout |
|---|---|---|
| t=0 | read `session.enc` + `device.json` from disk; `GET /api/v1/settings` answers `hasSession` | none (local) |
| t=0 | UI renders from cached `tenantConfig` | none |
| after first paint | background refresh if the access token is absent or expiring | 3 s, `maxRetries: 0` |
| after first paint | `GET /tenant/config` with `If-None-Match` | 3 s |
| lazily, on first `/v1` use | ensure a fresh access token; refresh inline if needed | 5 s |

3 s matches the existing account/billing budget (`packages/core/src/gateway/account.ts:8`), which the settings request already waits on. Background refresh timer: fire at `exp − 5 min`; on failure back off 30 s → 2 min → 10 min → 30 min with jitter.

**Offline.** The app stays signed in on the cached session for a **7-day grace** measured from `lastRefreshOkAt`. During grace the gate is open, cached tenant config drives branding and the model list, local features work, and `/v1` calls fail with the normal network error. Past 7 days without a successful refresh the app shows a non-blocking "Reconnect to continue" banner but still does not force onboarding — only an explicit server `401` with a terminal reason clears the session.

**Logout / revoke UX.** Sign out calls `POST /auth/logout`, then deletes `session.enc` but **keeps `device.json`** — the `install_id` survives, so the next login's upsert on `(user_id, install_id)` lands on the same `devices` row and the same `device_id` (the stored `device_id` itself goes with `session.enc`; it is re-issued by the token response). A terminal `401` from refresh or from `/v1` does the same deletion locally and surfaces the reason-code copy from the table above. If a BYO key is still set for the workspace, the app silently falls back to it rather than showing onboarding.

## Security notes

| Threat | Mitigation |
|---|---|
| Stolen `settings.enc` / `session.enc` from disk | Both are AES-256-GCM under a key held in the OS credential store; the files alone are inert. Session theft is additionally bounded by rotation + reuse detection: the first use by either party kills the chain and the real user sees a forced sign-out. |
| Stolen keychain wrap key **and** data dir | Full compromise of that machine's session, same as today's BYO key. Bounded by: 1 h access tokens, per-user spend cap, `device_revoked` from the admin console, and the audit trail. Proper fix is the per-device keypair (open question 2). |
| `user_code` phishing ("read me this code") | 8-char codes over a 32-char alphabet = 2^40, 10 min TTL, so brute force is impractical. The `/activate` page shows platform, label, and IP-derived city of the *requesting* device plus an explicit "only continue if you started this" warning, and the approval screen repeats it. Rate limit 10 approvals / 10 min per portal user. Codes are single-use and redeemed atomically. Residual risk is accepted; it is the known weakness of RFC 8628 and the mitigation is the warning copy plus the audit trail. |
| OTP brute force / mailbox spray | `login_otps.attempts` is capped at 5 by a CHECK, the code dies at 10 minutes, and sends are limited to 3 / 15 min per address, counted from the rows themselves. Only `sha256(code)` is stored, so a dump of the table signs nobody in; `tenant_readonly` has no grant on it at all. |
| Polling abuse / device-code enumeration | Unknown `device_code_hash` returns a constant-time `invalid_grant` and never reveals whether a code exists. Rate limits per IP and per install_id; >2 polls per interval → `slow_down`; >200 polls → force-expire and audit. No `devices` row is created before approval, so polling cannot enumerate or consume seats. |
| Replay of a redeemed `device_code` | `status='redeemed'` is set in the same transaction that issues the session; a second presentation returns `invalid_grant` and audits `device_code.replayed`. |
| Refresh replay | `rotate_refresh_token` reuse detection revokes the whole chain and the session (diagram c). |
| Clock skew | The gateway allows ±120 s on `exp`/`iat`. The client refreshes at `exp − 5 min` and, if it ever sees a `401` with an expiry reason while its own clock says the token is fresh, refreshes immediately instead of trusting local time. Never gate anything on the client clock alone. |
| Downgrade to BYO key to dodge the seat cap | Not a loophole by construction: a BYO key carries no `oid`, so it cannot spend the org wallet, cannot see org models beyond what that key already buys, and gets no support. An org that wants it blocked sets `tenant_config.feature_flags.allow_byo_key = false`, which the client honours in `resolveProviderKeys`; server-side, a gateway API key with a null `org_id` is never billed to an org — `usage` rows on that path carry `api_key_id` and no `org_id`, and `wallet_ledger.org_id` is NOT NULL, so no wallet in this database can receive the charge. What *does* receive it is open question 9. |
| Token leakage to the renderer | Tokens exist only in the host process. `MaskedSecrets` (`packages/core/src/secrets.ts:72-99`) grows no token field, and `GET /api/v1/auth/session` returns identifiers and expiry only. |
| TLS downgrade / SSRF on portal calls | Reuse `assertAllowedEndpointUrl` (`packages/core/src/security/tls.ts`), already applied to gateway calls. Portal origin is pinned from brand config, not user input. |
| Log leakage | Reuse `redactSecrets` (`packages/core/src/security/redact.ts`) on every auth response before logging. `user_code`, `device_code`, refresh tokens and JWTs are never logged at any level. |

## Password sign-in (`PORTAL_SIGNIN_MODE=password`, 2026-10-07)

**The decision.** Rizky, 2026-10-07: *"the login portal doesnt need email code, we will use username and [password] protection for now, with 2FA method being designed."* He chose the real multi-user portal (one company, one shared desk) with a username and a password in place of the e-mailed code. This lifts the project rule "no password" **for this mode only**. The e-mailed-code sign-in is the default and is unchanged. The rest of this document describes that sign-in, and everything in this section is an alternative to the e-mail step, the invite step and the code step, not an addition to them.

**Selecting it.** `PORTAL_SIGNIN_MODE` is read once at boot (`apps/portal/src/config.ts`). Unset or empty is `code`. `code` and `password` are the only other values; anything else, `Password` and `totp` included, refuses to start and names the variable. In `password` mode:

- SMTP settings are not needed to boot in production. The two production guards that exist so that a sign-in code cannot be sent to a sandbox or in the clear (a mail host is required; a loopback mail host is refused) do not apply, because nothing is ever mailed. Every other production guard stays: the signing key, the public URL, the owner's database DSN, and the refusal of `PORTAL_DEV_OUTBOX` and `PORTAL_ALLOW_MANUAL_OTP`.
- The mailer is one that refuses to send (`src/mail/disabled.ts`) and builds no transport, as a backstop under the routes that no longer exist.
- `portal:invite` and `portal:otp` refuse to run, with the command to use instead.

**Routes.**

| | `code` (default) | `password` |
|---|---|---|
| Sign-in page | `GET /authorize`: an address | `GET /authorize`: a username (or the address on record) and a password |
| First step | `POST /authorize/email`, `/authorize/invite`, `/authorize/invite/resend` | `POST /authorize/password` |
| Second step | `POST /authorize/verify` | `POST /authorize/password/change` (only when the credential says the person must choose a password) |
| Device page | `/activate/email`, `/invite`, `/invite/resend`, `/verify` | `POST /activate/password`, `POST /activate/password/change` |
| Discovery | none | `GET /auth/signin-mode` answers `{"mode":"password"}` |

The routes of the other mode are not registered, so they answer as any path that does not exist (the server's own `404 {"error":"not_found"}`), for every method, with or without a valid CSRF token. `GET /auth/signin-mode` is registered only in password mode, so the default mode's route table is exactly what it was; `apps/portal/src/routes/code-mode-unchanged.test.ts` pins both tables as exact lists. Everything else is the same in both modes: `/auth/token`, `/auth/device/*`, `/auth/logout`, `/logout`, `/tenant/config`, the JWKS, the approval post `POST /auth/device/approve`.

**The steps** (`src/flows/password-sign-in.ts`; the route half is `src/routes/password-flow.ts`, shared by `/authorize/*` and `/activate/*`):

1. **Identify.** The identifier is trimmed and lower-cased. An `@` means an address (compared with `users.email`); anything else is a username (compared with `user_credentials.username`, which can never contain `@`). On `/authorize` the lookup is made inside the OAuth client's tenant. On `/activate` with a pending device code it is made inside that code's tenant; with none (the page before a code is typed) the tenant is resolved from the identifier, by `resolve_tenant_for_email` or the new `resolve_tenant_for_username`, and an identifier that is unknown or is used in two tenants resolves to nothing.
2. **Verify.** The password is checked behind the lockout (below), after the step has taken a place among the eight that may be deriving at once (otherwise `503`, before anything is looked up or counted). A person who is not `active` is refused without a comparison, and the attempt is counted like any other so that what it writes is bounded. The length ceiling (200) is measured on the password as it will be compared, after NFKC, as the policy and the hash do.
3. **Second factor: not built.** It goes here, between 2 and 4, as one more function of the same shape in `signInWithPassword` and in `changePasswordAndSignIn`. No column, table or placeholder exists for it.
4. **Change.** If `must_change` is set, no session is issued. The change page asks for the current (temporary) password again, a new one and the new one again; see "The forced change".
5. **Issue.** The route runs `completeSignIn`, the tail the code flow ends in: the login gate (tenant, org, user, device, **seat cap**), an authorization code, the portal's own session cookie, `302` to the registered `redirect_uri`. The app receives exactly what it receives from a verified e-mailed code and makes no new trust decision. A person with the right password and no seat is redirected with `?error=seat_cap_reached`, which the product's own sign-in screen already has copy for. On `/activate` the cookie is minted and the Approve / Deny screen follows, as after a verified code.

**Storage** (`apps/portal/migrations/0012_password_signin.sql`, `docs/internal/portal/schema.md`, `user_credentials`). One row per person: `username citext` (unique per tenant, 3 to 32 of `a-z 0-9 . _ -`), `password_hash` and `password_salt` (`bytea`), `scrypt_n`, `scrypt_r`, `scrypt_p` stored **beside** the hash (the key length is the hash's own), `must_change`, `failed_attempts` (0 to 5), `locked_until`, `grace_attempts` (0 to 3, `0013_password_grace.sql`: the attempts taken under the lock, see "The lockout"), `password_changed_at`, `last_sign_in_at` (the last time a correct password was presented). Plain tenant-scoped RLS; `portal_app` has SELECT, INSERT and UPDATE and no DELETE; `tenant_readonly` has nothing, so a hash is never in a tenant's export. No row mapper reads the hash back except the verifier: the `Credential` the store returns has no field for it, and no route, page, audit row or log line carries one.

**Passwords** (`src/password/`).

- **Hash.** `scrypt` from `node:crypto`: no new dependency, no native module, off the event loop. A random 16-byte salt per password, N = 2^15, r = 8, p = 1, a 32-byte key (32 MiB). The input is NFKC-normalised before it is hashed. Comparison is `timingSafeEqual`. A stored hash is checked under the parameters it was made with, and at the next correct password it is replaced with one made under the current parameters if they differ (`needsRehash`), which is what makes raising the cost a one-line change. The schema refuses a cost below 2^14 or a non-power-of-two N; a verification refuses parameters that would allocate more than 256 MiB.
- **Measured.** 2026-10-07, Node 24.13, an i5-10500H, while two other workers and a Docker build were running; median of 7: N = 2^14 54 ms; **N = 2^15 146 ms (minimum 105 ms)**; N = 2^16 271 ms; N = 2^17 473 ms. A second run, same machine and same kind of load, later that day: 69, **153 (130 to 187)**, 308 and 717 ms. The machine was never idle, so these are an upper bound: on an unloaded modern core 2^15 should be nearer the 100 ms asked for, but that was not measured. 2^15 is the choice for "roughly 100 ms on a modern core"; OWASP's minimum for scrypt is stronger in memory (2^17) and slower (about 470 ms here), and a login is not rate-sensitive, so raising it later is a constant and a re-hash at next sign-in, not a migration.
- **Policy.** At least 12 and at most 200 characters (code points, after NFKC); not equal to the person's username or to their address (case-insensitive); no control characters; and a new password must differ from the one it replaces. Not built: a common-password or breached-password list. The checks that need no account (length, characters, the two copies matching) run first and count nothing against the lockout; the ones that need the account run only after the current password has proved.
- **Initial and reset passwords** are generated by the operator command: 20 characters from a 56-character alphabet with no look-alikes, about 116 bits, in five dashed groups. Printed once to the operator's terminal; only the hash is stored.

**One refusal, whatever the reason.** An unknown username, a wrong password, a locked account and a disabled person all get `400` and the one sentence *"That username or password is not right. If you keep seeing this, ask your admin."* and the same markup. They also take the same time: exactly one scrypt derivation runs on every path (`verifyDummy` when there is nothing to compare against), so the form is not an oracle for which accounts exist or which are locked. What differs is a few database round trips, a few milliseconds against about a hundred. The tests assert the same page, the same count of derivations per path, and a median time ratio under 3 over five attempts of each.

**The lockout.** Five counted attempts on one account lock it for fifteen minutes, counted in `user_credentials` so a restart or a second process cannot reset it. An attempt is **counted before the password is compared**: `reserveAttempt` takes the row (`FOR UPDATE`), increments, sets `locked_until` on the fifth, and only then hands the hash to the caller, in a short transaction with no hashing in it (a derivation inside it would pin a pooled connection for 100 ms and let eight guesses stall the portal). A correct password clears the count and the lock. A lock that has run out starts a fresh window. Expiry is computed from the injected clock, not the database's `now()`.

*The lock is not a wall.* A lock that refuses everybody, the person included, is a free way to keep a named person out: five wrong attempts every fifteen minutes from one address and the account is never open. So, **while the account is locked, a source address that has not itself attempted that person in the window may still take up to three more attempts**, counted in the same row (`grace_attempts`, `0013_password_grace.sql`) by the same rule (charged before the comparison, under `FOR UPDATE`). A source that has attempted the person and not got through is refused outright, whatever it types, with nothing compared. Which sources have attempted whom is an in-process record (`security/password-attempts.ts`): a source is marked when it enters, before its password is compared, so a burst from one address cannot make every request in it look clean, and a success forgets the mark. A mark ends fifteen minutes after the first attempt (the length of the lock). A source is an IPv4 address or an IPv6 /56 (`sourceBucket`, `IPV6_SOURCE_PREFIX_BITS`), so a network that owns 2^72 addresses is one source, and one routed /48 is 256 sources, not 65,536. Charges for one person are made strictly in the order sources entered, so a burst from one address is exactly five comparisons.

*The bound.* **At most 5 + 3 = 8 passwords are compared per account per window**, whoever asks, from however many addresses, through however many processes, across any restart: the database counts both numbers and the schema caps the second (`user_credentials_grace_attempts_chk`). The record of sources decides only who may ask for a slot, and cannot raise the bound. Fifty guesses fired in parallel from forty addresses are eight comparisons (a flow test), twenty-four addresses over HTTP are eight, and twelve parallel requests from one address are five. This is **weaker than "five" by the three slots**: any scheme that lets a person in under a lock lets a guesser take the same slot, and three is what was chosen. A correct password under the lock clears the lock and both counters, and the audit row says so (`password.verified`, reason `while_locked`).

*What a restart or a second process loses* is the record of sources, never the counts: after a restart every source is clean again, so one that had been locked out may take a slot, which is one of the three the database still counts. A second portal process would hold a record of its own. Both make the refusal of a source that has failed weaker, and neither makes the bound larger.

*Budgets, in this process, in front of all that* (`security/rate-limit.ts`): 20 password posts per 15 minutes per source, and 10 per identifier **per source** (a real account or not), counted before the account is looked up, plus the per-address page budget the door already had. The identifier budget is per source on purpose: shared by all sources it lets anyone spend a named person's budget, and the person's next try from their own address is `429` whatever the lock says. Behind them is a gate: a step takes one of eight derivation places (`PasswordHasher.admit`) before it looks anything up or counts anything, and answers `503` with `Retry-After: 2` and its own sentence when none is free, the same for a real person and for nobody, costing nobody an attempt. It bounds the derivations in flight, and so the thread pool the sign-in can occupy, at eight (256 MiB).

*What is still true.* A source that has itself attempted the person in the window is locked out until the window ends (a person who mistypes five times from their own address, or who shares an address with whoever is hammering them, waits, or asks the operator for `reset-password`). And the lever is smaller, not gone: eight attempts from four sources in a window use the whole bound (five from one source, one each from three others) and keep the person out, which is four /56s instead of one. A longer-lived list of the sources a person has signed in from would close most of that and is not built (SR-165).

**Audit rows** (`audit_log`, one tenant). Who is the actor depends on who did it. For what a person did, actor kind `user` and that person: `password.verified` (reason `rehashed`, or `while_locked` when it got through a lock) and `password.changed` (reason `forced` or `voluntary`). For what the operator did, `support`. For **what an outsider caused**, which is every attempt that is not proved, actor kind `system` and the person as the *target* (`target_kind = user`, `target_id`), never as the actor: a wrong guess is not something the named person did. Those are `password.failed` (reason `wrong_password`; `wrong_password_while_locked` for an attempt let through a lock; `changed_during_sign_in` for a correct password that a reset overtook), `password.locked` (once, on the fifth failure), `password.lock_repeated` (reason `locked_again_within_an_hour`: written beside `password.locked` when the same account had been locked within the hour before, so an operator can see whose account somebody is at; `account list` shows the count of locks in the last 24 hours) and `password.withheld` (reason `user_disabled`; one per counted attempt, so at most five a window). Then `auth_code.issued` (the existing row, written when the code that completes a browser sign-in is issued, so a sign-in that succeeds is `password.verified` followed by it), `web_session.revoked` (the existing action, on a change), `account.created`, `account.password_reset`, `account.disabled`, `account.enabled`, and `member.role_changed` (the existing action). **No row is written** for an attempt on a username that does not exist (the table has to name a tenant and is append-only, so an unauthenticated caller must not be able to grow it), nor for an attempt that was not counted: one refused while an account is locked (the lock row already says so) or one answered `503`. Every row an outsider can cause follows a counted attempt, so what they can add per account per window is bounded by the same five plus three (five, for a person who is not active, who gets no slot under the lock). No row, log line, page or redirect ever carries a password or a hash; the HTTP suite asserts that over everything it sent and received.

**The forced change.** A person signing in with an initial or reset password gets a change page, not a session. It asks for the current password **again** rather than carrying proof between the two screens, so nothing exists between them that could be stolen or replayed and each post stands on its own; that post is verified exactly like a sign-in (counted, locked, constant cost). A wrong current password is the same refusal as a wrong sign-in. A change ends every session the person holds (`sessions` with reason `session_revoked`, and the portal's browser cookie through the version counter), and the write happens only if the stored hash is still the one that was proved. The same post would serve a voluntary change; no page links to it in this build.

**A cookie is not a way past it, and neither is a password that was right a moment ago.** While a credential says `must_change`, no portal cookie the person holds counts as a session: `GET /authorize` shows the sign-in form instead of resuming with a code, and `/activate` shows the form instead of the Approve screen (`mustChangePasswordFirst`, password mode only; the default mode never reads the credentials table). The same read is made at the end of a fresh sign-in, in the transaction that issues the code and the cookie (`completeSignIn`) or the cookie (`signedInOnActivate`): a `reset-password` that landed after the password was proved and before that transaction has already ended the sessions that existed, so a sign-in that was past the password check would otherwise issue a new one behind it. That person is shown the change page, with no code, no cookie and no Approve. Two things keep a live cookie from sitting next to `must_change` in the first place: `reset-password` ends every session, and so does `create` when it attaches a password to a person who already exists (for example the owner `seed` made, who may have signed in by code before), which the first version did not. A sign-in that proved the password and was then overtaken by a reset is refused (see `changed_during_sign_in` above) rather than issued a session after the reset ended all of them. The test for "overtaken" is the password's own date (`password_changed_at`), which a reset and a change move and a re-hash does not: a sign-in that finds the hash changed but the date the same lost only a race with another sign-in that re-hashed the same password under the current cost (a double click, a second device), the password is still right, and it is let in.

**CSRF and the device page.** Both posts carry the double-submit token every portal form carries and re-validate the OAuth client and `redirect_uri` from the hidden fields, like the code flow's posts; a post with no cookie, a wrong token or none is `403` before any account is touched. The pages add the client's origin to `form-action` as the code pages do (SR-20), or the redirect back to the app would be blocked by the browser. The device-code approval page works with a password sign-in, and `POST /auth/device/approve` is untouched.

**What the app learns, and how.** The sign-in screen has to say which sign-in the person is about to meet, and the renderer does not guess. The host asks the portal (`packages/host/src/auth/portal-mode.ts`): `GET {AGENTFORGE_PORTAL_URL}/auth/signin-mode`. Only an affirmative `{"mode":"password"}` is believed; a `404` (the default mode, or a portal older than the route) is `code`; anything else (a 5xx, a timeout, a redirect, an HTML page) is "unknown", shown as `code` and asked again later, never cached as a fact. The first read waits at most 1.5 s; after that a heard answer is returned at once and refreshed behind it (fresh for 5 minutes, 15 s back-off after a failure). `GET /api/v1/auth/session` then carries `signInMode: "password"`, **only** in that case, so the answer in the default mode is byte for byte what it was. The renderer's sign-in screen says "Use the username and password your company gave you" and "Continue to sign in" instead of "Use the work email your company invited" and "Continue with email", and drops the "No password ... we email you a sign-in code" line, in both locales (`apps/web/locales/{en,id}/auth.json`, `signIn.*Password`). The desktop app is not affected: the reader is wired only when `isServerMode()`, so a desk makes no request and its session answer never carries the field.

**Operator commands** (`pnpm portal:account`, or through the deploy bundle's wrapper from the host: `sh webapp-deploy/scripts/portal.sh account <command> ...`; it runs `apps/portal/scripts/account.ts` in the portal container with the container's own `PORTAL_SIGNIN_MODE` and database settings). Non-interactive, so it works with `exec -T`. Refused when the portal is not in password mode. Fake values:

```
sh portal.sh account create --username alice --email alice@example.test --role owner --name "Alice Example"
  # prints the person, and, once: "password   XXXX-XXXX-XXXX-XXXX-XXXX"
sh portal.sh account reset-password --username alice     # new initial password, once; ends sessions; clears failed attempts, the slots taken under a lock, and the lock
sh portal.sh account disable --email alice@example.test      # ends every session; refused for the last owner
sh portal.sh account enable  --username alice            # with the password they had; refused if no seat is left
sh portal.sh account set-role --username alice --role admin
sh portal.sh account list                                    # username, address, role, status, password state, last password seen, lock, locks in the last 24 hours
```

`create` enforces the seat cap against people on record who are not disabled (stricter than the portal's own count of people with a live session: an account that cannot sign in for want of a seat is a worse surprise than a refusal here; sign-in still runs the portal's own gate). For the active owner that `seed` made, who has no password yet, `create --email <that address>` attaches the credential to them and keeps their role. `disable`, `reset-password` and an attaching `create` end every portal browser session and every host session the person holds. `enable` also checks the seat cap, and clears the count, the slots and the lock that attempts made on a disabled person left (those attempts are counted so that what is written about them is bounded). `set-role` is `invites/role.ts` unchanged, last-owner rule included. The tenant defaults to `nultron`, as `invite` does; `--tenant` and `--org-slug` override it.

**Not built.** A second factor (being designed; the sign-in is shaped for it, nothing more). A way for a person to change a password they know, or to recover one they forgot: there is no self-service reset, and a forgotten password is `reset-password` by an operator. A common-password list. Any e-mail at all in this mode: no invite, no code, no "your password was changed" notice. An admin screen: the operator command is the whole admin. A per-account lock notice to the person or an admin (the audit row `password.lock_repeated` and the `locks 24h` column of `account list` are what an operator has). A durable list of the sources a person has signed in from, which would let their own addresses through a lock that an attacker with several sources can still hold. Limits shared between portal processes: the budgets and the record of sources are per process; only the lock and its slots are in the database.

## Open questions for Rizky

1. **Grace window.** 7 days offline before the "Reconnect" banner — right for Indonesian field use, or longer? Does an `org_past_due` org keep working through grace, or stop at the next refresh?
2. **Credential-store slot for a device keypair.** The v1.1 DPoP-style binding needs one more OS-credential-store account, which means touching `apps/desktop/main.cjs`. Is that an acceptable shell change, or do we stay with the wrap-key-derived `session.enc` indefinitely?
3. **BYO key precedence.** Confirmed that an explicitly pasted workspace key beats the session token? The alternative (session always wins) is safer for org spend visibility but surprises a user who just pasted a key.
4. **Seat cap semantics.** A user idle 30 days silently frees their seat (`count_active_users` counts sessions with `last_seen_at > now() - interval '30 days'`), and their next launch may fail `seat_cap_reached` through no fault of theirs. Acceptable, or should an existing session hold its seat until explicitly revoked?
5. **OTP delivery.** Email only, or WhatsApp/SMS for partners whose users do not check email? That changes the OTP table and the abuse model.
6. **`/activate` on the same origin.** `api.tokotokenai.com/activate` is an API host serving a branded HTML page. Should whitelabel partners get their own activation domain (`portal.metranet.co.id/activate`) for trust, which means per-tenant TLS and CORS?
7. **Device limit per user.** Nothing here caps devices per user. Do we need a per-org `max_devices_per_user`, or is the seat cap enough?
8. **Admin notification on `seat_cap_reached`.** Email to org admins on every denied activation could be noisy. Digest instead, or portal-only?
9. **BYO-key metering and the wallet — unresolved; nothing may assume an answer.** `wallet_ledger.org_id` is NOT NULL and there is no per-user wallet, so BYO-key spend cannot land on "the user's own wallet" anywhere in this database; `usage` rows on that path carry `api_key_id` and no `org_id`, so they cannot charge a wallet either. Two candidate answers: (a) **billed entirely outside this database** — the pasted key's own upstream billing relationship pays, and `usage` rows are kept as evidence only; or (b) **a shadow org per BYO user** — one org row per BYO user, which gives the path a wallet and a ledger at the cost of a seat-counting and support-boundary question. Until this is decided, neither the login flow nor the client may state where BYO spend lands. Mirrored in `schema.md`, open question 7.
