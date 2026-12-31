#!/bin/bash
# Chronos runner: one job, headless, already claimed (by chronos-tick.sh, the UI or `chronos run`).
#
#   chronos-run.sh <job-id> [YYYY-MM-DD]                          a clock (trusted) run
#   chronos-run.sh <job-id> <YYYY-MM-DD> <event-file> <hash> <type>   an event (UNTRUSTED) run
#
# THE 409 LESSON: a headless `claude` that loads the Telegram channel plugin starts a SECOND getUpdates
# poller on the same bot token. Telegram answers HTTP 409 (conflict) and the live session's channel
# dies. So every headless run disables those plugins through --settings (config: disable_plugins).
# Delivery from here is a plain command (config: notify), which never conflicts with polling.
#
# EVENT RUNS read text from outside (an email, a pull request, a webhook body, a file name), so that text is
# untrusted and the child NEVER gets --dangerously-skip-permissions (and none of claude_args, which may
# contain it). It runs with --permission-mode=default, a narrow --allowedTools list (job setting
# `allowed_tools`, default Read/Grep/Glob plus the notify sender), --disallowedTools for secret paths (deny
# beats allow), --tools limited to the built-ins that list needs and, unless the list names an MCP tool,
# --strict-mcp-config so no MCP server loads. The `=` flag forms matter: --tools and --allowedTools are
# variadic and would otherwise swallow the prompt argument.
#
# RESTRICTED CLOCK RUNS (v0.2.2): a job with "restricted": true gets the same narrow treatment on its scheduled runs
# (--permission-mode=default, its allowed_tools, --tools, the secret-path denies, --strict-mcp-config, no claude_args,
# so never --dangerously-skip-permissions). The default stays unchanged: a job without the field runs with claude_args
# exactly as before. A restricted run cannot write its own report or marker, so Chronos does it from the final message
# (the same way it does for an event run).
#
# Every run uses --output-format=stream-json so chronos_runlog.py can record tokens, cost and the rate-limit
# readings (runs.jsonl, rate-limits.json) and turn the stream into the plain-text log.
#
# COMMAND JOBS (v0.2.1): a job with "kind": "command" runs its "command" string through `/bin/bash -c` in the workspace
# instead of starting claude. Same claim, watchdog, log, notify and done-marker; no prompt, no tokens. Success is
# exit 0 inside the watchdog. A command job never runs on an event.
set -u
DIR="$(cd "$(dirname "$0")" && pwd)"
umask 077
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
# the Talos app puts its python first on PATH (a job's own `python3` must not be Apple's stub); the reset above would lose that
[ -f "${TALOS_PYTHON:-}" ] && export PATH="$(dirname "$TALOS_PYTHON"):$PATH"
# v0.3.0 (N3): every Python step runs as a child under a kill -9 watchdog (see chronos-deadline.sh), so a step stuck in the kernel
# (a privacy prompt nobody sees) costs this run, never a hung process that holds its claim forever.
. "$DIR/chronos-deadline.sh"
PYBIN="$(ch_find_py)" || { echo "chronos: no python3 to run (neither TALOS_PYTHON nor a real python3 on PATH)" >&2; exit 1; }
ENVOUT="$(ch_step 60 env "$PYBIN" "$DIR/chronos" env)" || exit 1      # (not `eval "$(...)" || ...`: eval of an empty string succeeds)
eval "$ENVOUT"
chx() { ch_step "${CH_STEP_DEADLINE_S:-60}" "$1" "$PYBIN" "$DIR/chronos" "$@"; }
[ -n "$CH_PATH_EXTRA" ] && export PATH="$CH_PATH_EXTRA:$PATH"
# the config's PATH extras came first: the app's agent-bin goes before them (python3, git, make ...: a real one gets the call, Apple's stub
# never does), then its python. Claude Code runs env.sh before each command, where a login shell would put /usr/bin in front again
[ -f "${TALOS_PYTHON:-}" ] && _py="$(dirname "$TALOS_PYTHON")" && _ab="$(dirname "$_py")/agent-bin" && export PATH="$_ab:$_py:$PATH" &&
  [ -f "$_ab/env.sh" ] && export CLAUDE_ENV_FILE="${CLAUDE_ENV_FILE:-$_ab/env.sh}"
export CHRONOS_RUN=1            # tells the optional SessionStart hook to stay silent inside this run
unset CHRONOS_SKIP_CONTINUITY

id="${1:-}"; D="${2:-$(date +%Y-%m-%d)}"
EVFILE="${3:-}"; EHASH="${4:-}"; ETYPE="${5:-}"; EVENT=""
[ -n "$EHASH" ] && EVENT=1
# The classes are spelled out: bash 3.2 (macOS /bin/bash) under a UTF-8 locale lets a-z match capitals too, so "Alpha" got past.
# LC_ALL=C is not set here instead because it would reach the claude run below.
case "$id" in ""|*[!abcdefghijklmnopqrstuvwxyz0123456789-]*) echo "bad job id"; exit 1 ;; esac
case "$EHASH" in *[!0123456789abcdef]*) echo "bad event hash"; exit 1 ;; esac
case "$ETYPE" in *[!abcdefghijklmnopqrstuvwxyz]*) echo "bad event type"; exit 1 ;; esac
case "$D" in [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]|[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9][0-9][0-9]) ;; *) echo "bad date"; exit 1 ;; esac
mkdir -p "$CH_STATE/reports" "$CH_LOGS"
# One log per attempt. The name stays <id>-<date>-<HHMM>[-<hash>].log (the Control Room reads that shape), so an attempt that finds the
# current minute's name taken (a retry within the same minute) uses the next minute whose name is free, and never writes over the first one.
# At 23:59 there is no next minute on the same day (a trailing hash would read as an event run), so the attempt appends to the 2359 log.
free_log() {  # free_log <suffix>
  local t h m
  t="$(date +%H%M)"; h=$((10#${t:0:2})); m=$((10#${t:2:2}))
  while [ -e "$CH_LOGS/$id-$D-$(printf '%02d%02d' "$h" "$m")$1.log" ] && [ $((h * 60 + m)) -lt 1439 ]; do      # never past 23:59: no wrap onto the same day
    m=$((m + 1)); [ "$m" -lt 60 ] || { m=0; h=$((h + 1)); }
  done
  printf '%s/%s-%s-%02d%02d%s.log' "$CH_LOGS" "$id" "$D" "$h" "$m" "$1"
}
LOG="$(free_log "")"
REPORT="$CH_STATE/reports/$id-$D.md"
RAN="$CH_STATE/ran-$id-$D"; CLAIM="$CH_STATE/claim-$id-$D"; FAILED="$CH_STATE/failed-$id-$D"
if [ -n "$EVENT" ]; then
  # an event run has its own claim, done-marker, log and report, and never touches the clock run's markers
  LOG="$(free_log "-$EHASH")"
  REPORT="$CH_STATE/reports/$id-$D-$EHASH.md"
  RAN="$RAN-$EHASH"; CLAIM="$CLAIM-$EHASH"
fi
LOG_PRIOR=""; [ -e "$LOG" ] && { LOG_PRIOR="$CH_LOGS/.$(basename "$LOG").prior"; cp "$LOG" "$LOG_PRIOR" 2>/dev/null || LOG_PRIOR=""; }
POLL="${CHRONOS_POLL_S:-10}"   # watchdog poll interval (tests shorten it)
export CHRONOS_JOB="$id" CHRONOS_LOG="$LOG" CHRONOS_REPORT="$REPORT"

notify() { CHRONOS_EVENT="$1" ch_step "${CH_STEP_DEADLINE_S:-60}" notify "$DIR/chronos-notify" "$2" >/dev/null 2>&1; }
# The bridge reads only the run id. Hand off only after the bounded send failed (including no command),
# so a snapshot taken while the command is still running cannot send a second copy.
notify_or_queue() {
  CHRONOS_NOTIFY_STRICT=1 notify "$@" && return 0
  [ -z "$RUN_ID" ] || touch "$CH_STATE/unsent-$RUN_ID"
}
# A clock run's claim goes through `chronos release`: when the owner moved the one-shot to a later time today meanwhile, it also clears this
# run's markers. From that moment another run may hold a claim of the same name, so nothing here touches it again (CLAIM_ENDED). The plain
# removal (the sibling owner file before the directory) is only for an event run and a step that could not run.
CLAIM_ENDED=""
release_claim() {
  [ -n "$CLAIM_ENDED" ] && return 0
  if [ -z "$EVENT" ] && [ -e "$CLAIM.owner.json" ] && chx release "$id" "$D" >/dev/null 2>&1; then CLAIM_ENDED=1; return 0; fi
  rm -f "$CLAIM.owner.json"; rmdir "$CLAIM" 2>/dev/null
}
# After a launch stall, something must stop the tick starting the same job again: the `stalled-` marker or headless.blocked. With neither
# (a clock run only: an event is never replayed), the claim is kept for one hour. It loses its owner file, or the next claim sweeps it as a
# dead run's. Its sticky bit says its date is when the hold ends (chronoslib.held_claim_over), and it is dated one hour ahead: then the tick
# tries again, and a run that can write its marker or block releases the claim as usual. Neither step needs a new inode.
hold_claim_for() {  # hold_claim_for <seconds>: the claim keeps the job (sticky bit, dated when the hold ends); the tick then tries again
  rm -f "$CLAIM.owner.json"
  ch_step 20 hold-claim "$PYBIN" -c 'import os,sys,time; t=time.time()+int(sys.argv[2]); os.chmod(sys.argv[1],0o1700); os.utime(sys.argv[1],(t,t))' "$CLAIM" "$1" 2>/dev/null
}
end_stalled_claim() {
  if [ -n "$EVENT" ] || [ -e "$CH_STATE/stalled-$id-$D" ] || [ -e "$CH_HOME/headless.blocked" ]; then release_claim; return 0; fi
  hold_claim_for 3600
  echo "$(date '+%F %T') NEEDS-YOU STALL-CLAIM-KEPT $id: neither the stalled marker nor the block could be written, so this claim holds the job for an hour, then it is tried again; check that the disk can be written ($CLAIM)" | tee -a "$LOG"
}
# The stall write is what blocks headless, so a failure is never swallowed: its stderr goes to the run's log, it is tried twice, then the
# block file is written directly (the same fields chx writes). True only when headless.blocked exists afterwards.
stall_write() { local out; out="$(chx runlog stall --id "$id" --ds "$D" --run-id "${RUN_ID:-}" ${EVENT:+--hash "$EHASH"} 2>&1)" && { CLAIM_ENDED=1; return 0; }
  printf '%s STALL-WRITE-FAILED %s: %s\n' "$(date '+%F %T')" "$id" "$out" >> "$LOG"; return 1; }
block_headless() {
  local since rid_json
  # (a stall write that worked made the marker itself, or left it out because the owner moved the one-shot to a later time meanwhile)
  stall_write || { sleep 1; stall_write; } || [ -n "$EVENT" ] || touch "$CH_STATE/stalled-$id-$D" 2>/dev/null
  if [ ! -e "$CH_HOME/headless.blocked" ]; then
    since="$(date '+%Y-%m-%dT%H:%M:%S%z')"; since="${since%??}:${since: -2}"
    case "${RUN_ID:-}" in r_[0-9A-HJKMNP-TV-Z]*) rid_json="\"$RUN_ID\"" ;; *) rid_json=null ;; esac
    # noclobber: of two runs that stall together, the first one's block (its `since`, which names the block to the owner once) is the one kept
    ( set -C; printf '{"reason":"launch_stalled","since":"%s","id":"%s","ds":"%s","run_id":%s,"source":"watchdog","tcc_suspected":false}\n' \
      "$since" "$id" "$D" "$rid_json" > "$CH_HOME/headless.blocked" ) 2>>"$LOG"
  fi
  [ -e "$CH_HOME/headless.blocked" ]
}
not_paused_line() { echo "$(date '+%F %T') STALL-BLOCK-FAILED $id: the block could not be written, so background runs were NOT paused$1" | tee -a "$LOG"; }
not_paused_notice() { notify job_failed "Chronos: $id could not start, and Chronos could not pause background runs, so other jobs may hang the same way. Log: $LOG"; }
# N1: a step of this script killed at its deadline (rc 137) is a launch stall, not a failed job: the day gets `stalled-` (terminal for the tick),
# headless is blocked, and the owner reruns by hand. No automatic retry. A block that could not be written is said so, never "paused".
stall_early() {
  echo "$(date '+%F %T') STALLED $id $1"
  if ! block_headless; then
    not_paused_line ""
    not_paused_notice
    end_stalled_claim
    exit 1
  fi
  ch_block_notice
  [ "${MODE:-failure}" = "never" ] || notify job_stalled "Chronos: $id could not start: a step of the run timed out ($1), usually a macOS privacy prompt nobody can see. Background runs are paused until you retry them."
  release_claim; exit 1
}
fail_early() { echo "$(date '+%F %T') FAIL $id $1"; [ -z "$EVENT" ] && touch "$FAILED"; release_claim; exit 1; }

# a failed or stalled day is terminal for every automatic start; only Run now (which clears the marker before it spawns us) re-runs it
if [ -z "$EVENT" ] && { [ -e "$FAILED" ] || [ -e "$CH_STATE/stalled-$id-$D" ]; }; then echo "$(date '+%F %T') SKIP $id failed or stalled day"; release_claim; exit 0; fi
# idempotent: a relaunch must never redo a finished job
[ -f "$RAN" ] && { echo "$(date '+%F %T') SKIP $id already ran"; release_claim; exit 0; }
[ -d "$CH_WORKSPACE" ] || fail_early "workspace missing: $CH_WORKSPACE"

# v0.3.0: the run id (r_<ULID>; CHRONOS_RUN_ID when `chronos api start` already minted it) and, for a clock run, the claim's owner file
TRIGGER="${CHRONOS_TRIGGER:-clock}"; [ -n "$EVENT" ] && TRIGGER=event
RUN_ID="$(chx runlog open --id "$id" --ds "$D" --trigger-kind "$TRIGGER" --pid "$$" ${EVENT:+--hash "$EHASH"})" || RUN_ID=""
unset CHRONOS_RUN_ID     # `runlog open` took it; the agent or the command this run starts must not inherit it (a run it starts needs its own)
STATUS="$CH_STATE/run-$id-$D${EVENT:+-$EHASH}.json"
STARTED="$(date '+%Y-%m-%dT%H:%M:%S%z' | sed -E 's/(..)$/:\1/')"
write_status() {  # write_status <running|ok|failed|timed_out|launch_stalled>: atomic, refreshed on every watchdog poll
  printf '{"run_id":"%s","job":"%s","ds":"%s","status":"%s","pid":%s,"started_at":"%s","updated_at":"%s","bytes":%s}\n' \
    "$RUN_ID" "$id" "$D" "$1" "${pid:-0}" "$STARTED" "$(date '+%Y-%m-%dT%H:%M:%S%z' | sed -E 's/(..)$/:\1/')" "${BYTES:-0}" > "$STATUS.tmp.$$" 2>/dev/null \
    && mv "$STATUS.tmp.$$" "$STATUS" 2>/dev/null
  return 0
}
tree_cpu() {  # CPU centiseconds used by <pid> and everything below it (ps time is M:SS.ss, H:MM:SS or D-HH:MM:SS)
  ps -A -o pid=,ppid=,time= 2>/dev/null | awk -v root="$1" '
    function cs(t,   a, n, d, x, s, k) { d = 0; if (t ~ /-/) { split(t, x, "-"); d = x[1]; t = x[2] }; n = split(t, a, ":"); s = 0
      for (k = 1; k <= n; k++) s = s * 60 + a[k]; return int((s + d * 86400) * 100) }
    { par[$1] = $2; cpu[$1] = cs($3) }
    END { tot = 0; for (p in par) { q = p; g = 0; while (q != "" && q != 0 && g < 64) { if (q == root) { tot += cpu[p]; break }; q = par[q]; g++ } }; print tot }'
}
KIND="$(chx field "$id" kind)"
CMD=""
if [ "$KIND" = command ]; then
  [ -z "$EVENT" ] || fail_early "a command job cannot run on an event"
  CMD="$(chx field "$id" command)"
  [ -n "$CMD" ] || fail_early "command job has no command"
fi

if [ "$KIND" = command ]; then
  :
elif [ -n "$EVENT" ]; then
  [ -f "$EVFILE" ] || fail_early "event file unreadable: $EVFILE"
  PROMPT="$(chx prompt "$id" --event "$EVFILE" "$ETYPE")" || { [ $? -eq 137 ] && stall_early "event prompt"; fail_early "cannot build the event prompt"; }
else
  PROMPT="$(CHRONOS_RUN_ID="$RUN_ID" chx prompt "$id" "$D")" || { [ $? -eq 137 ] && stall_early "prompt"; fail_early "cannot build prompt"; }
fi
# job memory (feature "memory"): the file this run was told to write its new notepad to, if its pack offered one (never an event or a command run)
if [ "$KIND" != command ] && [ -z "$EVENT" ] && [ -n "$RUN_ID" ]; then
  MEMOUT="$(chx memory-out "$id" "$RUN_ID" 2>/dev/null)" && [ -n "$MEMOUT" ] && export CHRONOS_MEMORY_OUT="$MEMOUT"
fi
# job memory for a command job: a private folder for this run (notepad.txt, results.txt, memory.wrapped.txt) and two variables
if [ "$KIND" = command ] && [ -z "$EVENT" ] && [ -n "$RUN_ID" ]; then
  MEMENV="$(chx memory-command "$id" "$RUN_ID" 2>/dev/null)" && [ -n "$MEMENV" ] && eval "$MEMENV"
fi
MODE="$(chx field "$id" notify)"
# per-job settings: CH_JOB_MODEL and, for events, CH_EV_ALLOWED / CH_EV_TOOLS / CH_EV_DENY / CH_EV_MCP.
# A job that cannot be read is a failure; nothing falls back to a wider tool list.
CH_JOB_MODEL=""; CH_RESTRICTED=0; CH_RSETTINGS=""; CH_LOCAL=""
if [ "$KIND" != command ]; then
  JOBENV="$(chx jobenv "$id")" || { [ $? -eq 137 ] && stall_early "job settings"; fail_early "cannot read the job's settings"; }
  eval "$JOBENV"
fi

RESTRICTED=""
[ "$KIND" != command ] && [ -z "$EVENT" ] && [ "$CH_RESTRICTED" = "1" ] && RESTRICTED=1
if [ "$KIND" = command ]; then
  args=()
elif [ -n "$EVENT" ] || [ -n "$RESTRICTED" ]; then
  # --setting-sources= : read NO user/project/local settings file. A saved `Bash(curl:*)` (or a whole-MCP-server allow) in
  # ~/.claude/settings.json or the agent's settings.local.json would otherwise be MERGED on top of --allowedTools. The agent's
  # hooks and deny rules come back in through --settings (CH_RSETTINGS, built by chronos_run_settings).
  args=(-p --permission-mode=default --setting-sources= "--allowedTools=$CH_EV_ALLOWED" "--tools=$CH_EV_TOOLS")
  [ -n "$CH_EV_DENY" ] && args+=("--disallowedTools=$CH_EV_DENY")
  [ "$CH_EV_MCP" = "open" ] || args+=(--strict-mcp-config)
else
  args=(-p)
  [ ${#CH_CLAUDE_ARGS[@]} -gt 0 ] && args+=("${CH_CLAUDE_ARGS[@]}")
fi
if [ "$KIND" != command ]; then
  if [ -n "$EVENT" ] || [ -n "$RESTRICTED" ]; then
    [ -n "$CH_RSETTINGS" ] && args+=(--settings "$CH_RSETTINGS")
  else
    [ -n "$CH_SETTINGS" ] && args+=(--settings "$CH_SETTINGS")
  fi
  [ -n "$CH_JOB_MODEL" ] && args+=("--model=$CH_JOB_MODEL")
  args+=(--output-format=stream-json --verbose)
fi

# A retry for the same day finds the earlier attempt's report at the per-day path. It stays with that attempt (its own per-run copy), and this
# attempt starts with none: a report that is there at the end is one this attempt wrote.
if [ -n "$RUN_ID" ]; then
  # when that file is the only copy of the earlier attempt's report (it never made its own), the earlier attempt keeps it
  chx runlog stash-report --id "$id" --ds "$D" --report "$REPORT" ${EVENT:+--hash "$EHASH"} >/dev/null 2>&1 || true
  rm -f "$REPORT"
fi
RAW="$CH_LOGS/.$(basename "$LOG").raw"; ERRF="$CH_LOGS/.$(basename "$LOG").err"; T0=$(date +%s)
cd "$CH_WORKSPACE" || exit 1
echo "$(date '+%F %T') START $id${EVENT:+ event $ETYPE $EHASH} log=$LOG"
# What a script can do without Claude (chronoslib.LOCAL_JOBS): the State Sweep whole, and the overnight check's collecting. A night with
# nothing collected, or whose collecting failed twice, ends with a script too; a night with work goes to Claude, told what is collected.
kit_py() { CLAUDE_PROJECT_DIR="$CH_WORKSPACE" /bin/bash "$CH_WORKSPACE/scripts/talos-py.sh" "$CH_WORKSPACE/scripts/$1"; }
LOCAL=""
[ -n "$RESTRICTED" ] && [ "$CH_LOCAL" = sweep ] && LOCAL=sweep
if [ -n "$RESTRICTED" ] && [ "$CH_LOCAL" = dream ]; then
  write_status running
  dream_collect() { local i; for i in 1 2; do CHRONOS_DREAM_PREFLIGHT=1 kit_py dream/collect.py && return 0; done; return 1; }
  if counts="$(ch_step --group "$CH_TIMEOUT_S" collect dream_collect 2>"$ERRF" </dev/null)"; then
    counts="${counts##*$'\n'}"
    # (a collect.py that does not know this question answers in words: then Claude does the whole night, as before)
    if [[ "$counts" =~ ^COLLECTED\ [0-9]{4}-[0-9]{2}-[0-9]{2}\ notes=[0-9]+\ shards=([0-9]+)$ ]]; then
      if [ "${BASH_REMATCH[1]}" = 0 ]; then LOCAL=empty; else PROMPT="$counts"$'\n'"$PROMPT"; fi
    fi
  else
    LOCAL=failed
  fi
  CH_TIMEOUT_S=$((CH_TIMEOUT_S - $(date +%s) + T0)); [ "$CH_TIMEOUT_S" -ge 60 ] || CH_TIMEOUT_S=60
fi
run_local() {
  local out
  case "$LOCAL" in
    sweep) out="$(kit_py state-sweep.py)" || return 1
      case "${out%%$'\n'*}" in *"nothing to do") out="${out%%$'\n'*}" ;; esac
      printf '%s\n' "$out" ;;
    empty) kit_py dream/digest.py ;;
    *) CHRONOS_DREAM_FAILED=1 kit_py dream/digest.py; return 1 ;;
  esac
}
[ -z "$LOCAL" ] || { KIND=command; RESTRICTED=""; }     # from here on it is judged, logged and counted like a command: no Claude, no tokens
# set -m: the child leads its own process group, so a timeout can signal the whole group (every descendant, re-parented or not), not just
# the children that are still listed under it.
set -m
if [ -n "$LOCAL" ]; then
  run_local > "$RAW" 2>> "$ERRF" < /dev/null &
elif [ "$KIND" = command ]; then
  /bin/bash -c "$CMD" > "$RAW" 2> "$ERRF" < /dev/null &
else
  # A stock dream has its own collection and needs no working notes of Main's. A stock brief does: its prompt does not name the daily log.
  if [ -n "$RESTRICTED" ] && [ "$CH_LOCAL" = dream ]; then
    export CHRONOS_SKIP_CONTINUITY=1
  fi
  "$CH_CLAUDE" "${args[@]}" "$PROMPT" > "$RAW" 2> "$ERRF" < /dev/null &
fi
pid=$!; waited=0; timed_out=""; stalled=""
set +m
# THE LAUNCH WATCHDOG (v0.3.0). This loop lives in the parent, outside the child that may be stuck in the kernel. Until the child has
# written its first byte, no output AND no CPU progress for CH_LAUNCH_TIMEOUT_S means it never launched (a privacy prompt nobody sees):
# kill it by PID, and the run is `stalled`, not `failed`. A command job is exempt (it may be quiet by design).
BYTES=0; CPU=0; IDLE=0; SAWOUT=""
LAUNCHWATCH=1; [ "$KIND" = command ] && LAUNCHWATCH=""
write_status running
while kill -0 "$pid" 2>/dev/null; do
  sleep "$POLL"; waited=$((waited + POLL))
  sz="$(wc -c < "$RAW" 2>/dev/null | tr -d ' ')"; sz="${sz:-0}"
  [ "$sz" -gt 0 ] && SAWOUT=1
  if [ -n "$LAUNCHWATCH" ] && [ -z "$SAWOUT" ]; then
    cpu="$(tree_cpu "$pid")"; cpu="${cpu:-0}"
    if [ "$cpu" != "$CPU" ]; then IDLE=0; else IDLE=$((IDLE + POLL)); fi
    CPU="$cpu"
  fi
  BYTES="$sz"
  write_status running
  if [ -n "$LAUNCHWATCH" ] && [ -z "$SAWOUT" ] && [ "$IDLE" -ge "$CH_LAUNCH_TIMEOUT_S" ]; then
    stalled=1; kids="$(ch_tree "$pid" | tr '\n' ' ')"
    kill -TERM $kids "$pid" 2>/dev/null; sleep 1; kill -KILL $kids "$pid" 2>/dev/null; break
  fi
  if [ "$waited" -ge "$CH_TIMEOUT_S" ]; then
    timed_out=1; kids="$(ch_tree "$pid" | tr '\n' ' ')"     # the tree is listed first: a parent that dies re-parents its children out of reach
    kill -TERM -- "-$pid" 2>/dev/null; pkill -TERM -P "$pid" 2>/dev/null; kill -TERM "$pid" 2>/dev/null
    # anything that ignores TERM, the runner or a grandchild left behind when the runner exits, would outlive the run (and the `wait` below
    # would block and hold the claim): after 10 s, kill -9 the whole process group and every process listed above, even if the runner is gone
    g=0; while { kill -0 "$pid" 2>/dev/null || kill -0 -- "-$pid" 2>/dev/null; } && [ "$g" -lt 10 ]; do sleep 1; g=$((g + 1)); done
    kill -KILL -- "-$pid" 2>/dev/null; kill -KILL $kids "$pid" 2>/dev/null
    break
  fi
done
if [ -n "$stalled" ]; then rc=137; else wait "$pid" 2>/dev/null; rc=$?; fi     # (never `wait` for a child killed mid-stall: it may not die)

record() {  # $1 = schedule|event. Builds $LOG from the stream and logs usage; any failure leaves the raw stream as the log.
  cp "$RAW" "$LOG" 2>/dev/null
  local recout recrc          # (not `rc`: that is the child's exit status, read below)
  recout="$(chx record --run-id "$RUN_ID" --ds "$D" --trigger-kind "$TRIGGER" --claude-bin "$CH_CLAUDE" --launch-stalled "${stalled:-0}" \
    --raw "$RAW" --log "$LOG" --err "$ERRF" --id "$id" --kind "$1" --start "$T0" --end "$(date +%s)" \
    --rc "$rc" --timed-out "$([ -n "$timed_out" ] && echo 1 || echo 0)" --model-flag "$CH_JOB_MODEL" --ttype "$ETYPE" --thash "$EHASH" \
    --marker-path "$RAN" --command "$([ "$KIND" = command ] && echo 1 || echo 0)" --restricted "$([ -n "$RESTRICTED" ] && echo 1 || echo 0)" 2>>"$CH_LOGS/chronos.log")"; recrc=$?
  if [ -n "$LOG_PRIOR" ] && [ -f "$LOG_PRIOR" ]; then          # a 23:59 attempt that found its log taken: what was there first, then this attempt
    { cat "$LOG_PRIOR"; printf '\n----- next attempt -----\n'; cat "$LOG"; } > "$LOG.tmp.$$" 2>/dev/null && mv "$LOG.tmp.$$" "$LOG"
    rm -f "$LOG_PRIOR"
  fi
  [ -z "$recout" ] || printf '%s\n' "$recout"
  return $recrc
}

# A plain clock run is judged by its marker. Restricted and event runs are judged by the recorded result.
if [ -z "$stalled$EVENT$RESTRICTED" ] && [ ! -f "$RAN" ] && { [ -z "$CH_REQUIRE_MARKER" ] || [ "$KIND" = command ]; } && [ "$rc" -eq 0 ] && [ -z "$timed_out" ]; then
  touch "$RAN"
fi
OKREC="$(record "$([ -n "$EVENT" ] && echo event || echo schedule)")" || OKREC=""
case "$OKREC" in
  usage_limited*)
    # the plan's limit, not a launch problem: no block, no `stalled-` marker, no held claim. The row (`record`) wrote the job's hold (`limited-<id>`
    # in the state folder: the tick leaves the job alone until the reset, Run now and an update are not affected), and the claim just goes.
    # What the owner is told is only what is true of this kind of run (`retry_verdict`).
    set -- $OKREC; hold="${2:-0}"; verdict="${3:-manual}"
    case "$verdict" in
      retry) said="It will run again by itself after the limit resets (in about $((hold / 60)) minutes)." ;;
      late) said="Its catch-up window ends before the limit resets, so it will not run by itself today. Open Chronos and press Run now after the reset." ;;
      late_once) said="This is a one-time job and its time window ends before the limit resets, so it will not run by itself. It is still switched on: press Run now after the reset." ;;
      event) said="An event run is not repeated." ;;
      *) said="Press Run now after the limit resets." ;;
    esac
    # the run's own status file keeps `launch_stalled`, the one status every reader knows; its row says why
    write_status launch_stalled
    rm -f "$RAW" "$ERRF"
    echo "$(date '+%F %T') USAGE-LIMITED $id rc=$rc (the plan's usage limit was reached; headless runs are NOT blocked; $verdict, rests ${hold}s)"
    [ "$MODE" = "never" ] || notify_or_queue job_failed "Chronos: $id did not run: the plan's usage limit was reached. Other jobs are not paused. $said Log: $LOG"
    if [ "$hold" -le 0 ] 2>/dev/null && [ -z "$EVENT" ]; then
      # the hold file could not be written (the disk): without it the next tick would start the job again at once, so the claim keeps it for an hour
      echo "$(date '+%F %T') NEEDS-YOU USAGE-HOLD-NOT-WRITTEN $id: the claim holds the job for an hour instead; check that the disk can be written ($CH_STATE)" | tee -a "$LOG"
      hold_claim_for 3600
    else
      release_claim
    fi
    exit 0 ;;
esac

if [ -n "$stalled" ]; then
  # If headless.blocked cannot be made (block_headless), fail loudly: the notice says background runs are NOT paused and the run exits
  # non-zero. The `stalled-` marker (tried on every path, so a Retry never re-runs this day) stops the next tick; when it could not be
  # written either, the claim does (end_stalled_claim).
  if ! block_headless; then
    not_paused_line " (correcting the line above)"
    write_status launch_stalled
    rm -f "$RAW" "$ERRF"
    not_paused_notice
    end_stalled_claim
    exit 1
  fi
  write_status launch_stalled
  rm -f "$RAW" "$ERRF"
  echo "$(date '+%F %T') STALLED $id rc=$rc (no output and no CPU progress for ${CH_LAUNCH_TIMEOUT_S}s; headless runs are blocked)"
  ch_block_notice
  [ "$MODE" = "never" ] || notify job_stalled "Chronos: $id could not start. Claude produced no output and no CPU progress for ${CH_LAUNCH_TIMEOUT_S}s (a launch stall, usually a macOS privacy prompt nobody can see). Background runs are paused until you retry them. Log: $LOG"
  release_claim
  exit 0
fi

# a run that failed because Claude Code found no sign-in: the notice says so, never "permissions" (issue 1780)
signin_note() { [ "${OKREC:-}" = not_signed_in ] && printf ' The Claude sign-in was not found on this Mac. This is not a permissions problem, so do not widen the job'"'"'s permissions: sign in to Claude Code, then press Run now.'; return 0; }

if [ -n "$EVENT" ]; then
  # event run: success = a clean exit inside the watchdog with no error result. Chronos writes the done-marker and the
  # report from the final message; the job itself writes no markers (an event run must not suppress the clock run).
  rm -f "$RAW" "$ERRF"
  if [ "$rc" -eq 0 ] && [ -z "$timed_out" ] && [ "$OKREC" = "ok" ]; then
    echo "$(date '+%F %T') OK $id event $EHASH rc=$rc"
    touch "$RAN"; cp "$LOG" "$REPORT" 2>/dev/null
    if [ "$MODE" = "always" ]; then
      body=""; [ -f "$REPORT" ] && body="$(head -c 700 "$REPORT")"
      notify_or_queue job_ok "Chronos: $id handled a $ETYPE event.${body:+ }$body"
    fi
  else
    echo "$(date '+%F %T') FAIL $id event $EHASH rc=$rc timed_out=${timed_out:-0}"
    [ "$MODE" = "never" ] || notify job_failed "Chronos: $id event run ($ETYPE $EHASH) did not finish (exit $rc${timed_out:+, killed by the watchdog}).$(signin_note) Log: $LOG"
  fi
  [ -n "$RUN_ID" ] && [ -f "$REPORT" ] && cp "$REPORT" "$CH_STATE/reports/$id-$D-$RUN_ID.md" 2>/dev/null
  if [ -f "$RAN" ] && [ "$rc" -eq 0 ] && [ -z "$timed_out" ]; then write_status ok; elif [ -n "$timed_out" ]; then write_status timed_out; else write_status failed; fi
  release_claim
  exit 0
fi

# clock run. success = the job wrote its done-marker, or (unless require_marker) the process exited 0 on its own
if [ -n "$RESTRICTED" ]; then
  # restricted run: the job has no way to write a marker or a report. Success = a clean exit inside the watchdog with no
  # error result (require_marker cannot apply: nothing but Chronos may write the marker). Chronos writes the report.
  # (OKREC must be exactly "ok": a record step that crashed prints nothing, and "nothing" is not success)
  if [ ! -f "$RAN" ] && [ "$rc" -eq 0 ] && [ -z "$timed_out" ] && [ "$OKREC" = "ok" ]; then touch "$RAN"; cp "$LOG" "$REPORT" 2>/dev/null; fi
fi
# a script that ran in Claude's place: its whole output is the report, also when it says what failed
[ -n "$LOCAL" ] && [ -s "$RAW" ] && cp "$RAW" "$REPORT" 2>/dev/null
rm -f "$RAW" "$ERRF"
# a command writes no report of its own: the tail of its output is the report (notices and notify=always show it)
if [ -z "$LOCAL" ] && [ "$KIND" = command ] && [ -f "$RAN" ]; then tail -n 40 "$LOG" > "$REPORT" 2>/dev/null || true; fi

if [ -f "$RAN" ]; then
  echo "$(date '+%F %T') OK $id rc=$rc"
  chx notice "$id" "$D" "$LOG" "$REPORT" ok 2>&1 || true
  chx disable-once "$id" "$D" 2>&1 || true     # one-shot jobs switch themselves off
  if [ "$MODE" = "always" ]; then
    body=""; [ -f "$REPORT" ] && body="$(head -c 700 "$REPORT")"
    notify_or_queue job_ok "Chronos: $id finished.${body:+ }$body"
  fi
else
  touch "$FAILED"
  echo "$(date '+%F %T') FAIL $id rc=$rc timed_out=${timed_out:-0}"
  chx notice "$id" "$D" "$LOG" "$REPORT" failed 2>&1 || true
  [ "$MODE" = "never" ] || notify job_failed "Chronos: $id did not finish (exit $rc${timed_out:+, killed by the watchdog}).$(signin_note) Log: $LOG"
fi
[ -n "$RUN_ID" ] && [ -f "$REPORT" ] && cp "$REPORT" "$CH_STATE/reports/$id-$D-$RUN_ID.md" 2>/dev/null     # v0.3.0: one report per run; the per-day path stays a copy of the latest
if [ -f "$RAN" ]; then write_status ok; elif [ -n "$timed_out" ]; then write_status timed_out; else write_status failed; fi
release_claim
exit 0
