#!/usr/bin/env bash
# ci-desktop-gate.sh <base> <head>: must the desktop job run?
#   exit 0  the change touches something the desktop build or its CI reads: run it
#   exit 1  no such change: the job may be skipped (the ONLY value that allows a skip)
#   exit 2  error (no base, unknown commit, git failure): the caller must run the job, never skip it
# ci-desktop-gate.sh --match: reads file paths on stdin, one a line, and prints those on the list below (exit 0, also when none
# is). scripts/gate.sh (through gate/plan.sh) and gate/swift-race.sh ask this, so CI and the gate read one list.
# Watched: apps/desktop/, the native bridge schema and its fixture script, the files outside apps/desktop that the Swift Core
# tests open by name (the protocol fixtures and sources they compare against, a few bridge and web files, the kit files, the
# root installer, this repository's Claude settings), the brand icon, package.json (version), scripts/version.mjs, and the gate
# and ci-local.sh themselves, with the parts it sources (scripts/ci-local/, where job_desktop is) (a PR editing the gate
# must not skip its own check). A Core test that opens a new file outside apps/desktop adds it here. Not listed: the source
# folders a Core test only walks to check that a word or a listener is absent (apps/web/src, apps/bridge/src, apps/relay,
# plugins, kit, packages): they would make nearly every change a desktop one.
# An entry ending in / is a folder; any other is one file.
# Uses `git diff --quiet -- <pathspecs>`: no output parsing (so no quoting problems with odd file names) and no pipe
# (so no SIGPIPE on a big diff). --no-renames counts both sides of a rename.
set -uo pipefail
paths=(
  apps/desktop/ packages/protocol/src/native.ts scripts/native-fixtures.ts assets/brand/talos-icon-1024.png
  apps/bridge/src/claude-env.ts apps/bridge/test/fixtures/agent-instructions/worker.txt
  package.json scripts/version.mjs scripts/ci-desktop-gate.sh scripts/ci-local.sh scripts/ci-local/
  # read by the Swift Core tests
  packages/protocol/fixtures/
  packages/protocol/src/dialog-files.ts packages/protocol/src/main-restart.ts packages/protocol/src/pgp-words.ts
  packages/protocol/src/release-manifest.ts packages/protocol/src/run.ts packages/protocol/src/supervisor.ts
  packages/protocol/src/thread-sessions.ts packages/protocol/src/workers-unreadable.ts packages/protocol/src/session.ts
  apps/bridge/src/apps/direct-oauth.ts apps/bridge/src/pane-run.ts apps/bridge/src/worker/handoff.ts
  apps/web/src/lib/keymap.ts
  kit/.claude/ kit/hooks/ kit/templates/lead/ kit/scripts/frontmatter-cases.json kit/install.sh install.sh
  .claude/settings.json
)
if [ "${1:-}" = --match ]; then
  PATHS="${paths[*]}" awk 'BEGIN { n = split(ENVIRON["PATHS"], p, " ") }
    { for (i = 1; i <= n; i++) if (p[i] ~ /\/$/ ? index($0, p[i]) == 1 : $0 == p[i]) { print; break } }'
  exit
fi
base="${1:-}" head="${2:-HEAD}"
[ -n "$base" ] || exit 2
git diff --quiet --no-renames "$base" "$head" -- "${paths[@]}"
case $? in
  0) exit 1 ;;  # identical: skip allowed
  1) exit 0 ;;  # differs: run
  *) exit 2 ;;
esac
