# Dev and preview rules

`dev` replaced `tester/chat-first`. It is the integration branch and the only source for hosted previews. See [AGENTS.md](AGENTS.md) for the branch rules and the [release and sync map](docs/internal/maps/release-and-sync-lanes.md) for promotion and deploy checks.

- Cut topic branches from `origin/dev` and open their PRs against `dev`.
- The dedicated local preview worktree is `C:/Users/rizky/Documents/agentforge-chat`. It uses port `3200` and `.webdev-data-chat`. Keep topic test data and the `main` desk's data separate.
- Promote a verified preview with a PR from `dev` to `main`. Never push directly to `main` or run a production release from `dev`.
- Do not deploy previews until the private host and its separate storage and credentials are configured.
