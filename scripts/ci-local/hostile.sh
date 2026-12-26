# The hostile nightly's conditions (docs/CI-MACHINES.md, "The hostile nightly"), sourced by ci-local.sh only when CI_HOSTILE=1.
# shellcheck shell=bash
# The run tests main under conditions the normal runs never see, to find time bombs and environment assumptions before users
# do: the clock about 30 days ahead, a far time zone, a temp folder reached through a symlink with a space in its path, and CPU load. One more
# condition changes from night to night (CI_HOSTILE_EXTRA), one at a time, so a red names its cause. Every condition is
# said in the run's log and written to <cache>/hostile/<sha7>.conditions, which the alert step copies into the report.
#
#   ci_hostile_setup <cache> <sha7> [<logs dir>]  before the slot's temp folder is made: picks the conditions, sets CI_TMP_BASE, says
#                                    them; a copy of the file goes beside the job logs too (<logs dir>/<sha7>-hostile.conditions), which
#                                    the report falls back on: the one in <cache>/hostile/ was missing from the report of ba70855 (the
#                                    run's .load beside it was there), and the job logs are what the report already reads for the rest
#   ci_hostile_env                   in each job's shell: exports the clock shift and the time zone to everything the job runs, and makes
#                                    the night's extra condition
#   ci_hostile_noclock               in a subshell, for the nyx job's commands: takes the clock shift back out (the zone stays), because
#                                    Postgres's now() is not shifted and every JS-date-against-DB-date test would be 30 days off
#   ci_hostile_with_load <locks> <cmd...>  ci_mutex's suites hold: <cmd> with a CPU burner beside it (scripts/cpu-burn.sh, half
#                                    the cores, at most 600 s, under the group time limit), stopped and checked when <cmd> ends
CI_HOSTILE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CI_HOSTILE_CLOCK_MS=2592000000 # 30 days
CI_HOSTILE_FILE="" CI_HOSTILE_TZ="" CI_HOSTILE_EXTRA=""

ci_hostile_setup() {
  local cache="$1" short="$2" logs="${3:-}" shim="$CI_HOSTILE_DIR/hostile-clock.cjs" cores
  mkdir -p "$cache/hostile" || return 1
  CI_HOSTILE_FILE="$cache/hostile/$short"
  : > "$CI_HOSTILE_FILE.load" || return 1
  # far from UTC on both sides, a different one on alternate days of the month: UTC+14 on odd days, UTC-11 on even ones
  case "$(date -u +%d)" in *[13579]) CI_HOSTILE_TZ=Pacific/Kiritimati ;; *) CI_HOSTILE_TZ=Pacific/Pago_Pago ;; esac
  # one extra a night, in turn (three nights against the zone's two, so each extra meets both zones)
  case $(($(date +%s) / 86400 % 3)) in 0) CI_HOSTILE_EXTRA=session ;; 1) CI_HOSTILE_EXTRA=push-path ;; *) CI_HOSTILE_EXTRA=none ;; esac
  # a temp base with a space in its path, under the cache (not /tmp, not /var/folders), that is a LINK to a real folder next to it:
  # a Mac's default temp folder (/var/folders/...) is behind a link too, so a test that compares a path as written with the real
  # one (process.cwd, realpath) fails there and nowhere else (#2055). The slot's temp folder inside it is emptied first, by its own
  # path; rm never follows the link itself, only the slot folder below it goes.
  CI_TMP_BASE="$cache/hostile tmp"
  local real="$cache/hostile tmp real"
  mkdir -p "$real" || return 1
  # a link that already points at the real folder stays as it is: replacing it would leave a moment with no link, for a second
  # run that shares the cache
  if [ -L "$CI_TMP_BASE" ] && [ "$(readlink "$CI_TMP_BASE")" = "$real" ]; then :
  else
    if [ -L "$CI_TMP_BASE" ]; then rm -f "$CI_TMP_BASE" || return 1
    elif [ -e "$CI_TMP_BASE" ]; then { chmod -R u+w "$CI_TMP_BASE" 2>/dev/null; rm -rf "$CI_TMP_BASE"; } || return 1 # a real folder from an older run
    fi
    ln -s "$real" "$CI_TMP_BASE" || return 1
  fi
  # NODE_OPTIONS is split on spaces, so the preload's path must have none (the runner's checkout never has)
  case "$shim" in *[[:space:]]*) CI_HOSTILE_CLOCK_MS=0 ;; esac
  cores=$(($(getconf _NPROCESSORS_ONLN 2>/dev/null || sysctl -n hw.logicalcpu 2>/dev/null || echo 2) / 2))
  [ "$cores" -ge 1 ] || cores=1
  CI_HOSTILE_CORES="$cores"
  {
    if [ "$CI_HOSTILE_CLOCK_MS" != 0 ]; then
      echo "clock: +30 days for JavaScript (Date.now and new Date, through NODE_OPTIONS=--require and BUN_OPTIONS=--preload of scripts/ci-local/hostile-clock.cjs); file times as fs reports them move with it (the disk is not changed); not shifted: timers, performance.now, Swift, the shell's date, python, HTTP Date headers, vm contexts, children with a clean environment, bun's worker threads"
      echo "clock exception: the nyx job runs WITHOUT the clock shift (its tests compare JavaScript dates with Postgres's now(), which is not shifted: 30 days off, issue #1570); its time zone is still changed"
    else
      echo "clock: NOT shifted (the preload's path has a space: $shim)"
    fi
    echo "time zone: TZ=$CI_HOSTILE_TZ ($(TZ=$CI_HOSTILE_TZ date +%z)), for every process the jobs start"
    echo "temp folder: TMPDIR under '$CI_TMP_BASE' (a link to '$real', and a space in the path, emptied first)"
    case "$CI_HOSTILE_EXTRA" in
      session) echo "extra tonight: no session variables (CLAUDE*, TALOS_APP_* and the like; set here before: $(ci_hostile_session_vars | tr '\n' ' ' | sed 's/^$/none/; s/ $//'))" ;;
      push-path) echo "extra tonight: git's own folder first on PATH, as in a push hook ($(git --exec-path))" ;;
      *) echo "extra tonight: none (compare with the two nights before: no session variables, and git's folder first on PATH)" ;;
    esac
    echo "load: $cores CPU burner(s) (half the cores, scripts/cpu-burn.sh) while this run holds the heavy lock, at most 600 s per hold"
  } > "$CI_HOSTILE_FILE.conditions" || return 1
  # a failed copy loses nothing the run needs: the file above is the record, this is its spare
  [ -z "$logs" ] || cp -f "$CI_HOSTILE_FILE.conditions" "$logs/$short-hostile.conditions" 2>/dev/null ||
    echo "ci-local: hostile: could not keep a copy of the conditions beside the job logs ($logs/$short-hostile.conditions)"
  sed 's/^/ci-local: hostile: /' "$CI_HOSTILE_FILE.conditions"
}

# A Claude or Talos session's own variables, by name; never the TALOS_* ones CI sets for its locks, slots and limits.
ci_hostile_session_vars() {
  compgen -e | grep -E '^(CLAUDE|TALOS_APP_|TALOS_THREAD|TALOS_SESSION_ROLE$|TALOS_AGENT_DIR$|TALOS_HOME$)'
  return 0
}

ci_hostile_env() {
  local v
  export TZ="$CI_HOSTILE_TZ"
  case "$CI_HOSTILE_EXTRA" in
    session) for v in $(ci_hostile_session_vars); do unset "$v"; done ;;
    push-path) PATH="$(git --exec-path):$PATH"; export PATH ;;
  esac
  [ "$CI_HOSTILE_CLOCK_MS" != 0 ] || return 0
  local shim="$CI_HOSTILE_DIR/hostile-clock.cjs"
  export TALOS_HOSTILE_CLOCK_MS="$CI_HOSTILE_CLOCK_MS"
  export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--require=$shim" BUN_OPTIONS="${BUN_OPTIONS:+$BUN_OPTIONS }--preload=$shim"
}

# For the nyx job (jobs-nyx.sh nyx_exec): call it in a subshell, so the jobs that follow in the group keep the shift. Removes the
# shim from both preload variables and the shift itself; TZ is left alone.
ci_hostile_noclock() {
  local shim="$CI_HOSTILE_DIR/hostile-clock.cjs"
  unset TALOS_HOSTILE_CLOCK_MS
  NODE_OPTIONS="${NODE_OPTIONS:-}" BUN_OPTIONS="${BUN_OPTIONS:-}" # set -u: either may be unset (no shift was exported)
  NODE_OPTIONS="${NODE_OPTIONS//"--require=$shim"/}" BUN_OPTIONS="${BUN_OPTIONS//"--preload=$shim"/}" # quoted: the path is text, not a pattern
  NODE_OPTIONS="$(printf '%s' "$NODE_OPTIONS" | tr -s ' ' | sed 's/^ //; s/ $//')" # squeeze the spaces the removal left
  BUN_OPTIONS="$(printf '%s' "$BUN_OPTIONS" | tr -s ' ' | sed 's/^ //; s/ $//')"
  [ -n "$NODE_OPTIONS" ] || unset NODE_OPTIONS
  [ -n "$BUN_OPTIONS" ] || unset BUN_OPTIONS
  return 0
}

# The burner is scripts/cpu-burn.sh (the one sanctioned load), started inside this hold: it asks heavy-lock.sh whether it runs
# in the holder (TALOS_CI_CACHE points it at this run's locks) and refuses at once otherwise (HEAVY_LOCK_TIMEOUT=1), so it
# never burns while a push run or a gate holds the lock. Around it, the group time limit (600 s; TERM, then KILL after 5 s).
CI_HOSTILE_LIMIT='$t=shift; $p=fork; if(!$p){setpgrp(0,0); exec @ARGV} $SIG{ALRM}=sub{kill "TERM",-$p; sleep 5; kill "KILL",-$p; exit 142}; alarm $t; waitpid($p,0); exit($? & 127 ? 128+($? & 127) : $? >> 8)'
ci_hostile_with_load() {
  local locks="$1" err pid rc
  shift
  err="$(mktemp "${TMPDIR:-/tmp}/hostile-burn.XXXXXX")" || { "$@"; return; }
  TALOS_CI_CACHE="$(dirname "$locks")" HEAVY_LOCK_TIMEOUT=1 perl -e "$CI_HOSTILE_LIMIT" 600 \
    bash "${CI_HOSTILE_BURN:-$CI_HOSTILE_DIR/../cpu-burn.sh}" --cores "${CI_HOSTILE_CORES:-1}" --seconds 600 -- sleep 600 \
    </dev/null >/dev/null 2>"$err" &
  pid=$!
  "$@"
  rc=$?
  ci_hostile_burn_stop "$pid" "$err"
  rm -f "$err"
  return $rc
}
# ci_hostile_burn_stop <perl pid> <burner's stderr>: TERM to the burner (the perl's child; it stops its burners itself), then a
# look by process group that nothing of it is left (any left are KILLed), one line in the run's load record and on stderr.
ci_hostile_burn_stop() {
  local pid="$1" err="$2" kid="" g n=0 left="" line
  # it says its burners' group once they are up; wait for that (or for it to end, refused) so a stop never lands mid-start
  while kill -0 "$pid" 2>/dev/null && ! grep -q 'burners (group ' "$err" 2>/dev/null && [ "$n" -lt 100 ]; do sleep 0.1; n=$((n + 1)); done
  kid="$(pgrep -P "$pid" 2>/dev/null | head -1)"
  [ -z "$kid" ] || kill -TERM "$kid" 2>/dev/null
  wait "$pid" 2>/dev/null
  g="$(sed -n 's/.*burners (group \([0-9][0-9]*\)).*/\1/p' "$err" | head -1)"
  for n in $g $kid; do
    if kill -0 -- "-$n" 2>/dev/null; then left="$left $n"; kill -KILL -- "-$n" 2>/dev/null; fi
  done
  if [ -z "$g" ]; then line="load: not applied to this hold ($(grep -m1 'cpu-burn' "$err" 2>/dev/null || echo 'the burner did not start'))"
  elif [ -n "$left" ]; then line="load: burner stopped; group(s)$left were still there and were killed"
  else line="load: burner stopped, none left (group $g)"; fi
  echo "ci-local: hostile: $line" >&2
  [ -z "$CI_HOSTILE_FILE" ] || echo "$line" >> "$CI_HOSTILE_FILE.load"
}
