# The heavy lane of ci-local.sh (sourced by it; functions only, LANE_LOCK is set there).
# shellcheck shell=bash
# The heavy lane (release, --full and nightly runs only: FULL=1, which CI_RELEASE=1 sets; a push, PR or quick run never takes it, so
# everyday CI keeps its overlap and its speed): the check job (bun and vitest, ~35 min) and the desktop job (Swift, ~17 min) never run at the same time on a machine.
# Together they took the load to 12-17 on 18 cores and eight timing tests failed in four release runs; each passed alone. One lock,
# $LOCKS/heavy-lane, machine-wide (two runs for two commits share it), taken by run_job around the whole job. Light jobs (mod, image,
# nyx) never take it. The lock is the outermost one a job takes (no job takes a mutex and then the lane), so it cannot join a cycle: a gate's
# hold (heavy-lock.sh) never takes the lane. It has no queue: a waiter polls, a holder that is gone is taken over (ci_lock_try), and a
# cancelled run lets go of it with its other locks (ci_release_owned). Waiting is idle time (ci_fold_wait), as in wait_for_job.
lane_run() { # lane_run <job> <log> <cmd...>: cmd, holding the heavy lane. Not had in time: cmd never runs, and the job is "not tested"
  # (a .refused file, which report() posts as an error and stores as "refused": no red, and a rerun of the sha tests it again)
  local j="$1" log="$2" t=$(date +%s) said="" held rc waited="" resumed="" why
  shift 2
  while :; do
    if ci_lock_try "$LANE_LOCK" "$j ${SHORT:-?}"; then
      [ -n "$waited" ] || break # free at once (or just resumed): go
      # It waited, so its turn begins (ci_fold_resume: it can wait, up to CI_TURN_MAX_S, for a gate that holds the machine). Never with the lane
      # in hand, or the job holds the lane idle behind a gate: let go, resume, then take it again (waiting again if it was taken meanwhile). A
      # gate never takes the lane, so the resume cannot wait on a lock this job holds (LANE-IDLE).
      ci_lock_release "$LANE_LOCK"
      ci_fold_resume "$RESULTS" "${CI_JOBNAME:-}" "$LOCKS" # its turn begins: after any gate that holds the machine now
      waited="" resumed=1
      continue
    fi
    if [ -z "$waited" ]; then waited=1; ci_fold_wait "$RESULTS" "${CI_JOBNAME:-}"; fi # idle only while it waits, never when the lane is free
    held="$(head -1 "$LANE_LOCK/what" 2>/dev/null)"
    [ "$held" = "$said" ] || { echo "ci-local: $j waits for the heavy lane (check and desktop never run together), held by: ${held:-unknown}" >&2; said="$held"; }
    if [ $(($(date +%s) - t)) -ge "$CI_LANE_TIMEOUT" ]; then
      why="not tested: the heavy lane was not had in ${CI_LANE_TIMEOUT}s (held by: ${held:-unknown})"
      echo "$why" | tee -a "$log" >&2
      echo "$why" > "$RESULTS/$j.refused"
      : > "$RESULTS/$j.lanefail" # report() reads it: no other machine takes this job over, so the run exits 1 (a plain refusal exits 0)
      not_run "$log" "the heavy lane was not had in time" "the $j job"
      ci_fold_end "$RESULTS" "${CI_JOBNAME:-}"
      JOB_WAITED=$((JOB_WAITED + $(date +%s) - t))
      return 1
    fi
    sleep "$CI_POLL"
  done
  [ -z "$resumed" ] || JOB_WAITED=$((JOB_WAITED + $(date +%s) - t))
  "$@"
  rc=$?
  ci_lock_release "$LANE_LOCK"
  return $rc
}
lane_wrap() { # lane_wrap <job> <log> <cmd...>: lane_run in a release, --full or nightly run (FULL=1), else just cmd
  [ "${FULL:-0}" = 1 ] || { shift 2; "$@"; return; }
  lane_run "$@"
}
lane_drop() { # lane_drop <job>: that job's group is gone without a result and its hold is the run's still: let go of it
  case "$(head -1 "$LANE_LOCK/what" 2>/dev/null)" in "$1 "*) ci_lock_release "$LANE_LOCK" ;; esac
}
