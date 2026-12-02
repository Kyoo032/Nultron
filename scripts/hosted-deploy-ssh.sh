#!/usr/bin/env bash
set -euo pipefail

branch="${1:-}"
sha="${2:-}"
if [[ $# != 2 || ! "$branch" =~ ^(dev|main)$ || ! "$sha" =~ ^[0-9a-f]{40}$ ]]; then
  echo 'Deploy refused: expected dev or main and a full commit SHA.' >&2
  exit 2
fi
if [[ ! "${DEPLOY_HOST:-}" =~ ^[A-Za-z0-9][A-Za-z0-9.-]*$ || ! "${DEPLOY_USER:-}" =~ ^[A-Za-z_][A-Za-z0-9_-]*$ ]]; then
  echo 'Deploy refused: environment host and user are not configured.' >&2
  exit 2
fi
if [[ -z "${DEPLOY_SSH_KEY:-}" || -z "${DEPLOY_KNOWN_HOSTS:-}" ]]; then
  echo 'Deploy refused: environment SSH credentials are not configured.' >&2
  exit 2
fi

umask 077
work="$(mktemp -d)"
trap 'rm -f -- "$work/key" "$work/known_hosts" "$work/receipt"; rmdir -- "$work"' EXIT
printf '%s\n' "$DEPLOY_SSH_KEY" > "$work/key"
printf '%s\n' "$DEPLOY_KNOWN_HOSTS" > "$work/known_hosts"
unset DEPLOY_SSH_KEY DEPLOY_KNOWN_HOSTS

ssh -F /dev/null -T -o BatchMode=yes -o IdentitiesOnly=yes -o ConnectTimeout=15 \
  -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=$work/known_hosts" -o GlobalKnownHostsFile=/dev/null \
  -i "$work/key" "${DEPLOY_USER}@${DEPLOY_HOST}" nultron-deploy "$branch" "$sha" > "$work/receipt"
if ! grep -Fxq "nultron-deploy: verified $branch $sha" "$work/receipt"; then
  echo 'Deploy failed: host did not confirm backup and health checks for the requested commit.' >&2
  exit 1
fi
printf 'Verified hosted rollout of %s at %s\n' "$branch" "$sha"
