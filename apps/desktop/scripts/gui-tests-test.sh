#!/usr/bin/env bash
# Guard test for gui-tests.sh: a window-opening run that ends early, fails, or matches nothing must never read as a pass. Uses a
# fake runner in place of `swift test`, so it needs no window server.
set -uo pipefail
cd "$(dirname "$0")/.."
FAIL=0
ok() { echo "  ok   $1"; }
bad() { echo "  FAIL $1"; FAIL=1; }
T="$(mktemp -d)" || exit 1
# Give only the copy a tiny source tree. The real runner has no suite override.
mkdir -p "$T/scripts" "$T/Tests/TalosDesktopGuiTests" || exit 1
cp scripts/gui-tests.sh "$T/scripts/" || exit 1
printf '@Suite struct %s {}\n' FirstTests CompanionLiveGuiTests LastTests >"$T/Tests/TalosDesktopGuiTests/Fixture.swift"

mk() { printf '#!/bin/bash\n%s\n' "$2" >"$T/$1"; chmod +x "$T/$1"; }
# The package install is a stub that logs to $T/order (the fake runners log "suite" there too), so no run here touches pnpm.
mk install_ok 'echo install >>"'"$T"'/order"'
mk install_bad 'echo install >>"'"$T"'/order"; echo "ERR_PNPM_OUTDATED_LOCKFILE"; exit 1'
run() { : >"$T/order"; TALOS_GUI_INSTALL="${INSTALL:-$T/install_ok}" TALOS_GUI_TEST_RUNNER="$T/$1" bash "$T/scripts/gui-tests.sh" >"$T/out" 2>&1; }

mk good 'echo "✔ Test a() passed after 0.1 seconds."; echo "✔ Test run with 4 tests in 1 suite passed after 0.5 seconds."; exit 0'
mk early 'echo "◇ Test run started."; exit 0'
mk red 'echo "✘ Test run with 4 tests in 1 suite failed after 0.5 seconds with 1 issue."; exit 1'
mk redsummary 'echo "✘ Test run with 4 tests in 1 suite failed after 0.5 seconds with 1 issue."; exit 0'
mk none 'echo "✔ Test run with 0 tests in 0 suites passed after 0.0 seconds."; exit 0'
mk allskipped 'echo "➜ Test a() skipped."; echo "✔ Test run with 2 tests in 1 suite passed after 0.001 seconds."; exit 0'
mk only_one_bad 'case "$*" in *CompanionLiveGuiTests*) echo "◇ Test run started."; exit 0;; esac; echo "✔ Test a() passed after 0.1 seconds."; echo "✔ Test run with 1 test in 1 suite passed after 0.1 seconds."'
mk needs_env 'if [ "$TALOS_GUI_TESTS" != 1 ]; then echo "✘ gate off"; exit 1; fi; echo "✔ Test a() passed after 0.1 seconds."; echo "✔ Test run with 1 test in 1 suite passed after 0.1 seconds."'
mk redcomment 'echo "◇ Test run started."; echo "↳ Testing Library Version: 2403"; echo "↳ Target Platform: arm64e-apple-macos14.0"; echo "✘ Test a() recorded an issue at A.swift:9:5: Expectation failed: n == 4"; echo "↳ start_failed: the tmux socket was gone"; echo "✘ Test run with 1 test in 1 suite failed after 0.1 seconds with 1 issue."; exit 1'
mk redleak 'echo "✔ Test run with 1 test in 1 suite passed after 0.1 seconds."; echo "LEAK GUARD: the test run left process state changed: env TALOS_X added"; exit 1'
mk eater 'cat >/dev/null; echo "✔ Test a() passed after 0.1 seconds."; echo "✔ Test run with 1 test in 1 suite passed after 0.1 seconds."'

: >"$T/order"
for lang in C en_US.UTF-8; do
  LC_ALL="$lang" TALOS_GUI_INSTALL="$T/install_ok" bash scripts/gui-tests.sh --list >"$T/$lang" || bad "list failed under $lang"
done
[ ! -s "$T/order" ] && ok "--list installs nothing" || bad "--list ran the install"
cmp "$T/C" "$T/en_US.UTF-8" && [ "$(wc -l <"$T/C")" -ge 20 ] && grep -qx CrashAlertChainGuiTests "$T/C" &&
  grep -qx OwnerPressBlockTests "$T/C" && ! grep -qx FakeOwnWindow "$T/C" && ok "real suites match in both locales" || bad "wrong suite list"

TALOS_GUI_TEST_RUNNER= TALOS_GUI_INSTALL="$T/install_bad" bash "$T/scripts/gui-tests.sh" >"$T/out" 2>&1
[ $? = 2 ] && [ ! -s "$T/order" ] && ok "real runs refuse the fixture list" || bad "real runner accepted three suites"
run good && ok "control: a proper summary passes" || { bad "control: a proper summary failed"; cat "$T/out"; }
run early && bad "exit 0 with no summary counted as a pass" || { grep -q "never printed the run summary" "$T/out" && ok "exit 0 with no summary fails" || bad "failed for the wrong reason"; }
run red && bad "a red run counted as a pass" || ok "a red run fails"
# A red names the real error: the ↳ comment a test attaches to its expectation is kept, the run's header lines are not.
run redcomment
grep -q "↳ start_failed: the tmux socket was gone" "$T/out" && ok "a red keeps the test's own comment line" || { bad "a red dropped the test's comment line"; cat "$T/out"; }
grep -q "Testing Library" "$T/out" && bad "the run header's ↳ lines are shown as if they were errors" || ok "the run header's ↳ lines are left out"
run redleak
grep -q "LEAK GUARD: .*env TALOS_X added" "$T/out" && ok "a red from the leak guard shows its reason" || { bad "a leak-guard red dropped its reason line"; cat "$T/out"; }
run redsummary && bad "a failed summary with exit 0 counted as a pass" || ok "a failed summary fails even at exit 0"
run none && bad "a filter that matched no tests counted as a pass" || ok "an empty run fails"
run only_one_bad && bad "one suite ending early did not fail the whole run" || { grep -q "FAIL CompanionLiveGuiTests" "$T/out" && ok "one early-ending suite fails the run and is named" || bad "the early suite was not named"; }
run needs_env && ok "a run only passes with the GUI gate on" || bad "the gate is not set on the child process"
run allskipped && bad "a suite whose tests were all skipped counted as a pass" || { grep -q "every test was skipped" "$T/out" && ok "an all-skipped suite fails and says why" || bad "failed for the wrong reason"; }
# A runner that reads its stdin must not take the rest of the suite list with it: every listed suite is still run.
run eater && grep -q "gui-tests: 3 suites passed" "$T/out" && ok "a runner that reads stdin still runs all three suites" || bad "a runner that reads stdin cut the run short"
# Drift guard: every suite whose own @Suite attribute is gated on an env var (TALOS_IDLE_RECORD, ...) skips by design
# and must be in ENV_GATED, or a full run fails on it. Read from the Swift sources, so a new gated suite cannot be forgotten.
gated_in_sources="$(LC_ALL=C awk '/^extension [A-Za-z0-9_]+ *\{/ { inext = 1; next }
     /^\}/ { inext = 0 }
     /^@Suite/ { want = !inext; attr = "" }
     want { attr = attr $0 }
     want && match($0, /(struct|final class|class|enum) [A-Za-z0-9_]+/) {
       n = substr($0, RSTART, RLENGTH); sub(/^.* /, "", n); if (attr ~ /environment\["TALOS_/) print n; want = 0 }' Tests/TalosDesktopGuiTests/*.swift | sort -u)"
gated_in_script="$(grep '^ENV_GATED=' scripts/gui-tests.sh | sed -E 's/^[^"]*"//; s/"$//' | tr ' ' '\n' | grep . | sort -u)"
[ "$gated_in_sources" = "$gated_in_script" ] && ok "ENV_GATED is exactly the env-gated suites in the sources" || { bad "ENV_GATED drifted from the sources"; diff <(echo "$gated_in_script") <(echo "$gated_in_sources"); }
# The packages are installed first, once, before any suite runs (a fresh worktree has no node_modules); a failed install stops the run.
run good; [ "$(head -1 "$T/order")" = install ] && [ "$(grep -c '^install$' "$T/order")" = 1 ] && ok "the packages are installed first, once" || bad "install did not run first and once"
INSTALL="$T/install_bad" run good && bad "a failed install did not fail the run" || { grep -q "install failed" "$T/out" && [ "$(cat "$T/order")" = install ] && ok "a failed install fails the run before any suite" || bad "failed install: wrong message, or suites ran anyway"; }
rm -rf "$T"
[ "$FAIL" = 0 ] && echo "gui-tests-test: all ok" || { echo "gui-tests-test: FAILED"; exit 1; }
