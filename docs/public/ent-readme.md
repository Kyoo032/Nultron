# Nultron Enterprise

> Nultron Enterprise is the hosted, multi-user edition of **Nultron**. Your team signs in from a browser, and there is nothing to install.

This repository holds the release notes and the deploy bundle for each Enterprise release. It contains no source code. The desktop app for Windows and macOS is retired. Its old releases are in [Kyoo032/Nultron-Desktop](https://github.com/Kyoo032/Nultron-Desktop), which is archived.

## What it is

Nultron is an AI workspace where each kind of work has its own screen in one app: chat, documents, research, finance, data, markets, legal review, meeting minutes, images, video, music, video editing and presentations. Each screen has its own instructions, tools and checks, and gives you a file you can keep. Nultron Enterprise runs that same workspace on a server for your whole organisation. Every person gets their own desks, and your organisation's data stays on the organisation's server.

| Mode | You give it | You get back |
|---|---|---|
| **Chat** | A question or a task | An answer. Web search, a calculator and your Knowledge Base are available as tools, and what it looked up is folded under **Thinking** |
| **Documents** | A prompt, optionally with source material | A structured document, downloadable as `.docx` |
| **Research** | A question | A sourced dossier with every claim linked to its source. Download it as Markdown, or turn it into a document or a presentation |
| **Finance** | Line items, typed or imported from `.xlsx` / `.csv` | A brief, ratios, a budget, a cash-flow view, or an investment appraisal. Figures are calculated by the app itself, not by the model. Export to `.xlsx`, `.pptx` or `.docx` |
| **Data** | A CSV, TSV or Excel file | An analysis with tables and charts. Every finding shows the query that produced it |
| **Market** | A watchlist of up to 15 tickers | A briefing from one of eleven market specialists, from Indonesian stocks to crypto, calculated by the app and carrying a not-financial-advice notice |
| **Legal** | `.docx` contracts for a matter | An issues memo, a tracked-changes redline, a deviation report and a red-flag list, checked against a clause playbook |
| **Meeting** | A recording, a live recording from the browser, or a transcript | A transcript and structured minutes (attendees, decisions, action items, risks, open questions) |
| **Images / Videos / Music** | A prompt | Generated images, clips and songs in a shared gallery |
| **Edit** | Clips and images | A timeline video editor with an assistant, and an approval step before export |
| **Presentation** | A prompt, optionally with source material | A slide outline, downloadable as `.pptx` |
| **Education** | A lesson topic or source material | A lesson deck, an exam built from your Knowledge Base, local page reading, and a presenter plan |

Alongside the modes, every desk has a Knowledge Base, unified Agents (`/agents`) alongside workspace presets (Legal, Marketing, Students), Telegram Channels, Usage, and Settings. The whole app, and everything it writes, is available in English and Bahasa Indonesia.

## Signing in

- **Password or one-time code.** The deploy bundle signs people in with a username and password (`PORTAL_SIGNIN_MODE=password`, the bundle default). Alternatively, the portal's own default sends a one-time code to the person's work email (`code` mode). Optional OIDC SSO can be wired to your organisation's identity provider.
- **Two-factor authentication.** TOTP is opt-in by default (`PORTAL_TOTP_REQUIRED=off`) and can be configured for `owners` or `administrators`; once an account is enrolled, sign-in always requires its authenticator code, with single-use recovery codes as a backup. Sensitive key and account actions additionally ask for fresh step-up verification — a recent sign-in alone is not enough.
- **Your organisation manages access.** Seats, plans and access are managed centrally. When a sign-in is refused, the app shows the reason in plain words, such as *all seats are taken*.
- **A gateway key still works.** Pasting a Toko Token gateway key from [api.tokotokenai.com](https://api.tokotokenai.com) runs the models directly. Optional multi-provider keys (BYOK) can be set per company or per person on the server, and an operator-assigned gateway endpoint can use a self-service per-user key without sharing it across the organisation.

## Security

- **Traffic is encrypted.** It is served over HTTPS only (TLS), behind a reverse proxy that obtains and renews its own certificate.
- **Secrets are encrypted at rest.** Settings, sessions, message bodies, tool inputs and outputs, and Knowledge vector bodies and graph labels are sealed with AES-256-GCM under a server key that comes from the environment. They never reach the browser.
- **Personal details are masked before a request leaves the server.** Email addresses, phone numbers, card and account numbers, names, and Indonesian identifiers (NIK and NPWP) are masked before any text is sent to a model — while financial figures are preserved exactly.
- **Documents are read on the server, in isolation.** Extraction runs locally in isolated parser processes. There is no cloud OCR.
- **External connectors are read-only.** Gmail, Google Drive, OneDrive and Notion connectors can read but never write, delete or mutate.
- **Spend is capped independently.** Organisation, desk and key spend limits are enforced separately in UTC day/month windows, with hourly spike notices to the owner.
- **The owner can audit.** An owner-only Activity log records sensitive changes, and security notices can be delivered by email, webhook or Telegram.
- **Prompts are not logged.** Message bodies, tool results, thread titles, and Knowledge vector bodies are encrypted at rest with AES-256-GCM; Knowledge full-text search index chunks store pattern-masked searchable text, and SQLite runs with `secure_delete` and FTS5 `secure-delete` so deleted text is cleared on checkpoint.
- **Backups are encrypted.** Backup archives are AEAD-encrypted (`NAEAD001`, AES-256-GCM) before they leave the server.

## Get access

Nultron Enterprise is priced per user. To set up your organisation, contact DPS. Your team receives its sign-in details during onboarding.

## Deploying a release (operators)

Each release on `main` contains:

| File | What it is |
|---|---|
| `compose.yml` | The app, a Caddy reverse proxy, and the sign-in portal with its Postgres database, with both container images pinned to this release |
| `.env.example` | Every variable the app refuses to start without |
| `portal.env.example` | Every variable the sign-in portal reads, including the signing key, database passwords and sign-in mode |
| `DEPLOY.md` | The deploy, upgrade and rollback steps for this release |
| `Caddyfile` | The HTTPS reverse-proxy configuration |
| `sites/` | The optional company-site placeholders and the proxy's switch script for hosting static sites on the same server |

In short:

1. Sign in to the container registry you were given access to.
2. Copy `.env.example` to `.env` and fill it in. Keep `.env` out of version control.
3. Point your domain's DNS at the server and open ports 80 and 443.
4. Run `docker compose pull && docker compose up -d`.
5. Wait until `docker compose ps` shows the app as `healthy`, then open your domain.

Back up the data volume before every upgrade, because the database only migrates forward. To roll back, deploy the previous release's bundle and restore that backup. `DEPLOY.md` in each release has the exact steps.

## Releases

Each update is published as a [GitHub Release](https://github.com/Kyoo032/Nultron-Releases/releases), with release notes and the image it pins. Organisations hosted by DPS receive updates automatically.

No release has been published yet.

## Feedback

You can raise questions about a release on the [issues page](https://github.com/Kyoo032/Nultron-Releases/issues). For access, accounts or billing, contact DPS.

---

Nultron is a trademark of Muhammad Rizky Rahmatullah. Copyright 2026 Muhammad Rizky Rahmatullah. Licensed under the [Apache License 2.0](LICENSE).
