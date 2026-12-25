#!/bin/bash
# Chronos tick. launchd runs this every 5 minutes (io.github.chronos.tick).
#
# For each job that is due (enabled, scheduled today, past its fire time, inside its catch-up window,
# not already ran / claimed / failed for the day, not paused): claim it atomically (mkdir) and start
# chronos-run.sh in the background. An in_session job also waits grace_min, which gives a live interactive
# Claude Code session first shot at it; Chronos is the durable backstop. A background-only job does not wait.
#
#   Pause everything:  touch <home_dir>/PAUSED           (default ~/.chronos/PAUSED)
#   Pause one job:     touch <home_dir>/paused-jobs/<id>
#   Test overrides:    CHRONOS_CONFIG=<alt config.json>  CHRONOS_NOW=2026-10-05T09:00
#                      CHRONOS_DRYRUN=1  (print what would run, claim nothing, spawn nothing)
#
# After the clock jobs, an EVENT pass (v0.2.0) evaluates the triggers of every job that has any (file, gmail, github,
# webhook) and starts one run per event, with the same atomic claim. Event runs are untrusted: see chronos-run.sh.
#
# No jobs.json yet is an empty registry (nothing due). If jobs.json cannot be read or parsed, or its directory is missing,
# the tick logs the error and does nothing (never crash-loops).
set -u
umask 077     # state, logs and event files are private to the owner even on an install that install.sh did not prepare
DIR="$(cd "$(dirname "$0")" && pwd)"
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
# An update of the Talos app that was cut short (#1672, AutoUpdaterGuard.swift): the app leaves this file right before it swaps itself and removes it
# after. It comes before the config and Python, which an update can leave unfinished. Five minutes old: the swap itself has long started by then.
GUARD="${TALOS_APP_HOME:-$HOME/.config/talos/app}/auto-update/swap-guard.sh"
if [ -z "${CHRONOS_DRYRUN:-}" ] && [ -f "$GUARD" ] && [ -n "$(find "$GUARD" -type f -mmin +5 2>/dev/null)" ]; then
  nohup /bin/bash "$GUARD" >> "${GUARD%/*}/apply.log" 2>&1 </dev/null &
fi
# the Talos app puts its python first on PATH (a job's own `python3` must not be Apple's stub); the reset above would lose that
[ -f "${TALOS_PYTHON:-}" ] && export PATH="$(dirname "$TALOS_PYTHON"):$PATH"
# v0.3.0 (N3): every Python step runs as a child under a watchdog that kill -9s it from outside after CH_STEP_DEADLINE_S
# (see chronos-deadline.sh). A step stuck in the kernel (a privacy prompt nobody sees) then costs one tick, never the scheduler.
. "$DIR/chronos-deadline.sh"
PYBIN="$(ch_find_py)" || { echo "chronos: no python3 to run (neither TALOS_PYTHON nor a real python3 on PATH); doing nothing" >&2; exit 0; }
ENVOUT="$(ch_step 60 env "$PYBIN" "$DIR/chronos" env)" || { echo "chronos: cannot read config" >&2; exit 0; }
eval "$ENVOUT"
mkdir -p "$CH_STATE" "$CH_LOGS" "$CH_HOME"
DRY="${CHRONOS_DRYRUN:-}"
PREV_BEAT=""; [ -f "$CH_HOME/chronos.beat" ] && PREV_BEAT="$(head -c 40 "$CH_HOME/chronos.beat" | tr -d '\n')"
[ -z "$DRY" ] && { if [ -n "${CHRONOS_NOW:-}" ]; then echo "$CHRONOS_NOW" > "$CH_HOME/chronos.beat"; else date "+%Y-%m-%dT%H:%M:%S%z" > "$CH_HOME/chronos.beat"; fi; }   # with the offset (-0400): elapsed time is measured on the absolute timeline

# ---- clock pass: claims every clock job that is due and starts its run. Not 0 when the jobs could not be read.
clock_pass() {
local DUE RC id ds
DUE=$(ch_step "$CH_STEP_DEADLINE_S" due "$PYBIN" "$DIR/chronos" due 2>>"$CH_LOGS/chronos.log")
RC=$?
if [ "$RC" -ne 0 ]; then
  if [ "$RC" -eq 137 ]; then
    echo "$(date '+%F %T') TICK-ERROR the due check was killed at its deadline; this tick does nothing, the next one tries again" >> "$CH_LOGS/chronos.log"
  else
    echo "$(date '+%F %T') TICK-ERROR jobs file unreadable or its directory is missing ($CH_JOBS_FILE); doing nothing" >> "$CH_LOGS/chronos.log"
  fi
  return 1
fi

while IFS='|' read -r id ds; do
  [ -n "$id" ] || continue
  if [ -n "$DRY" ]; then echo "DRYRUN would claim $id ($ds)"; continue; fi
  # claim: atomic mkdir, stale claims swept first (same rule as `chronos claim`)
  [ "$(ch_step "$CH_STEP_DEADLINE_S" claim "$PYBIN" "$DIR/chronos" claim "$id" "$ds")" = "CLAIMED" ] || continue
  echo "$(date '+%F %T') CLAIMED $id -> spawning run" >> "$CH_LOGS/chronos.log"
  nohup /bin/bash "$DIR/chronos-run.sh" "$id" "$ds" >> "$CH_LOGS/chronos.log" 2>&1 &
done <<< "$DUE"
return 0
}
clock_pass || exit 0

# ---- session-wait notifications (v0.3.0, S7.4). A session job that has waited session_wait_notify_min with no live session
# is announced once per (id, ds) through the `notify` command, with CHRONOS_JOB exported so the command can pick the job's thread.
if [ -z "$DRY" ]; then
  WAITS=$(ch_step "$CH_STEP_DEADLINE_S" wait-notify "$PYBIN" "$DIR/chronos" runlog wait-notify --prev-beat "$PREV_BEAT" 2>>"$CH_LOGS/chronos.log") || WAITS=""
  while IFS='|' read -r wid wds wmsg; do
    [ -n "$wid" ] && [ -n "$wmsg" ] || continue
    echo "$(date '+%F %T') WAITING $wid ($wds): no live session; notifying" >> "$CH_LOGS/chronos.log"
    # off the tick's critical path: a notify command is a network call. It runs in the background under its own kill -9 deadline.
    ( CHRONOS_JOB="$wid" CHRONOS_EVENT=session_wait ch_step "$CH_STEP_DEADLINE_S" notify "$DIR/chronos-notify" "$wmsg" ) >/dev/null 2>&1 &
  done <<< "$WAITS"
fi

# ---- a headless block the owner has not been told about yet (the run's own send failed, or hit a hub restart): tried again every tick until it goes out once.
# With no block it only clears the old block's marker.
[ -z "$DRY" ] && ( ch_block_notice ) >/dev/null 2>&1 &

# ---- housekeeping: slot markers of a job with `times` are pruned after 15 days (a plain job's markers are never touched)
[ -z "$DRY" ] && ch_step "$CH_STEP_DEADLINE_S" prune "$PYBIN" "$DIR/chronos" prune >/dev/null 2>>"$CH_LOGS/chronos.log"

# ---- event pass. Runs AFTER the clock jobs are claimed, so a slow Gmail/GitHub poll never delays a scheduled job
# (the Python side has a 150 s hard stop). Each stdout line is  id|eventhash|eventfile|type.
if [ -n "$DRY" ]; then
  ch_step "$CH_TRIGGER_DEADLINE_S" triggers "$PYBIN" "$DIR/chronos" triggers --dry 2>>"$CH_LOGS/chronos.log" || true
elif [ -e "$CH_HOME/headless.blocked" ]; then
  # headless.blocked: no headless Claude runs (an event run is one) until Retry clears it. Command jobs are clock jobs and already ran above.
  echo "$(date '+%F %T') TRIGGERS skipped: headless runs are blocked (see headless.blocked)" >> "$CH_LOGS/chronos.log"
else
  # Whatever the pass printed is kept even when it ends badly (killed at its deadline, rc 137). Every printed line is an event the pass has
  # already marked as seen (state saved; a webhook delivery stays queued until its claim), so dropping the output would lose those events for good. Each line is
  # written whole and is checked again below (id, hash, claim-event, the event file).
  HITS=$(ch_step "$CH_TRIGGER_DEADLINE_S" triggers "$PYBIN" "$DIR/chronos" triggers 2>>"$CH_LOGS/chronos.log")
  while IFS='|' read -r tid thash tfile ttype; do
    [ -n "$tid" ] && [ -n "$thash" ] || continue
    if [ "$tid" = NOTICE ]; then     # NOTICE|<job id>|<text>: told to the owner through the notify command, with CHRONOS_JOB exported like the session-wait notice
      ( CHRONOS_JOB="$thash" CHRONOS_EVENT=hold_released ch_step "$CH_STEP_DEADLINE_S" notify "$DIR/chronos-notify" "$tfile" ) >/dev/null 2>&1 &
      continue
    fi
    case "$thash" in *[!0123456789abcdef]*) continue ;; esac  # spelled out: a-f matches capitals under a UTF-8 locale on bash 3.2
    [ "$(ch_step "$CH_STEP_DEADLINE_S" claim-event "$PYBIN" "$DIR/chronos" claim-event "$tid" "$thash")" = "CLAIMED" ] || { echo "$(date '+%F %T') TRIGGER claim busy $tid $thash" >> "$CH_LOGS/chronos.log"; continue; }
    echo "$(date '+%F %T') CLAIMED $tid TRIGGER $ttype $thash -> spawning event run" >> "$CH_LOGS/chronos.log"
    nohup /bin/bash "$DIR/chronos-run.sh" "$tid" "$(ch_step "$CH_STEP_DEADLINE_S" today "$PYBIN" "$DIR/chronos" today)" "$tfile" "$thash" "$ttype" >> "$CH_LOGS/chronos.log" 2>&1 &
  done <<< "$HITS"
fi

# ---- a slow event pass (up to 150 s) held this tick, and launchd starts no second one beside it: take the clock jobs that came due meanwhile
[ -z "$DRY" ] && [ "$SECONDS" -ge 5 ] && clock_pass
exit 0
