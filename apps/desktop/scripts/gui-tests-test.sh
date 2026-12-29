#!/usr/bin/env bash
# A GUI suite that stops early must fail the run.
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1
FAIL=0
ok() { echo "  ok   $1"; }
bad() { echo "  FAIL $1"; FAIL=1; }
T="$(mktemp -d)" || exit 1
# Give only the copy a tiny source tree. The real runner has no suite override.
mkdir -p "$T/scripts" "$T/Tests/TalosDesktopGuiTests" || exit 1
cp scripts/gui-tests.sh "$T/scripts/" || exit 1
printf '@Suite struct %s {}\n' FirstTests CompanionLiveGuiTests LastTests >"$T/Tests/TalosDesktopGuiTests/Fixture.swift"

mk() { printf '#!/bin/bash\n%s\n' "$2" >"$T/$1"; chmod +x "$T/$1"; }
mk install_ok 'exit 0'
run() { TALOS_GUI_INSTALL="$T/install_ok" TALOS_GUI_TEST_RUNNER="$T/$1" bash "$T/scripts/gui-tests.sh" >"$T/out" 2>&1; }

mk good 'echo "✔ Test a() passed after 0.1 seconds."; echo "✔ Test run with 4 tests in 1 suite passed after 0.5 seconds."; exit 0'
mk only_one_bad 'case "$*" in *CompanionLiveGuiTests*) echo "◇ Test run started."; exit 0;; esac; echo "✔ Test a() passed after 0.1 seconds."; echo "✔ Test run with 1 test in 1 suite passed after 0.1 seconds."'
run good || bad "a complete run was rejected"
if run only_one_bad; then bad "a suite that stopped early passed"; fi
rm -rf "$T"
exit "$FAIL"
