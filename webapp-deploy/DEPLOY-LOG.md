# Deploy log

Every hosted deploy appends a row. A deploy that is not in this table did not happen.

This table mirrors the deploy log in the decision record,
[`docs/internal/web-pivot-2026-09-18.md`](../docs/internal/web-pivot-2026-09-18.md).
Write the row in both places; the decision record is the one of record.

`sha` is the full commit sha the image was built from — `scripts/deploy.sh` prints it
and a ready-made row when the healthcheck goes green. Web deploys are not versioned;
`0.14.2x` belonged to desktop maintenance cuts only (the desktop app is retired).

| Date (UTC) | sha | env | who | notes |
|---|---|---|---|---|
| 2026-12-01 06:31 | `47b09970` (PR #302) | Tencent Lighthouse Jakarta (`43.165.195.135`, `/opt/nultron`, `app.nultron-ai.xyz` + `portal.nultron-ai.xyz`) | Rizky / Devin | Main hosted Nultron app cutover from 16 single-desk preview containers. Clean `git archive` images (`nultron-web:47b09970`, `nultron-portal:47b09970`), fresh `nultron-main-*` volumes, adopted live preview wrap key, all 16 accounts migrated with original bcrypt hashes (`must_change=false`, transparent scrypt upgrade), 3 Pusat Token keys piped via `--key-stdin` (`AGENTFORGE_GATEWAY_NAMES`), Option 1 `/login` & `/app` redirects on `nultron-ai.xyz`, fail2ban narrowed, hourly encrypted backups enabled (`nultron-backup.timer`), 16 old preview volumes stopped & preserved untouched as cold reference copies. |
| 2026-12-01 13:40 | `5c082a52dd286a94edaea00926f792ccfb66abe5` (`5c082a52`, PR #304 + PR #305) | Tencent Lighthouse Jakarta (`43.165.195.135`, `/opt/nultron`, `app.nultron-ai.xyz` + `portal.nultron-ai.xyz`) | Rizky | Audit E2E hardening (PR #304: SR-252..262, SQLite migration `0032_data_sources_org_scope.sql`, PII/CSRF/auth/allowlist/KB/preview-migration/backup hardening) + deployed dependency advisory fixes (PR #305: SR-263/SR-264 `cross-spawn` & `react-router`). Pre-deploy encrypted backup verified (`nultron-20261201T133423Z.tar.gz.enc`). Clean `git archive 5c082a52` images built (`nultron-web:5c082a52`, `nultron-portal:5c082a52`), `portal-db` healthcheck hardened with `env -i`, `backup-now.sh` updated (`env -i` `pg_dump`, dynamic image tag, private per-run `backup-meta.json`), rolled `/opt/nultron` cleanly (all services healthy, `portal-prepare` exit 0, `edge-proxy-1` untouched). Live HTTPS/OWASP/CSP probes green across `app`, `portal`, `nultron-ai.xyz`, `dpscloud.co.id`, `tokotokenai.com`, and `hypsme.nultron-ai.xyz`; 16/16 accounts intact (1 `scrypt`, 15 `legacy`), `0032` applied (`data_sources.organization_id` + index), read-only audit recorded 1 legacy `uploads/~local-owner/` message note & 0 misplaced `knowledge/` dirs, post-deploy backup verified (`nultron-20261201T134723Z.tar.gz.enc`, `tag=5c082a52`). D7 artifacts untouched. |
