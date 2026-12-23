#!/usr/bin/env bash
# test-dream.sh -- the nightly dream cycle (scripts/dream/*). Runs the unittest suite against a FAKE agent folder in
# a temp dir (the test copies scripts/dream into it), with a throwaway HOME and XDG dirs. Never touches the real wiki,
# ~/.config, ~/.local, launchd or the network. Final line: "dream: PASS n FAIL m"; nonzero exit on any failure.
export PYTHONDONTWRITEBYTECODE=1
set -uo pipefail
KIT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$KIT/scripts/_test-env.sh"
T="$(mktemp -d)" || exit 2
case "$T" in /*/*) ;; *) echo "suspicious temp dir '$T'" >&2; exit 2 ;; esac
trap 'rm -rf "$T"' EXIT
export HOME="$T/home" XDG_CONFIG_HOME="$T/cfg" XDG_STATE_HOME="$T/state" XDG_DATA_HOME="$T/data" TMPDIR="$T"
talos_test_sandbox "$T"
mkdir -p "$HOME" "$XDG_CONFIG_HOME" "$XDG_STATE_HOME" "$XDG_DATA_HOME"
unset TALOS_UNATTENDED CHRONOS_RUN

LOG="$T/unittest.log"
python3 -W ignore "$KIT/scripts/dream/tests/test_dream.py" >"$LOG" 2>&1
RC=$?
LOG2="$T/unittest-checks.log"
python3 -W ignore "$KIT/scripts/dream/tests/test_dream_checks.py" >"$LOG2" 2>&1
RC2=$?
cat "$LOG2" >>"$LOG"
[ "$RC" -eq 0 ] && RC=$RC2
LOG3="$T/unittest-corrections.log"
python3 -W ignore "$KIT/scripts/dream/tests/test_corrections.py" >"$LOG3" 2>&1
RC3=$?
cat "$LOG3" >>"$LOG"
[ "$RC" -eq 0 ] && RC=$RC3
LOG4="$T/unittest-privacy.log"          # a confidential or archived note is never read into a night (#2021)
python3 -W ignore "$KIT/scripts/dream/tests/test_dream_privacy.py" >"$LOG4" 2>&1
RC4=$?
cat "$LOG4" >>"$LOG"
[ "$RC" -eq 0 ] && RC=$RC4
LOG6="$T/unittest-bytes.log"            # a note's own bytes and line endings survive the night and the undo (#2185)
python3 -W ignore "$KIT/scripts/dream/tests/test_dream_bytes.py" >"$LOG6" 2>&1
RC6=$?
cat "$LOG6" >>"$LOG"
[ "$RC" -eq 0 ] && RC=$RC6
# the same privacy tests with PyYAML blocked: a fake yaml.py first on PYTHONPATH raises ImportError, so the rule takes its line reader
# (a machine without PyYAML, such as the Mac the kit is gated on, runs it this way)
mkdir -p "$T/noyaml" && printf 'raise ImportError("PyYAML blocked for this run")\n' >"$T/noyaml/yaml.py"
LOG5="$T/unittest-privacy-noyaml.log"
PYTHONPATH="$T/noyaml${PYTHONPATH:+:$PYTHONPATH}" python3 -W ignore "$KIT/scripts/dream/tests/test_dream_privacy.py" >"$LOG5" 2>&1
RC5=$?
cat "$LOG5" >>"$LOG"
[ "$RC" -eq 0 ] && RC=$RC5
grep -E '^(test_|FAIL|ERROR| *\.\.\.)|\.\.\. (ok|FAIL|ERROR|skipped)' "$LOG" | sed 's/^/  /'
if [ "$RC" -ne 0 ]; then echo; sed -n '/^======/,$p' "$LOG" | head -80; fi
RAN="$(grep -oE '^Ran [0-9]+' "$LOG" | grep -oE '[0-9]+' | awk '{s+=$1} END{print s+0}')"
BAD="$(grep -E '^FAILED \(' "$LOG" | grep -oE '[0-9]+' | awk '{s+=$1} END{print s+0}')"
BAD="${BAD:-0}"
RAN="${RAN:-0}"
PASS=$((RAN - BAD))
if [ "$RAN" -eq 0 ]; then BAD=$((BAD + 1)); fi
echo
echo "dream: PASS $PASS FAIL $BAD"
[ "$RC" -eq 0 ] && [ "$BAD" -eq 0 ]
