#!/usr/bin/env bash
# Tests release-dryrun-wanted.sh in a throwaway git repo shaped like the checkout: a release script, the entitlements and the root
# package.json each ask for the dry run; a Swift source or a test script does not; no git history means run; the env switch forces it.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
fail=0
ok() { echo "  ok   $1"; }
bad() { echo "  FAIL $1" >&2; fail=1; }
T="$(mktemp -d "${TMPDIR:-/tmp}/talos-dryrun-wanted-XXXXXX")"; trap 'rm -rf "$T"' EXIT
R="$T/r"; mkdir -p "$R/apps/desktop/scripts" "$R/apps/desktop/Sources" "$R/apps/desktop/Resources"
cp "$HERE/release-dryrun-wanted.sh" "$R/apps/desktop/scripts/"
cd "$R" && git init -q . && git config user.email t@example.com && git config user.name t
for f in apps/desktop/scripts/build-app.sh apps/desktop/scripts/other-test.sh apps/desktop/Sources/A.swift apps/desktop/Resources/entitlements-bun.plist package.json; do echo 0 > "$f"; done
git add -A && git commit -qm base && B="$(git rev-parse HEAD)"
W() { env -u TALOS_RELEASE_DRYRUN -u TALOS_DESKTOP_BASE -u TALOS_DESKTOP_FULL -u CI_NIGHTLY -u CI_RELEASE bash apps/desktop/scripts/release-dryrun-wanted.sh "$B" >/dev/null 2>&1; }
touch_commit() { echo "$RANDOM" >> "$1"; git add -A && git commit -qm c; }
git checkout -q -b b1; touch_commit apps/desktop/Sources/A.swift; touch_commit apps/desktop/scripts/other-test.sh
W; [ $? = 1 ] && ok "a Swift source and a test script do not ask for it (exit 1)" || bad "unrelated change asked for the dry run"
touch_commit apps/desktop/scripts/build-app.sh
W; [ $? = 0 ] && ok "build-app.sh asks for it" || bad "build-app.sh did not"
git reset -q --hard "$B"; touch_commit apps/desktop/Resources/entitlements-bun.plist
W; [ $? = 0 ] && ok "an entitlements file asks for it" || bad "entitlements did not"
git reset -q --hard "$B"; touch_commit package.json
W; [ $? = 0 ] && ok "the root package.json (a version bump) asks for it" || bad "package.json did not"
git reset -q --hard "$B"; touch_commit apps/desktop/Sources/A.swift
TALOS_RELEASE_DRYRUN=1 bash apps/desktop/scripts/release-dryrun-wanted.sh "$B" >/dev/null 2>&1; [ $? = 0 ] && ok "TALOS_RELEASE_DRYRUN=1 forces it" || bad "env switch ignored"
bash apps/desktop/scripts/release-dryrun-wanted.sh deadbeefdeadbeef >/dev/null 2>&1; [ $? = 0 ] && ok "a base git cannot resolve means run it (fails closed)" || bad "unknown base skipped the dry run"
# --steps (ci.sh's guard scripts and install tests), on main itself: the base comes from TALOS_DESKTOP_BASE (the last green desktop commit)
S() { env -u TALOS_RELEASE_DRYRUN -u TALOS_DESKTOP_BASE -u TALOS_DESKTOP_FULL -u CI_NIGHTLY -u CI_RELEASE "$@" bash apps/desktop/scripts/release-dryrun-wanted.sh --steps >/dev/null 2>&1; }
git checkout -q -B main "$B"; touch_commit apps/desktop/Sources/A.swift; touch_commit README.md
S TALOS_DESKTOP_BASE="$B"; [ $? = 1 ] && ok "--steps on main, unrelated change since the base: skip (exit 1)" || bad "--steps on main did not skip"
touch_commit apps/desktop/scripts/guards-test.sh
S TALOS_DESKTOP_BASE="$B"; [ $? = 0 ] && ok "--steps: a changed desktop script runs them" || bad "--steps skipped with a changed guard script"
git reset -q --hard "$B"; touch_commit install.sh
S TALOS_DESKTOP_BASE="$B"; [ $? = 0 ] && ok "--steps: a changed install.sh runs them" || bad "--steps skipped with install.sh changed"
git reset -q --hard "$B"; touch_commit apps/desktop/scripts/build-app.sh
S TALOS_DESKTOP_BASE="$B"; [ $? = 0 ] && ok "--steps: a release script runs them" || bad "--steps skipped with a release script changed"
git reset -q --hard "$B"; touch_commit apps/desktop/Sources/A.swift
S; [ $? = 0 ] && ok "--steps on main with no base: run (cannot decide)" || bad "--steps skipped with no base on main"
git update-ref refs/remotes/origin/main "$B"   # an origin/main in reach: its merge-base would be a usable base, and --steps must not use it
S TALOS_DESKTOP_BASE=; [ $? = 0 ] && ok "--steps with an EMPTY base and an origin/main present: run (no merge-base fallback)" || bad "--steps fell back to the merge-base"
env -u TALOS_DESKTOP_BASE bash apps/desktop/scripts/release-dryrun-wanted.sh --steps >/dev/null 2>&1; [ $? = 0 ] && ok "--steps with the base unset and an origin/main present: run" || bad "--steps skipped with the base unset"
W; [ $? = 1 ] && ok "the dry-run question (no --steps) still uses the merge-base/argument" || bad "dry-run question changed"
for f in apps/desktop/Package.swift apps/desktop/Package.resolved scripts/ci-desktop-gate.sh scripts/version.mjs assets/brand/icon.png System/talos-rv kit/hooks/h.sh kit/install.sh apps/desktop/Resources/x.json; do
  git reset -q --hard "$B"; mkdir -p "$(dirname "$f")"; touch_commit "$f"
  S TALOS_DESKTOP_BASE="$B"; [ $? = 0 ] && ok "--steps: $f runs them" || bad "--steps skipped with $f changed"
done
S TALOS_DESKTOP_BASE=deadbeefdeadbeef; [ $? = 0 ] && ok "--steps with a base git cannot resolve: run" || bad "--steps skipped on an unknown base"
S TALOS_DESKTOP_BASE="$(git rev-parse HEAD)"; [ $? = 0 ] && ok "--steps with the base equal to HEAD: run" || bad "--steps skipped with an empty diff"
for v in CI_NIGHTLY=1 CI_RELEASE=1 TALOS_DESKTOP_FULL=1 TALOS_RELEASE_DRYRUN=1; do
  env -u TALOS_RELEASE_DRYRUN "$v" TALOS_DESKTOP_BASE="$B" bash apps/desktop/scripts/release-dryrun-wanted.sh --steps >/dev/null 2>&1; r1=$?
  env -u TALOS_RELEASE_DRYRUN "$v" bash apps/desktop/scripts/release-dryrun-wanted.sh "$B" >/dev/null 2>&1; r2=$?
  [ "$v" != TALOS_RELEASE_DRYRUN=1 ] || { env "$v" TALOS_DESKTOP_BASE="$B" bash apps/desktop/scripts/release-dryrun-wanted.sh --steps >/dev/null 2>&1; r1=$?; r2=0; }
  [ "$r1$r2" = 00 ] && ok "$v: everything runs" || bad "$v still skipped (steps=$r1 dryrun=$r2)"
done
[ $fail = 0 ] && echo "release-dryrun-wanted-test: all passed" || { echo "release-dryrun-wanted-test: FAILED" >&2; exit 1; }
