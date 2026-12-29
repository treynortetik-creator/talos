# shellcheck shell=bash
# The gate's test steps: every red is kept and reported at the end, two of them may run side by side, and a stop ends them all.
# Sourced by gate.sh, which owns say, step, tstep, rstep and IN_LOCK. Definitions, and the trap for a stop.
#
# A test step runs as a job: in the background, in a process group of its own, so that the gate (waiting on it) hears TERM, INT
# and HUP at once and can end the job's groups. A check is not a job: it takes seconds and still stops the gate where it fails.
JOBS="" JOB_PID=""
RED=()      # one "gate: REFUSED: <this>" line each
RED_FILE="" # in a lane: its reds are written here too, for the gate that started it
LANES=""    # the folder of the lanes' output and reds: set only in the gate that made it, the one that may delete it

# job_start <log or ""> <cmd...>: JOB_PID. set -m gives the job its group; inside it job control is off again, so what it starts
# stays in that group.
job_start() {
  local out="$1"
  shift
  set -m
  if [ -n "$out" ]; then
    (set +m; "$@") </dev/null >"$out" 2>&1 &
  else
    (set +m; "$@") </dev/null &
  fi
  JOB_PID=$!
  set +m
  JOBS="$JOBS $JOB_PID"
}
job_wait() { # job_wait <pid>: its exit status
  local rc=0 p left=""
  wait "$1" || rc=$?
  for p in $JOBS; do [ "$p" = "$1" ] || left="$left $p"; done
  JOBS="$left"
  return "$rc"
}
# job_groups <pid>...: the process groups of each job and of everything below it (a step's own limiter starts another group), by
# parent id, never by name
job_groups() {
  { printf 'R %s\n' "$@"; ps -A -o pid=,ppid=,pgid=; } | awk '
    $1 == "R" { want[$2] = 1; group[$2] = 1; next }
    { parent[$1] = $2; pg[$1] = $3 }
    END {
      do { more = 0; for (p in parent) if (!(p in want) && (parent[p] in want)) { want[p] = 1; more = 1 } } while (more)
      for (p in want) if (p in pg) group[pg[p]] = 1
      for (g in group) if (g + 0 > 1) print g
    }'
}
# jobs_stop: TERM to every group of every job, and KILL to what is left after the grace. Under the heavy lock the grace is shorter
# than the lock's own stop (scripts/heavy-lock.sh, hl_stop: 12 s); outside it, longer, so that stop can finish.
jobs_stop() {
  local groups g left n=0 grace=150
  [ -n "${JOBS// /}" ] || return 0
  [ "$IN_LOCK" = 0 ] || grace=80
  # shellcheck disable=SC2086 # one pid each
  groups="$(job_groups $JOBS)"
  for g in $groups; do kill -TERM -- "-$g" 2>/dev/null; done
  while :; do
    left=""
    for g in $groups; do ! kill -0 -- "-$g" 2>/dev/null || left="$left $g"; done
    { [ -n "$left" ] && [ "$n" -lt "$grace" ]; } || break
    sleep 0.1
    n=$((n + 1))
  done
  for g in $left; do kill -KILL -- "-$g" 2>/dev/null; done
  JOBS=""
}
lanes_drop() { [ -z "$LANES" ] || rm -rf "$LANES"; }
gate_stopped() {
  trap '' INT TERM HUP # one stop: a second signal must not start it over
  jobs_stop
  lanes_drop
  say "stopped"
  exit 130
}
trap gate_stopped INT TERM HUP

red_add() {
  RED+=("$1")
  [ -z "$RED_FILE" ] || printf '%s\n' "$1" >>"$RED_FILE"
}
# verdict [<exit>]: returns when no step was red; else one line for every red step, and the gate is over
verdict() {
  local r
  [ "${#RED[@]}" != 0 ] || return 0
  jobs_stop
  lanes_drop
  for r in "${RED[@]}"; do say "REFUSED: $r"; done
  exit "${1:-1}"
}
# red <step|tstep|rstep> <name> <cmd...>: a test step whose red does not stop the gate. Any way it ends but 0 is red: refused,
# crashed or killed. The one exception that does stop: the live-install fence's ALERT (67, scripts/live-fence.sh).
red() {
  local rc=0
  job_start "" "$@"
  job_wait "$JOB_PID" || rc=$?
  [ "$rc" != 0 ] || return 0
  red_add "$2 failed (above)"
  ! type fp_gate_red >/dev/null 2>&1 || fp_gate_red # (gate.sh)
  if [ "$rc" = 67 ]; then
    if [ -n "$RED_FILE" ]; then verdict 67; else verdict; fi # a lane hands the 67 on to the gate that waits for it
  fi
}

# A lane: a function of test steps run beside another, its output kept and printed whole when it is done, so two never mix.
# Its VERDICT is its exit status alone, which no test can write. The red file only carries the names for the message, and it can
# only add red: a file that is gone, unfinished or does not fit the status is red too.
lane_run() { # lane_run <red file> <function>: 0 only when no step was red
  RED_FILE="$1" RED=() JOBS=""
  LANES="" # the folder is the parent's: a lane that stops early must leave the output and the names for it to read
  "$2"
  echo done >>"$RED_FILE"
  [ "${#RED[@]}" = 0 ]
}
lane_start() { # lane_start <name> <function>: JOB_PID
  # (the broker's seatbelt denies tests this name: scripts/gate/broker-test.sb)
  [ -n "$LANES" ] || LANES="$(mktemp -d "${TMPDIR:-/tmp}/talos-gate-lanes-XXXXXX")" || { say "REFUSED: no temp folder for the steps that run side by side"; exit 1; }
  : >"$LANES/$1.red" >"$LANES/$1.log"
  job_start "$LANES/$1.log" lane_run "$LANES/$1.red" "$2"
}
lane_wait() { # lane_wait <name> <pid>: its output, then its reds
  local rc=0 line done_=0 n="${#RED[@]}"
  job_wait "$2" || rc=$?
  cat "$LANES/$1.log" >&2 || red_add "the output of the $1 steps could not be read"
  while IFS= read -r line; do
    if [ "$line" = done ]; then done_=1; else red_add "$line"; fi
  done <"$LANES/$1.red"
  if [ "$done_" != 1 ] || { [ "$rc" != 0 ] && [ "$rc" != 1 ]; }; then
    red_add "the $1 steps did not finish (exit $rc)"
  elif [ "$rc" = 1 ] && [ "${#RED[@]}" = "$n" ]; then
    red_add "the $1 steps were red (exit 1), and which step is not recorded"
  fi
  [ "$rc" != 67 ] || verdict
}
