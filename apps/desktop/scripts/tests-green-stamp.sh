#!/usr/bin/env bash
# tests-green-stamp.sh: prints one hash for what a green test.sh run proves: the commit, every change to it (tracked edits and the
# untracked files git does not ignore) and the canary flag. ci.sh exports it after its own green run, and guards-test.sh reuses that
# run only when it prints the same hash, so the suite is not run twice for one tree. Outside a git checkout it prints nothing and
# exits 1: no stamp, no reuse.
set -euo pipefail
cd "$(dirname "$0")/../../.."
head="$(git rev-parse HEAD 2>/dev/null)" || exit 1
# SHA-256 of stdin or of files, one "hash  name" line each: shasum on a Mac, and where Linux has it (Arch keeps it in core_perl,
# off the usual PATH); sha256sum otherwise, which prints the same lines
if command -v shasum >/dev/null 2>&1; then sha256() { shasum -a 256 "$@"; }
elif [ -x /usr/bin/core_perl/shasum ]; then sha256() { /usr/bin/core_perl/shasum -a 256 "$@"; }
elif command -v sha256sum >/dev/null 2>&1; then sha256() { sha256sum "$@"; }
else exit 1
fi
export -f sha256
{
  echo "$head"
  git diff HEAD --binary
  git ls-files -o --exclude-standard -z | xargs -0 bash -c 'sha256 "$@"' _ --
  echo "canary=${TALOS_CANARY_FAIL:-0}"
} | sha256 | cut -d' ' -f1
