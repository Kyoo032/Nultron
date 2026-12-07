<div align="center">
  <a href="https://nultron-ai.xyz"><img src="docs/assets/readme-hero.svg" alt="Nultron" width="880" /></a>
</div>

# Nultron

**Coming soon.** Nultron is a web workspace for running a one-person company. Start with a conversation, then use built-in tools to research a question, analyze a spreadsheet, write a document, or create media. Keep the work and its outputs in one desk.

## What you can do

| Your work | What you can make |
|---|---|
| Chat and voice | Talk through a decision and ask specialist agents to help. |
| Documents and presentations | Draft a Word document or build a PowerPoint deck you can export. |
| Research and markets | Collect sources and turn your findings into a brief. |
| Finance and data | Analyze tables, review calculated figures, and export reports. |
| Legal and meetings | Review a document or turn a recording into a transcript and minutes. |
| Images, video, music, and editing | Generate media and export edited video. |
| Education | Build study materials and work through a topic with a learning coach. |

The interface is available in English and Indonesian. You can also build a knowledge base from your own files or search supported services through read-only connectors.

## Access and installation

**Hosted access.** Nultron runs in your browser. There is no desktop app to install. Visit the [Nultron website](https://nultron-ai.xyz) for availability.

**Enterprise installation.** If your organization has received a deployment bundle, follow its `DEPLOY.md` to install Nultron with Docker Compose. Use the pinned app and portal images supplied in that bundle. Contact your Nultron representative for installation access or support.

## Security and privacy

- Hosted connections use HTTPS.
- Stored chat messages, settings, and knowledge records are encrypted at rest.
- Sign-in supports TOTP authenticator multi-factor authentication with recovery codes, plus fresh step-up verification for sensitive key and account actions.
- Personal identifiers are masked before any text leaves the server for a model.
- Backup archives are encrypted before they leave the server.
- Documents are processed without sending them to a hosted OCR service.
- Connected services such as Gmail and Google Drive are read-only inside Nultron.

## License

Copyright 2026 Muhammad Rizky Rahmatullah. Licensed under the [Apache License 2.0](LICENSE).
