#!/usr/bin/env bash
# release-dryrun-wanted.sh [base]: must ci.sh run the release dry run (release-dryrun.sh, a universal build, about two to three minutes cold)?
#   exit 0  run it: TALOS_RELEASE_DRYRUN=1, or the change since the base (the argument, else the merge-base with origin/main) touches a
#           release script, the entitlements, the package manifest or the root version file; and also whenever git cannot say
#   exit 1  skip it: the change touches none of those
# The list: build-app.sh, release-app.sh, bundle-tools.sh, path-leak-check.sh, nested-code.sh, release-dryrun*.sh, Package.swift,
# Resources/entitlements*.plist, and the root package.json (a version bump is a cut).
# release-dryrun-wanted.sh --steps: the same question for the steps ci.sh may skip (the install scripts' tests, the universal build). Wanted
# too when ANYTHING under apps/desktop/scripts/ or apps/desktop/Resources/, Package.swift or Package.resolved, the install and version
# files, the kit, the brand assets, System/ or the desktop gate and ci-local changed (kept in the case below). Differences from the
# plain question: the base is TALOS_DESKTOP_BASE alone (the last green desktop commit, from ci-local); empty or unset means run, and
# the merge-base is never used, since on main it would hide a change. Both forms say run for CI_NIGHTLY=1, CI_RELEASE=1 and
# TALOS_DESKTOP_FULL=1 (ci-local sets the last for --full, the nightly and a release; its own export -n keeps the first two from ci.sh).
set -uo pipefail
cd "$(dirname "$0")/.."
case "${TALOS_RELEASE_DRYRUN:-0}" in 1|true|yes|on) exit 0 ;; esac
[ "${CI_NIGHTLY:-}" != 1 ] && [ "${CI_RELEASE:-}" != 1 ] && [ "${TALOS_DESKTOP_FULL:-0}" != 1 ] || exit 0
steps=0
if [ "${1:-}" = --steps ]; then steps=1; shift; fi
if [ "$steps" = 1 ]; then base="${TALOS_DESKTOP_BASE:-}"; [ -n "$base" ] || exit 0; else base="${1:-}"; fi
[ -n "$base" ] || base="$(git merge-base origin/main HEAD 2>/dev/null)" || exit 0
[ -n "$base" ] || exit 0
[ "$base" != "$(git rev-parse HEAD 2>/dev/null)" ] || exit 0   # already on main: nothing to diff, so the answer is run
files="$(git diff --name-only --no-renames "$base" HEAD 2>/dev/null)" || exit 0
while IFS= read -r f; do
  case "$f" in
    package.json|apps/desktop/Package.swift|apps/desktop/Resources/entitlements*.plist) exit 0 ;;
    apps/desktop/scripts/build-app.sh|apps/desktop/scripts/release-app.sh|apps/desktop/scripts/bundle-tools.sh|apps/desktop/scripts/path-leak-check.sh|apps/desktop/scripts/nested-code.sh|apps/desktop/scripts/release-dryrun*.sh) exit 0 ;;
  esac
  [ "$steps" = 0 ] || case "$f" in apps/desktop/scripts/* | apps/desktop/Resources/* | apps/desktop/Package.swift | apps/desktop/Package.resolved | install.sh | kit/* | assets/* | System/* | scripts/ci-desktop-gate.sh | scripts/version.mjs | scripts/ci-local.sh | scripts/ci-local/*) exit 0 ;; esac
done <<< "$files"
exit 1
