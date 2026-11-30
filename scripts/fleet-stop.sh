#!/usr/bin/env bash
# Sets or clears a STOP that every landing machine's land broker (scripts/land-broker.sh) and gate-push.sh --stop-refs read.
#
#   scripts/fleet-stop.sh <name|all> "<reason>"     refs/fleet/stop/<name> (all = every landing, everywhere); replaces one already there
#   scripts/fleet-stop.sh --clear <name|all>        deletes it
#
# <name> is a branch name of scripts/fleet-names.sh. <reason> is one line of 1-100 printable ASCII; it is the commit's subject and
# its only file, reason. The ref is built the way scripts/pre-push.sh accepts it (parentless commit, one file, subject equal to the
# reason, personal-data clean) and pushed with a plain `git push` to origin: the hook checks it, and this never passes --no-verify.
# Run it in any checkout of the repository. Exit 0 pushed; 1 refused (by this script or the hook); 2 bad arguments.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/fleet-names.sh
. "$HERE/fleet-names.sh"
usage() { echo "usage: fleet-stop.sh <name|all> \"<reason>\" | --clear <name|all>" >&2; exit 2; }
if [ "${1:-}" = --clear ]; then
  [ $# -eq 2 ] || usage
  fleet_name_ok "$2" || { echo "fleet-stop: not a name: $2" >&2; exit 2; }
  # git itself calls the deletion of a ref that is not there a success: said here, so "cleared" is never a guess
  now="$(git ls-remote origin "refs/fleet/stop/$2")" || { echo "fleet-stop: cannot read origin" >&2; exit 1; }
  [ -n "$now" ] || { echo "fleet-stop: refs/fleet/stop/$2 is not set on origin: nothing to clear" >&2; exit 1; }
  git push -q origin ":refs/fleet/stop/$2" || { echo "fleet-stop: could not clear refs/fleet/stop/$2 (not there, or refused)" >&2; exit 1; }
  echo "fleet-stop: cleared refs/fleet/stop/$2"
  exit 0
fi
[ $# -eq 2 ] || usage
name="$1" reason="$2"
fleet_name_ok "$name" || { echo "fleet-stop: not a name: $name" >&2; exit 2; }
case "$reason" in '' | *$'\n'*) echo "fleet-stop: the reason is one non-empty line" >&2; exit 2 ;; esac
if printf '%s' "$reason" | LC_ALL=C grep -q '[^ -~]' || [ "${#reason}" -gt 100 ]; then
  echo "fleet-stop: the reason is printable ASCII, 100 characters at most" >&2
  exit 2
fi
blob="$(printf '%s\n' "$reason" | git hash-object -w --stdin)" || exit 1
tree="$(printf '100644 blob %s\treason\n' "$blob" | git mktree)" || exit 1
commit="$(GIT_AUTHOR_NAME=fleet GIT_AUTHOR_EMAIL=fleet@example.com GIT_COMMITTER_NAME=fleet GIT_COMMITTER_EMAIL=fleet@example.com \
  git commit-tree "$tree" -m "$reason")" || exit 1
git push --force -q origin "$commit:refs/fleet/stop/$name" || { echo "fleet-stop: the push was refused (above)" >&2; exit 1; }
echo "fleet-stop: set refs/fleet/stop/$name"
