# Release targets

This file lists every product built from this repo, one card per target, covering:

- who it is for and what it ships;
- how it looks: name, logo, mascot, colours, type;
- what is running now, and what to work on next.

**Agents read this file before starting any task.** Name the target your task serves, then keep the change inside it. If the change lands on another target, stop and say so.

Last updated: 2026-12-07 (`Kyoo032/Nultron` `docs/prod-readiness-2026-12-07`, over `main` at `c4e2167f`). The hex colours below were sampled from each brand's own logo file.

## At a glance

| Target | Type | Company | Product name | Gateway users see | Status | Focus now |
|---|---|---|---|---|---|---|
| [`nultron-personal`](#nultron-personal) | Desktop app | Public (retired) | Nultron | Toko Token | Retired 2026-10-14; `apps/desktop/**`, desktop scripts, retired desktop skills, and Electron web bridge removed 2026-11-24 (DFIND-139). Last release v0.15.1 (2026-09-28). 0.16.0 was packed on 2026-10-06 and never published. Repo `Kyoo032/Nultron-Desktop` archived | None. The app is merged into the web app; no new cut |
| [`nultron-enterprise`](#nultron-enterprise) | Hosted web app (main Nultron app) | Nultron (via DPS) | Nultron | Toko Token + BYOK (+ operator-assigned Pusat Token via `AGENTFORGE_GATEWAY_NAMES`) | **Live on `43.165.195.135` at `c4e2167f` (2026-12-06 11:16 UTC, PR #330; initial cutover `47b09970`, PR #302)** at `https://app.nultron-ai.xyz` with separated login portal at `https://portal.nultron-ai.xyz` (`PORTAL_SIGNIN_MODE=password`, SSO off) and Option 1 `/login` & `/app` redirects on `https://nultron-ai.xyz`. All 16 closed-beta tester accounts (`nultron`, `tester01`–`tester10`, `pusat01`–`pusat05`) migrated zero-friction from the retired single-desk preview (old 16 preview volumes kept stopped as cold reference copies). | Automated `Hosted deploy` preview & production rollouts live via Dell deploy runner. Soak TOTP MFA / step-up / spend caps, verify hourly backups, wire offsite COS backup bucket (D6) and cleanup approvals (D7), then monetization/payment gating on `portal.nultron-ai.xyz`. |
| [`kemenkeu-ai`](#kemenkeu-ai) | Desktop flavor | Kemenkeu (Ministry of Finance) | Kemenkeu AI | AIHub | Retired 2026-10-14 with the desktop app. Was built locally. Its brand folder is gitignored | None |
| [`aihub-metranet`](#aihub-metranet) | Desktop flavor | Metranet (Telkom Indonesia) | AIHub Metranet | AIHub | Retired 2026-10-14 with the desktop app. Was built locally. Its brand folder is gitignored | None |

## Which targets a change touches

| Path | Targets |
|---|---|
| `apps/web/**`, `packages/**`, `assets/**` | `nultron-enterprise` (hosted web app and OPC desk). |
| Code behind `isServerMode()` / `isHostedBuild()` | `nultron-enterprise` hosted server mode only. |
| `apps/portal/**`, `webapp-deploy/**`, `scripts/release-web.mjs` | `nultron-enterprise` |
| `apps/mobile/**` | None. It holds rules only, and nothing ships from it. |

## Brand rules for every target

- **Gateway names stay distinct.** Toko Token and AIHub are two different gateways. Never merge or swap their names in copy, catalogs or prompts.
- **Nultron keeps Toko Token** as its gateway, in the UI and in the backend (Rizky, 2026-10-05).
- **Each client's art stays in its own build.** A client's logo, mascot or colours never appear in another target's installer, image or screenshots.
- **Never edit a client's logo.** Use the file exactly as received. To shrink a logo, crop it; never redraw it.
- **Copy follows `{productName}` and `{gatewayName}`.** A literal product or gateway name in UI copy is a bug on every other target.

---

## nultron-personal

<img src="../../apps/web/public/brand/logo.png" alt="Nultron app logo" width="96">

**Retired (Rizky, 2026-10-14; code removed 2026-11-24, DFIND-139).** Nultron Personal was merged into the web app. Its release repo `Kyoo032/Nultron-Desktop` is archived and gets no new releases. `apps/desktop/**`, the root `desktop:*` scripts, the desktop skills, and the renderer's Electron bridge were removed on 2026-11-24; this section and the changelogs remain as history.

**Remote GitHub Releases cleanup decision (open for Rizky):** Legacy releases `v0.1.0–v0.14.0` still sit on `Kyoo032/Nultron` (now the private source repo). Because `Kyoo032/Nultron` is private and installed 0.15.1 copies query its `releases/latest` / `latest.yml` without auth, unauthenticated auto-update requests already receive `404` (`latest.yml` cannot serve an unintended downgrade or upgrade while the repo stays private). Decision options:
- **Option A (keep private, low risk):** Leave `v0.1.0–v0.14.0` untouched on private `Kyoo032/Nultron` as git/release history; never flip `Kyoo032/Nultron` public without first removing or archiving those releases, because making it public would re-expose old `latest.yml` feeds to installed desktop copies.
- **Option B (delete legacy releases on `Kyoo032/Nultron`):** Manually delete `v0.1.0–v0.14.0` GitHub Releases on `Kyoo032/Nultron` (irreversible remote action; Rizky runs separately), leaving `Kyoo032/Nultron-Desktop` (archived) as the sole desktop release archive.

**Identity**

| Element | Value | Files |
|---|---|---|
| Name | Nultron | `DEFAULT_BRAND` in `apps/desktop/brand-read.cjs` (`productName`) |
| Logo | Nultron's painted head on a blue tile | master `docs/internal/brand/nultron/reference/app-logo.webp`; `logo.png` (256 px, under 200 KB); `icon.ico`, `icon.icns` in `apps/desktop/build`; favicons in `apps/web/public/brand/`; rail marks `apps/web/components/brand-art/mark-{24,32,48,64}.png` |
| Mascot | Nultron, a 3D robot with a glowing antenna, in 21 states | renders in `apps/web/components/nultron/images/` (`full`, `head`, `clips`, `loops`, `manifest.json`); state table `apps/web/lib/mascot-states.ts`; render scene `tools/nultron-3d` |
| Wordmark | Gradient blue → cyan, rail only (`.wordmark-nultron`) | `apps/web/app/globals.css:2259`, `apps/web/lib/product-brand.tsx` |
| Type | DM Sans (UI) and Source Serif 4 (display), bundled locally | `apps/web/app/globals.css:1-30` |
| Look | Light-first warm desk, blue float, 4 px corners | 0.15.0 design pass |

| Colour | Hex | Role |
|---|---|---|
| Accent (light) | `#0E58F0` | buttons, links, focus |
| Accent (dark) | `#6EA4FF` | the same roles on dark |
| Nultron blue | `#1277C8` | wordmark start, brand art |
| Nultron cyan | `#19BDDC` | wordmark end |
| Cream | `#E4D9CD` | mascot face, warm accents |
| Ink | `#131617` | brand dark |

**Release**

- **Type:** Electron desktop app. It talks to the host over IPC, opens no HTTP port, and keeps SQLite in the user's data dir.
- **Company:** public. Users bring their own Toko Token key.
- **Codebase:** this repo, `main`.
- **Gateway:** Toko Token, pinned to `https://api.tokotokenai.com/v1`.
- **Services:**
  - Windows NSIS installer.
  - macOS dmg/zip, still a preview: nobody has smoke-tested it on a Mac yet.
  - In-app updater: this tree's `brand.json` names `Kyoo032/Nultron-Desktop` (archived). Installed 0.15.1 copies still read `Kyoo032/Nultron`, which has been the private source repo since 2026-10-15. The 0.15.1 build's `publish` block names provider, owner, repo and release type, with no `private` flag and no token (`apps/desktop/package.json:157-162` at `43c1de3`, the 0.15.1 pack commit), so the updater asks without auth. A private repo answers an unauthenticated request with `404` (measured 2026-11-06 on the repo and its `releases/latest`), so the check fails with the app's "Update feed not found (404)" message (`apps/desktop/auto-update.cjs:12`).
- **Ships by:** nothing now. The pack skill, `apps/desktop/**`, and `pnpm desktop:release` were removed on 2026-11-24 (DFIND-139).
- **Versions:** semver. Published `v0.15.1` (2026-09-28), the last release. `0.16.0` was packed on 2026-10-06 (branch `chore/release-0.16.0`, [`0.16.0-changelog.md`](0.16.0-changelog.md)) and was never published. It will not be published.
- **Focus now:** none. Do not drive the packed app or cut a release for it.
- **Logs:**
  - Pack table in the current changelog's `## Pack + publish`; published rows in [`unreleased.md`](unreleased.md).
  - Changelogs: `0.15.x-changelog.md`, `0.16.0-changelog.md`.
  - Public notes: `docs/public/<v>-notes.md`.

## nultron-enterprise

**Identity:** same as [`nultron-personal`](#nultron-personal): name, logo, mascot, colours and type. Differences:

- The portal sign-in pages carry the Nultron logo (`apps/portal/assets/logo.png`) and the product name from portal locale `product`.
- The sender is `DEFAULT_SMTP_FROM` (`apps/portal/src/config.ts:100`).

**Release**

- **Type:** hosted multi-tenant web app: the Express host plus the built renderer, behind Caddy.
- **Company:** Nultron Enterprise customers, priced per user and contacted through DPS. Phase 0 pilot: 10 testers.
- **Codebase:** this repo, `main`.
- **Gateway:** Toko Token (pinned). Server mode adds BYOK keys for Toko Token, OpenAI, Anthropic, Google and OpenRouter, set per company or per person.
- **Services** (one compose stack, `webapp-deploy/compose.yml`):

  | Service | What it is |
  |---|---|
  | `app` | `ghcr.io/kyoo032/nultron-ent`, production dependencies only |
  | `proxy` | Caddy 2.11, TLS and `sign_in_filters`. Restart it together with `app`. |
  | `portal` | `ghcr.io/kyoo032/nultron-portal`, the sign-in. This bundle uses a username and password (`PORTAL_SIGNIN_MODE=password`). The e-mailed one-time code is the portal's own default. |
  | `portal-db` | Postgres 16 |
  | `portal-prepare` | one-shot migrations |

- **Live on the box (updated 2026-12-01):** `dpscloud.co.id`, `tokotokenai.com`, and `nultron-ai.xyz` are live static sites (with `/login` and `/app` on `nultron-ai.xyz` redirecting `302` → `https://app.nultron-ai.xyz`). `https://app.nultron-ai.xyz` + `https://portal.nultron-ai.xyz` replaced the retired 16-desk Caddy Basic Auth / PreviewGate preview on 2026-12-01 (`47b09970`, PR #302; old preview volumes kept stopped as cold reference copies; historical Basic Auth note in [SR-133](security-register.md#sr-133)). Company mailboxes moved to Lark; SES stays for sign-in codes and invites, which the portal sends only under `PORTAL_SIGNIN_MODE=code`. Runbook: `nultron-files/deploy/tencent/README.md`.
- **Where it runs (updated 2026-10-05):** Phase 0 is one Tencent Lighthouse box in Jakarta that will also host dpscloud.co.id (the parent site) and tokotokenai.com. Nultron goes on **nultron-ai.xyz**, with sign-in on **portal.nultron-ai.xyz**. **Never point api.tokotokenai.com at it.** Email is Tencent SES only, for sign-in codes and invites: "Nultron <no-reply@mail.dpscloud.co.id>", no mailboxes. Both go through the portal's one mailer (`apps/portal/src/main.ts:28`), which sends only under `PORTAL_SIGNIN_MODE=code`. Under the bundle's `password` default the mailer refuses every message (`apps/portal/src/mail/index.ts:18`, `apps/portal/src/config.ts:291-294`), so the portal would send nothing through SES. After a 1-month test, move to a bigger Tencent CVM by sharing a Lighthouse custom image to CVM (same region), restoring the newer data, and switching DNS. Multi-site build: branch `feat/multi-site-edge`. Guide: `nultron-files/deploy/hosting-guide.html`. Before that, Phase 0 was one Tencent Lighthouse box in Jakarta. Phase 1 is TKE; its manifests are in `webapp-deploy/k8s/`, not yet applied.
- **Ships by:** `node scripts/release-web.mjs --tag <tag> --sha <sha>`, with `--dry-run` first. It pushes both images, plus a deploy bundle to `Kyoo032/Nultron-Releases` (the release repo, renamed from `Kyoo032/Nultron` on 2026-10-15 and from `Kyoo032/NultronEnt` on 2026-10-14).
- **Tag:** `ent-YYYY.MM.DD`. Every deploy is logged by sha.
- **Current:** **Live in production on `43.165.195.135` at `c4e2167f` since 2026-12-06 11:16 UTC (PR #330, automated `Production rollout` run `47642592939` from verified preview `0312e292`; initial main-app cutover 2026-12-01 06:31 UTC at `47b09970`, PR #302).** Rizky (2026-11-30): this **is** the main Nultron app (no separate Personal app). Automated `Hosted deploy` preview and production rollouts are active via the Dell deploy runner (GitHub environments `preview`/`production` with `NULTRON_PREVIEW_ENABLED=true`, `NULTRON_PRODUCTION_ENABLED=true`, protected `main`). `https://app.nultron-ai.xyz` runs `nultron-web:c4e2167f` (`AGENTFORGE_SERVER=1`, `AGENTFORGE_VOICE=on`, `AGENTFORGE_CODE_RUNS=off`, `AGENTFORGE_GATEWAY_NAMES` for Pusat Token, SQLite migrations applied through `0034_audit_request_metadata.sql` including `0033_usage_spend_scope.sql` per-desk/key/org spend caps and owner-only Activity IP/UA metadata), `https://portal.nultron-ai.xyz` runs `nultron-portal:c4e2167f` (`PORTAL_SIGNIN_MODE=password`, RLS `portal_app_login`, SSO off, Postgres 16 on internal `portal-db` network with `env -i` healthcheck, Portal migrations through `0021_action_otps.sql` including `0020_totp.sql` TOTP MFA + recovery codes and action step-up proof with email/webhook/Telegram security notices), and `https://nultron-ai.xyz` stays the static marketing landing page with `302` redirects at `/login` and `/app` → `https://app.nultron-ai.xyz`. All 16 closed-beta accounts (`nultron`, `tester01`–`tester10`, `pusat01`–`pusat05`), data, and 3 Pusat Token endpoint keys are intact. Hourly encrypted backups are active (`nultron-backup.timer` with `env -i` `pg_dump` & private per-run `backup-meta.json`, local until D6 offsite bucket). Logged in [`web-pivot-2026-09-18.md`](web-pivot-2026-09-18.md#deploy-log) and [`webapp-deploy/DEPLOY-LOG.md`](../../webapp-deploy/DEPLOY-LOG.md).
- **Focus now:**
  1. Soak live production at `c4e2167f`: TOTP MFA enrollment + recovery codes, action step-up proof, per-desk/key/org spend caps, and owner-only Activity IP/UA metadata (`sudo /opt/nultron/portal.sh account list`).
  2. Wire offsite COS backup destination (D6) and review server cleanup approvals one-by-one (D7).
  3. Wire subscription/payment gating on `portal.nultron-ai.xyz` (billing webhook stays `404` at Caddy until wired).
- **Logs:**
  - [Deploy log](web-pivot-2026-09-18.md#deploy-log).
  - [`security-register.md`](security-register.md), the deploy gate.

## kemenkeu-ai

**Retired with the desktop app (2026-10-14).** Do not pack it. Its brand folder `apps/desktop/branding/kemenkeu/` is gitignored (`.gitignore:23`) and exists only on the operator's machine, so none of the files named below is in this repo.

**Identity**

| Element | Value | Files |
|---|---|---|
| Name | Kemenkeu AI | `apps/desktop/branding/kemenkeu/brand.json` |
| Logo | The Kemenkeu emblem: a blue pentagon, gold wings, rice and cotton, and the motto "Nagara Dana Rakça". It is a government emblem: use it unaltered. | `logo.svg` (vector master), `logo.png`, `icon.ico`, `splash.png` in `apps/desktop/branding/kemenkeu/` |
| Mascot | Nultron's, unchanged in the app | There is no flavor mascot |
| Wordmark | Plain product name. The gradient is for Nultron only (`apps/web/app/globals.css:191`). | |
| Type and app colours | Nultron's. A flavor swaps only the name, logo, splash and gateway. | |

| Colour (from `logo.svg`) | Hex | Role in the emblem |
|---|---|---|
| Emblem blue | `#275AB1` | the pentagon field |
| Gold | `#FAB20B` | wings, rice, pillar |
| Green | `#00A650` | the cotton |
| Outline black | `#231F20` | the border |

**Release**

- **Type:** Windows desktop flavor. Packed with `AGENTFORGE_BRAND=kemenkeu node apps/desktop/scripts/pack-brand.mjs`.
- **App id:** `id.go.kemenkeu.ai`. Installer: `Kemenkeu AI Setup <v>.exe`.
- **Gateway:** AIHub, `https://aihub.metranet.co.id/v1`. Metranet runs this gateway.
- **Services:** the installer only. There is no updater, because `updates` is not set.
- **Ships by:** a local pack on Rizky's machine. There is no public release repo.
- **Current:** retired. No pack was recorded.
- **Focus now:** none.

## aihub-metranet

**Retired with the desktop app (2026-10-14).** Do not pack it. Its brand folder `apps/desktop/branding/metranet/` is gitignored (`.gitignore:24`) and exists only on the operator's machine, so none of the files named below is in this repo.

**Identity**

| Element | Value | Files |
|---|---|---|
| Name | AIHub Metranet | `apps/desktop/branding/metranet/brand.json` |
| Logo | The Metranet logo: a red circle with a white wave "m", the "metranet" wordmark, and "by Telkom Indonesia" with the Telkom mark. Use it unaltered. | `logo.png` (the master). `logo.svg` wraps a raster image, so it is not a true vector. Also `icon.ico` and `splash.png`. |
| Mascot | Nultron's, unchanged in the app | There is no flavor mascot |
| Wordmark | Plain product name | |
| Type and app colours | Nultron's. The flavor swaps only the name, logo, splash and gateway. | |

| Colour (sampled from `logo.png`) | Hex | Role in the logo |
|---|---|---|
| Metranet red | `#E92214` | the circle |
| Wordmark dark | `#202020` | "metra" |
| Wordmark grey | `#808080` | "net" |

**Release**

- **Type:** Windows desktop flavor. Packed with `AGENTFORGE_BRAND=metranet node apps/desktop/scripts/pack-brand.mjs`.
- **App id:** `id.co.metranet.aihub`. Installer: `AIHub Metranet Setup <v>.exe`.
- **Company:** Metranet, a Telkom Indonesia company. It also operates the AIHub gateway that the Kemenkeu flavor uses.
- **Gateway:** AIHub, `https://aihub.metranet.co.id/v1`.
- **Services:** the installer only, with no updater.
- **Ships by:** a local pack on Rizky's machine. There is no public release repo.
- **Current:** retired. No pack was recorded.
- **Focus now:** none.

---

## Keeping this file true

- When you release or deploy a target, update its **Current** and **Focus now** lines in the same change.
- Add a target the day a new company or product is agreed, with its logo file and colours sampled from that file. Never add one in passing.
- When a brand asset moves, update its file path here in the same PR.
- When the "Which targets a change touches" table stops matching the code, fix the table in the same PR.
