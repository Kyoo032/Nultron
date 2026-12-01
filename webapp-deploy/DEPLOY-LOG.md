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
