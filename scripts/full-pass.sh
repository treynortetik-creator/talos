#!/usr/bin/env bash
# The one full pass of a release commit, run by hand before the push: every job and step of the release run, on this Mac, with the
# release runner's settings, posting nothing. Each green job leaves a record that the release run and the push gate take in place
# of running it again (scripts/ci-local/record.sh; docs/CI-LOCAL.md, "One full pass"). Run it from a checkout of that commit:
#   scripts/full-pass.sh <sha> [ci-local.sh options, such as --jobs check]
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# A shell's variables change what tests do, unseen by any record (UPDATE_GOLDEN=1 rewrites a golden file; PYTHONPATH, DEVELOPER_DIR,
# GIT_*), so the pass starts from an empty environment and takes only what the runner's service has too:
#   HOME USER LOGNAME SHELL  who runs it (git's and gh's settings, the caches)
#   PATH                     the tools (each one's version is recorded and compared)
#   TMPDIR                   the per-user temp folder launchd gives a service
#   LANG LC_*                the locale
#   SSH_AUTH_SOCK            launchd's ssh agent, for the fetch
#   TALOS_CI_CACHE           where the records go, when not the default
# NYX_TEST_ADMIN_URL is not taken, so nyx gets no record and the release run runs it.
if [ "${1:-}" != --clean ]; then
  keep=()
  for v in HOME USER LOGNAME SHELL PATH TMPDIR LANG SSH_AUTH_SOCK TALOS_CI_CACHE $(compgen -e | grep '^LC_'); do
    [ -z "${!v+x}" ] || keep+=("$v=${!v}")
  done
  exec env -i "${keep[@]}" "$BASH" "$HERE/full-pass.sh" --clean "$@"
fi
shift
[ $# -ge 1 ] || { echo "usage: scripts/full-pass.sh <sha> [ci-local.sh options]" >&2; exit 64; }
sha="$1"
shift
# shellcheck source=scripts/ci-runner.sh
. "$HERE/ci-runner.sh" # its settings only (sourced, it runs nothing)
while IFS= read -r line; do [ -z "$line" ] || export "${line?}"; done <<<"$(ci_size_env)" # as the workflow's size step does
cache="$(ci_cache_dir)" && mkdir -p "$cache/wt" || exit 1
export CI=true CI_RELEASE=1 CI_FULL_PASS=1 CI_STATUS_WHERE=ci-runner
GITHUB_REPOSITORY="${GITHUB_REPOSITORY:-}" ci_exec_local "$cache" "$HERE/ci-local.sh" --ref "$sha" --full --no-status "$@"
