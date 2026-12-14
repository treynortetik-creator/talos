#!/usr/bin/env bash
# Runs guards-test.sh's own sub-test scripts: the independent ones in parallel (biggest first, bounded), then the serial ones one at a
# time. Usage: sub-tests-run.sh <scripts-dir> <parallel-script>... -- <serial-script>...
# Every script runs; none is skipped after another fails. Each one's output goes to its own log, shown (the FAIL lines) when it fails.
# Prints, per script and in the order given: `[step] Ns exit N: guards-test.sh: <script>` and an `  ok   ...` or `  FAIL ...` line naming
# it. Exit 1 if any script failed, else 0. TALOS_SUBTEST_JOBS caps the parallel ones (default: a quarter of the cores, at least 2).
set -uo pipefail
DIR="$1"; shift
PAR=(); SER=(); mode=par
for a in "$@"; do
  if [ "$a" = -- ]; then mode=ser; elif [ "$mode" = par ]; then PAR+=("$a"); else SER+=("$a"); fi
done
JOBS="${TALOS_SUBTEST_JOBS:-$(($(sysctl -n hw.ncpu 2>/dev/null || echo 8) / 4))}"
[ "$JOBS" -ge 2 ] 2>/dev/null || JOBS=2
LOGS="$(mktemp -d "${TMPDIR:-/tmp}/talos-subtests-XXXXXX")"
trap 'rm -rf "$LOGS"' EXIT
# A TERM or INT stops every running script with what it started (a job's children, then the job), waits, and exits 143: no orphan keeps
# writing into the log folder the EXIT trap removes.
kill_tree() { local c; for c in $(pgrep -P "$1" 2>/dev/null); do kill_tree "$c"; done; kill "$1" 2>/dev/null; }
stop_all() { trap '' INT TERM; local j; for j in $(jobs -p); do kill_tree "$j"; done; wait; exit 143; }
trap stop_all INT TERM

run_one() { # run_one <script>: the script's log, and "<exit> <seconds>" in <script>.rc once it is done
  local s="$1" t rc=0
  t=$(date +%s)
  (cd "$DIR/.." && bash "scripts/$s") >"$LOGS/$s.log" 2>&1 || rc=$?
  echo "$rc $(($(date +%s) - t))" >"$LOGS/$s.rc"
}
report() { # report <script>: prints its lines; returns 1 if it failed
  local s="$1" rc secs
  read -r rc secs <"$LOGS/$s.rc"
  echo "[step] ${secs}s exit $rc: guards-test.sh: $s"
  if [ "$rc" = 0 ]; then echo "  ok   $s: $(grep -c '^ *ok' "$LOGS/$s.log") cases green"; return 0; fi
  echo "  FAIL $s is red (exit $rc)"; grep 'FAIL' "$LOGS/$s.log" | head -20
  return 1
}

for s in ${PAR[@]+"${PAR[@]}"}; do
  while [ "$(jobs -rp | wc -l | tr -d ' ')" -ge "$JOBS" ]; do sleep 0.2; done
  run_one "$s" &
done
wait
FAILED=0
for s in "${PAR[@]}"; do report "$s" || FAILED=1; done
for s in ${SER[@]+"${SER[@]}"}; do run_one "$s" & wait $!; report "$s" || FAILED=1; done
exit "$FAILED"
