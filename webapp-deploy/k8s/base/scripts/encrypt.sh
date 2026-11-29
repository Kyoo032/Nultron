#!/bin/sh
# Step 2 of the backup CronJob: archive /data (plus the snapshot from step 1) and encrypt it BEFORE it
# is written anywhere, using authenticated AES-256-GCM encryption via aead-crypt.mjs (SR-171,
# security spec S6), matching webapp-deploy/scripts/backup.sh:
#   tar -czf - | node aead-crypt.mjs encrypt --out "$OUT"
#
# The data volume is mounted read-only here; the snapshot comes from the emptyDir /stage.
set -eu

OUT_DIR="${BACKUP_OUT_DIR:-/backups}"
STAMP="$(date -u '+%Y%m%dT%H%M%SZ')"
OUT="$OUT_DIR/nultron-data-$STAMP.tar.gz.enc"

if [ -z "${BACKUP_KEY:-}" ]; then
	echo "error: BACKUP_KEY is empty. An unencrypted backup is a spec S6 violation." >&2
	exit 1
fi

command -v node >/dev/null 2>&1 || {
	echo "error: node is not installed in this container" >&2
	exit 1
}

AEAD_CRYPT=""
for candidate in \
	"${AEAD_CRYPT_SCRIPT:-}" \
	"$(dirname "$0")/aead-crypt.mjs" \
	"$(dirname "$0")/../../../scripts/aead-crypt.mjs" \
	"/app/webapp-deploy/scripts/aead-crypt.mjs"; do
	if [ -n "$candidate" ] && [ -f "$candidate" ]; then
		AEAD_CRYPT="$candidate"
		break
	fi
done
if [ -z "$AEAD_CRYPT" ]; then
	echo "error: aead-crypt.mjs not found" >&2
	exit 1
fi

umask 077
# In Kubernetes this container runs with readOnlyRootFilesystem: true; $OUT_DIR (/backups) is the
# writable mount, so keep the small exit-status marker and verify scratch file there and clean both
# up on exit.
TAR_RC="$OUT_DIR/.tar-rc.$$"
VERIFY_TMP="$OUT_DIR/.verify-$$.tar.gz"
trap 'rm -f "$TAR_RC" "$VERIFY_TMP"' EXIT

echo "==> archiving /data (minus components/, logs/, the live sqlite files) and encrypting -> $OUT"
# The live agentforge.sqlite and its -wal/-shm are left out: the consistent copy in
# .backup-staging replaces them, and a half-written WAL beside a snapshot is what restore.sh avoids.
# Only the .backup-staging folder is taken from /stage, so the archive carries one `./` entry, not two:
# restore.sh extracts as root, and a second `./` would stamp the staging directory's mode onto /data.
# sh has no pipefail: record tar's real exit code beside the stream so a tar that fails mid-stream
# never emits a silently truncated encrypted archive (DFIND-203).
ENC_OK=1
{
	_rc=0
	tar -czf - \
		--exclude=./components --exclude=./logs --exclude=./.master-key \
		--exclude=./agentforge.sqlite --exclude=./agentforge.sqlite-wal --exclude=./agentforge.sqlite-shm \
		-C /data . \
		-C /stage .backup-staging || _rc=$?
	printf '%s\n' "$_rc" > "$TAR_RC"
} | node "$AEAD_CRYPT" encrypt --out "$OUT" || ENC_OK=""
TAR_STATUS="$(cat "$TAR_RC" 2>/dev/null || true)"
rm -f "$TAR_RC"

if [ -z "$ENC_OK" ] || [ "$TAR_STATUS" != "0" ]; then
	echo "error: archiving or encryption failed (tar exit=${TAR_STATUS:-unknown})" >&2
	rm -f "$OUT"
	exit 1
fi

[ -s "$OUT" ] || {
	echo "error: the encrypted archive is empty" >&2
	rm -f "$OUT"
	exit 1
}

# A backup nobody can open is not a backup: decrypt to a temp file first so AEAD verification runs
# to the final chunk before tar lists the archive (DFIND-204).
echo "==> verifying (decrypt + list)"
if ! node "$AEAD_CRYPT" decrypt --in "$OUT" --out "$VERIFY_TMP"; then
	echo "error: the encrypted archive did not decrypt cleanly" >&2
	rm -f "$VERIFY_TMP" "$OUT"
	exit 1
fi
if ! tar -tzf "$VERIFY_TMP" >/dev/null; then
	echo "error: the encrypted archive did not untar cleanly" >&2
	rm -f "$VERIFY_TMP" "$OUT"
	exit 1
fi
rm -f "$VERIFY_TMP"

RETAIN="${BACKUP_RETAIN_DAYS:-7}"
find "$OUT_DIR" -maxdepth 1 -name 'nultron-data-*.tar.gz.enc' -mtime "+$RETAIN" -delete 2>/dev/null || true

ls -l "$OUT"
echo "note: this archive stays on the backups volume. Shipping it to object storage (COS) is not done here:"
echo "      neither image carries coscli. A backup on the same cluster is not a backup against losing it."
