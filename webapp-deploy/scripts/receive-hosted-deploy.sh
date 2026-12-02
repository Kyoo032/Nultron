#!/usr/bin/env bash
set -euo pipefail
umask 077

fail() {
  printf 'nultron-deploy: %s\n' "$1" >&2
  exit 1
}

# Only these fixed arguments come from the account's forced-command configuration.
[[ $# == 3 ]] || fail 'receiver not configured'
case "$1" in
  preview) branch=dev ;;
  production) branch=main ;;
  *) fail 'receiver target not configured' ;;
esac
config="$2"
state="$3"
request_pattern="^nultron-deploy ${branch} ([0-9a-f]{40})$"
[[ "${SSH_ORIGINAL_COMMAND:-}" =~ $request_pattern ]] || fail 'request does not match the assigned branch and commit format'
sha="${BASH_REMATCH[1]}"
[[ "$config" == /* && "$state" == /* && -d "$config" && -d "$state/source" ]] || fail 'receiver paths not configured'

hooks=(rollout verify)
if [[ "$branch" == main ]]; then hooks=(backup "${hooks[@]}"); fi
for hook in "${hooks[@]}"; do
  [[ -f "$config/$hook" && -x "$config/$hook" ]] || fail "missing $hook hook"
done

exec 9>"$state/rollout.lock"
flock --exclusive --timeout 300 9 || fail 'timed out waiting for another rollout'
log="$(mktemp "$state/rollout.${sha}.XXXXXXXX.log")"
ref="refs/remotes/origin/$branch"
check_tip() {
  git -C "$state/source" fetch --no-tags --no-recurse-submodules origin "+refs/heads/$branch:$ref" >>"$log" 2>&1 ||
    fail 'could not fetch the assigned branch'
  local tip
  tip="$(git -C "$state/source" rev-parse --verify "${ref}^{commit}" 2>>"$log")" || fail 'could not verify branch tip'
  [[ "$tip" == "$sha" ]] || fail 'commit is not at the tip of the assigned branch'
}
run_hook() {
  "$config/$1" "$branch" "$sha" "$state/source" >>"$log" 2>&1 9>&- || fail "$1 failed; inspect the server rollout log"
}

check_tip
if [[ "$branch" == main ]]; then
  run_hook backup
  check_tip
fi
run_hook rollout
run_hook verify
printf 'nultron-deploy: verified %s %s\n' "$branch" "$sha"
