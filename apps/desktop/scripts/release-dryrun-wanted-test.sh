#!/usr/bin/env bash
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
fail=0
ok() { echo "  ok   $1"; }
bad() { echo "  FAIL $1" >&2; fail=1; }
T="$(mktemp -d "${TMPDIR:-/tmp}/talos-dryrun-wanted-XXXXXX")"; trap 'rm -rf "$T"' EXIT
R="$T/r"; mkdir -p "$R/apps/desktop/scripts" "$R/apps/desktop/Sources"
cp "$HERE/release-dryrun-wanted.sh" "$R/apps/desktop/scripts/"
cd "$R" || exit 1
git init -q . && git config user.email t@example.com && git config user.name t
for f in apps/desktop/scripts/build-app.sh apps/desktop/scripts/other-test.sh apps/desktop/Sources/A.swift; do echo 0 > "$f"; done
git add -A && git commit -qm base && B="$(git rev-parse HEAD)"
W() { env -u TALOS_RELEASE_DRYRUN -u TALOS_DESKTOP_BASE -u TALOS_DESKTOP_FULL -u CI_NIGHTLY -u CI_RELEASE bash apps/desktop/scripts/release-dryrun-wanted.sh "$B" >/dev/null 2>&1; }
touch_commit() { echo "$RANDOM" >> "$1"; git add -A && git commit -qm c; }
git checkout -q -b b1; touch_commit apps/desktop/Sources/A.swift; touch_commit apps/desktop/scripts/other-test.sh
W; [ $? = 1 ] && ok "a Swift source and a test script do not ask for it (exit 1)" || bad "unrelated change asked for the dry run"
touch_commit apps/desktop/scripts/build-app.sh
W; [ $? = 0 ] && ok "build-app.sh asks for it" || bad "build-app.sh did not"
bash apps/desktop/scripts/release-dryrun-wanted.sh deadbeefdeadbeef >/dev/null 2>&1; [ $? = 0 ] && ok "a base git cannot resolve means run it (fails closed)" || bad "unknown base skipped the dry run"
# --steps (ci.sh's guard scripts and install tests), on main itself: the base comes from TALOS_DESKTOP_BASE (the last green desktop commit)
S() { env -u TALOS_RELEASE_DRYRUN -u TALOS_DESKTOP_BASE -u TALOS_DESKTOP_FULL -u CI_NIGHTLY -u CI_RELEASE "$@" bash apps/desktop/scripts/release-dryrun-wanted.sh --steps >/dev/null 2>&1; }
git checkout -q -B main "$B"; touch_commit apps/desktop/Sources/A.swift; touch_commit README.md
S TALOS_DESKTOP_BASE="$B"; [ $? = 1 ] && ok "--steps on main, unrelated change since the base: skip (exit 1)" || bad "--steps on main did not skip"
touch_commit apps/desktop/scripts/guards-test.sh
S TALOS_DESKTOP_BASE="$B"; [ $? = 0 ] && ok "--steps: a changed desktop script runs them" || bad "--steps skipped with a changed guard script"
[ $fail = 0 ] && echo "release-dryrun-wanted-test: all passed" || { echo "release-dryrun-wanted-test: FAILED" >&2; exit 1; }
