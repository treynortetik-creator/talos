# chronos-deadline.sh: `ch_step`, a deadline enforced from OUTSIDE the process. Sourced by chronos-tick.sh.
#
# Why not signal.alarm inside Python: an in-process handler runs only after a blocked syscall returns, and the stall seen on
# macOS is a thread stuck in the kernel in open(), waiting on a privacy (TCC) check nobody sees. kill -9 from a separate
# process cannot be blocked. There is no `timeout` binary on stock macOS, and none is needed.
#
#   ch_step [--group] <seconds> <label> <command> [args...]
#
# Runs the command as a child (its stdout and stderr pass straight through, so $(...) capture works), and a watchdog in the
# background sends it kill -9 after <seconds>, logging "DEADLINE <label>" to $CH_LOGS/chronos.log. Returns the command's exit
# status (137 when it was killed). The watchdog is stopped as soon as the command finishes, so none outlives its step.
# With --group, give the command its own process group. On timeout or interruption, send TERM for cleanup, then KILL any
# remaining members, including reparented children. A group deadline returns 137 even if the installer exits during cleanup.
# ch_find_py: the python3 Chronos runs, decided from paths alone and never by running a candidate. On a Mac without Apple's command
# line tools /usr/bin/python3 is a stub that opens an install dialog when run (the tick runs every 5 minutes). TALOS_PYTHON (the
# Talos app's own python3, an absolute path) wins; else the python3 on PATH, unless it is that stub (Darwin, `xcode-select -p`
# fails). Prints the path, or nothing and returns 1. TALOS_TEST_SHIM_PYTHON names the stub path in tests only.
# A copy of kit/scripts/_talos_py.sh talos_py, inlined: Chronos does not depend on the kit's folders.
ch_find_py() {
  local p="${TALOS_PYTHON:-}"
  if [ -f "$p" ] && [ -x "$p" ]; then printf "%s\n" "$p"; return 0; fi
  p="$(command -v python3 2>/dev/null)" || return 1
  [ -n "$p" ] || return 1
  if [ "$p" -ef "${TALOS_TEST_SHIM_PYTHON:-/usr/bin/python3}" ] && [ "$(uname)" = Darwin ]; then
    # the stub (that path, a link to it, or a spelling like /usr/bin//python3) unless xcode-select says the tools are there;
    # no xcode-select to ask counts as the stub
    command -v xcode-select >/dev/null 2>&1 && xcode-select -p >/dev/null 2>&1 || return 1
  fi
  printf "%s\n" "$p"
}

# ch_tree <pid>: every descendant of <pid>, deepest first (so a killed parent cannot re-parent a child out of reach). Kill by PID only.
ch_tree() {
  local k
  for k in $(pgrep -P "$1" 2>/dev/null); do ch_tree "$k"; echo "$k"; done
}

ch_deadline_log() {
  echo "$(date '+%F %T') DEADLINE $2 (no answer in ${1}s; killed)" >> "${CH_LOGS:-/dev/null}/chronos.log" 2>/dev/null
}

ch_stop_group() {
  kill -TERM -- "-$1" 2>/dev/null || return 1
  sleep 2
  kill -KILL -- "-$1" 2>/dev/null || :
}

ch_group_step() (
  local secs="$1" label="$2" c w="" interrupted=0 rc=0 watchdog_rc=0
  shift 2
  # Bash can ignore INT in a background subshell with job control off. Forward it from this foreground shell.
  trap 'interrupted=1; [ -z "$w" ] || kill -TERM "$w" 2>/dev/null || :' HUP INT TERM
  set -m
  "$@" &
  c=$!
  set +m
  (
    local sp="" stopped=0
    trap 'stopped=1; [ -z "$sp" ] || kill "$sp" 2>/dev/null || :' HUP INT TERM
    sleep "$secs" &
    sp=$!
    [ "$stopped" = 0 ] || kill "$sp" 2>/dev/null || :
    wait "$sp" || :
    # Keep a second signal from shortening rollback. The kit updater allows five seconds before its KILL.
    trap '' HUP INT TERM
    if ch_stop_group "$c" && [ "$stopped" = 0 ]; then
      ch_deadline_log "$secs" "$label"
      exit 137
    fi
    exit 0
  ) >/dev/null 2>&1 &
  w=$!
  if [ "$interrupted" = 0 ]; then
    wait "$c" 2>/dev/null || rc=$?
  fi
  trap '' HUP INT TERM
  kill -TERM "$w" 2>/dev/null || :
  wait "$w" 2>/dev/null || watchdog_rc=$?
  # A very fast command can leave a child behind if the watchdog was stopped before setting its traps.
  case "$watchdog_rc" in 0|137) ;; *) ch_stop_group "$c" || : ;; esac
  wait "$c" 2>/dev/null || :
  [ "$watchdog_rc" = 137 ] && return 137
  return "$rc"
)

ch_step() {
  if [ "$1" = --group ]; then shift; ch_group_step "$@"; return $?; fi
  local c w
  local secs="$1" label="$2"
  shift 2
  "$@" &
  c=$!
  (
    sleep "$secs" >/dev/null 2>&1 &
    local sp=$!
    trap 'kill "$sp" 2>/dev/null; exit 0' TERM
    wait "$sp"
    kids="$(ch_tree "$c" | tr '\n' ' ') $c"
    if kill -9 -- $kids 2>/dev/null; then
      ch_deadline_log "$secs" "$label"
    fi
  ) >/dev/null 2>&1 &
  w=$!
  local rc=0
  wait "$c" || rc=$?
  kill "$w" 2>/dev/null
  wait "$w" 2>/dev/null
  return $rc
}

# ch_block_notice: tells the owner, once per block, that headless runs are paused. One plain line, sent with no job named (CHRONOS_JOB unset), so
# the notify command posts to the owner's own thread and not to the stalled job's. headless.blocked.notified holds the `since` of the block that was
# told (a block keeps its first `since` while it lasts, so a later stall or a failed Retry is the same block and is not told again); it is written
# only after the send succeeded, so a failed send (the hub is down for ~100 s while Main restarts) is tried again by the next run or tick, until it
# has gone out once. When the block is gone the marker goes too, so the next block is told even if it starts in the same second.
# One sender at a time (an atomic mkdir; a lock older than 3 min is a dead sender's). The send is a ch_step, in strict mode: chronos-notify exits
# 3 when it cannot read its config and 4 when no notify command is set, and neither is "sent". Cases that no retry can fix right away (no command
# set, a marker that cannot be written) keep the lock dated an hour ahead, so the line is neither repeated nor logged on every tick.
ch_block_notice() {
  local b="$CH_HOME/headless.blocked" m="$CH_HOME/headless.blocked.notified" lock="$CH_HOME/headless.blocked.notify-lock" since jid msg rc
  if [ ! -e "$b" ]; then rm -f "$m" 2>/dev/null; rmdir "$lock" 2>/dev/null; return 0; fi     # no block: the next one is told afresh, and a resting lock is let go
  since="$(sed -nE 's/.*"since": ?"([^"]*)".*/\1/p' "$b" 2>/dev/null | head -1)"; since="${since:-unknown}"
  [ "$(cat "$m" 2>/dev/null)" = "$since" ] && return 0
  [ -n "$(find "$lock" -maxdepth 0 -mmin +3 2>/dev/null)" ] && rmdir "$lock" 2>/dev/null
  mkdir "$lock" 2>/dev/null || return 0
  if [ "$(cat "$m" 2>/dev/null)" != "$since" ]; then
    jid="$(sed -nE 's/.*"id": ?"([a-z0-9-]*)".*/\1/p' "$b" 2>/dev/null | head -1)"
    msg="Chronos: background runs are paused since ${since:11:5} on ${since:0:10}${jid:+, after $jid could not start}. Scheduled Claude jobs will not run until you retry: open Chronos and press Retry. Command jobs still run."
    ( unset CHRONOS_JOB; CHRONOS_NOTIFY_STRICT=1 CHRONOS_EVENT=headless_blocked ch_step "${CH_STEP_DEADLINE_S:-60}" notify "$DIR/chronos-notify" "$msg" ) >/dev/null 2>&1
    rc=$?
    case "$rc" in
      0)
        if ! printf '%s' "$since" > "$m" 2>/dev/null; then
          echo "$(date '+%F %T') NOTIFY-MARKER-FAILED headless_blocked notice was sent but its marker ($m) cannot be written; not sending it again for an hour, check that the folder can be written" >> "${CH_LOGS:-/dev/null}/chronos.log" 2>/dev/null
          ch_lock_rest "$lock" 3600; return 0
        fi ;;
      4)
        echo "$(date '+%F %T') NOTIFY-UNCONFIGURED headless_blocked notice NOT sent: no notify command is set, so Chronos cannot tell you; set one in config.json (checked again in an hour)" >> "${CH_LOGS:-/dev/null}/chronos.log" 2>/dev/null
        ch_lock_rest "$lock" 3600; return 0 ;;
      3)
        echo "$(date '+%F %T') NOTIFY-FAILED headless_blocked notice: the config could not be read (tried again on a later tick)" >> "${CH_LOGS:-/dev/null}/chronos.log" 2>/dev/null ;;
      *)
        echo "$(date '+%F %T') NOTIFY-FAILED headless_blocked notice (exit $rc; tried again on a later tick)" >> "${CH_LOGS:-/dev/null}/chronos.log" 2>/dev/null ;;
    esac
  fi
  rmdir "$lock" 2>/dev/null
  return 0
}

# ch_lock_rest <lock folder> <seconds>: keep the sender's lock and date it that far ahead, so ch_block_notice's 3-minute stale rule frees it
# only after the rest. Touching a folder we own needs no write permission on the folder it sits in.
ch_lock_rest() {
  "${PYBIN:-$(ch_find_py)}" -c 'import os,sys,time; t=time.time()+int(sys.argv[2]); os.utime(sys.argv[1],(t,t))' "$1" "$2" 2>/dev/null
}
