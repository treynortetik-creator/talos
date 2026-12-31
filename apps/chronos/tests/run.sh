#!/bin/bash
# Run the whole Chronos test suite. Safe: uses throwaway temp homes and a fake `claude`.
#   tests/run.sh            the 0.2 suite (test_chronos.py) and the 0.3 API suites (test_api_*.py)
#   tests/run.sh --golden   regenerate tests/golden/api/*.json from the real CLI (commit the diff)
# CHRONOS_TEST_JOBS=N (N > 1, and no arguments) runs N files at a time, the slowest first. Each file has its own temp
# home and a free port, and the slow ones mostly sleep on real clocks, so side by side they end in about the time of
# the slowest one. Each file's output is printed whole, in the list's order, once every file has ended.
cd "$(dirname "$0")/.." || exit 1
if [ "${1:-}" = "--golden" ]; then exec python3 tests/golden.py; fi
FILES="tests/test_chronos.py tests/test_api_core.py tests/test_api_writer.py tests/test_api_approval.py tests/test_api_session.py tests/test_api_deadlines.py tests/test_api_golden.py tests/test_api_runs.py tests/test_api_tick.py tests/test_review_c1.py tests/test_review_c2.py tests/test_fix_031.py tests/test_oneshot_report.py tests/test_review_pr4.py tests/test_no_jobs_file.py tests/test_review_pr5.py tests/test_times.py tests/test_review_pr6.py tests/test_gaps.py tests/test_audit_2026_11.py tests/test_pretend_home.py tests/test_p5_chronos.py tests/test_refresh_guard.py tests/test_runtime_copy.py tests/test_paused_list.py tests/test_headless_alerts.py tests/test_no_clt.py tests/test_claim_serial.py tests/test_claim_age_dst.py tests/test_fall_back_next.py tests/test_beat_dst.py tests/test_doctor.py tests/test_once_midnight.py tests/test_next_after_run_now.py tests/test_window_dst.py tests/test_headless_once_reschedule.py tests/test_gmail_rate_wait.py tests/test_file_empty_listing.py tests/test_open_fire_run_now.py tests/test_misses.py tests/test_once_moved_same_day.py tests/test_run_now_after_midnight.py"
# the slowest files on a Mac CI run (seconds: 125, 91, 81, 61, 40, 20, 16, 15): started first
SLOW="tests/test_headless_alerts.py tests/test_chronos.py tests/test_api_tick.py tests/test_p5_chronos.py tests/test_refresh_guard.py tests/test_review_c2.py tests/test_api_runs.py tests/test_gaps.py"
jobs="${CHRONOS_TEST_JOBS:-1}"
case "$jobs" in '' | *[!0-9]*) echo "tests/run.sh: CHRONOS_TEST_JOBS is a whole number, not '$jobs'" >&2; exit 2 ;; esac
# Resolve a version manager once. Each file still gets a fresh interpreter.
py=python3
case "$(command -v python3)" in */shims/python3) py="$(python3 -I -c 'import sys; print(sys.executable)')" || exit 1 ;; esac
rc=0
if [ "$jobs" -le 1 ] || [ $# -gt 0 ]; then
  for f in $FILES; do
    "$py" "$f" "$@" || rc=1
  done
  exit $rc
fi
out="$(mktemp -d)" || exit 1
trap 'rm -rf "$out"' EXIT
read -r -a order <<< "$SLOW"
for f in $FILES; do case " $SLOW " in *" $f "*) ;; *) order+=("$f") ;; esac; done
# shellcheck disable=SC2016 # expanded by the inner shell
printf '%s\n' "${order[@]}" | xargs -P "$jobs" -I{} sh -c 'n="$(basename "$1" .py)"; "$3" "$1" > "$2/$n.log" 2>&1; echo $? > "$2/$n.rc"' sh {} "$out" "$py"
for f in $FILES; do
  n="$(basename "$f" .py)"
  echo "=== $f"
  cat "$out/$n.log" 2>/dev/null
  if [ "$(cat "$out/$n.rc" 2>/dev/null)" != 0 ]; then
    echo "tests/run.sh: $f FAILED (exit $(cat "$out/$n.rc" 2>/dev/null || echo 'none: it never ended'))"
    rc=1
  fi
done
exit $rc
