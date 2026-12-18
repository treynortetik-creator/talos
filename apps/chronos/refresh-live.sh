#!/bin/bash
# refresh-live.sh: bring the INSTALLED Chronos (the copy in ~/.local/share/chronos) up to this checkout's apps/chronos. Talos's own updates call
# it after they moved the checkout (talos-update.py, the Mac app's auto-update-apply.sh); you can run it by hand too. It says ONE plain line when
# it did something or could not, and nothing when there was nothing to do. There are three lines, and only three:
#   A  The scheduler was updated too.
#   B  The scheduler wasn't updated this time (<a job was running | couldn't check | another update was doing it | couldn't read its settings>).
#      It'll try again on the next update.
#   C  The scheduler didn't finish updating (<its installer stopped>). Your Talos update is fine. Details: <the log>.
# Everything else (the reason in full, the exit code, the command to run by hand with its options) goes to the log, ~/.config/talos/
# chronos-refresh.log, and to stderr, never into that line. A hold lifted from an earlier refresh is only logged.
#
#   refresh-live.sh
#
# What it decides, in this order (each "no" ends it silently):
#   1. Chronos is installed and is Talos's own for this checkout: the kit's record (~/.config/talos/chronos-dir) names this apps/chronos,
#      ~/.local/share/chronos/bin/chronos and the config exist, and the live copy is not the checkout itself.
#   2. The scheduler runs from that copy: the tick's launchd plist (a Mac) or systemd unit (Linux) names ~/.local/share/chronos. A Chronos that
#      launchd runs from the checkout is never moved onto a copy.
#   3. The copy differs from this checkout: bin lib ui hooks examples systemd (the folders install.sh copies), __pycache__ left out. This is
#      the whole test, so a refresh that was skipped or failed is caught up by the next update, and so is a copy that was already old.
# Then, keeping how it was installed (a refresh never changes that): --no-ui when no UI agent is installed (a Mac) or on Linux (no UI service
# there), --no-load when the tick is not loaded, and the config's workspace and ui_port. A config it cannot read means the options cannot be known:
# no refresh, said plainly.
# New starts are held while the files are replaced: `chronos hold` makes the PAUSED marker the tick already honours (an owner's own PAUSED is
# never touched; a hold left by a killed refresh is taken over after an hour), the refresh waits a moment for a tick that was mid-pass, asks
# `chronos busy` (every live claim: clock runs, Run now, trigger event runs) and replaces nothing under a running job. Each question has a
# deadline (a stuck one is "could not tell", never a hang). The hold is lifted on every way out.
# Then `install.sh --copy --quiet` with those options, and one line. It ALWAYS exits 0: a Chronos that was not refreshed never fails the update.
#
# A scheduler still running from the clone an older kit made (~/.local/share/talos/chronos, see old-clone.sh) is handled first (step 0): an
# UNCHANGED clone is moved onto this checkout's apps/chronos (same hold, same busy check, then the installer, the tick, the agent hook and
# the record, in that order; the old clone is never deleted) and the owner is told in one line. A CHANGED clone is never moved: the owner is
# told once what is different and the update goes on without it. A move that died after the record (the tick or the agent's session hook still names the clone) is
# done again. With CHRONOS_OLD_CLONE_UNSEEN=1 (the Mac auto-update, whose output only goes to a log) nothing is recorded as told.
#
# Environment: HOME, XDG_CONFIG_HOME, CHRONOS_CONFIG, CHRONOS_LAUNCHAGENTS_DIR and CHRONOS_SYSTEMD_DIR as the installer reads them. With
# CHRONOS_TEST_MODE=1 only: CHRONOS_REFRESH_OS (a stand-in OS), CHRONOS_LAUNCHCTL, CHRONOS_SYSTEMCTL, CHRONOS_REFRESH_DEADLINE_S,
# and CHRONOS_REFRESH_INSTALL_DEADLINE_S.
# macOS bash 3.2 safe: no GNU-only tools, no readlink -f, no mapfile, no timeout.
set -u

SRC="$(cd "$(dirname "$0")" && pwd -P)" || exit 0
LIVE="$HOME/.local/share/chronos"
# the home folder with its links resolved: a path made with pwd -P (macOS: /var is a link to /private/var) must still match it
HOMEP="$(cd "$HOME" 2>/dev/null && pwd -P || printf '%s' "$HOME")"
CFG="${CHRONOS_CONFIG:-$HOME/.config/chronos/config.json}"
OS="$(uname -s)"
LCTL=launchctl; SCTL=systemctl; DL=20
# The kit updater limits the whole refresh to 300 seconds. Leave room for four 20-second checks
# (stale unhold, hold, busy, final unhold), the two-second tick wait and two seconds for installer rollback.
INSTALL_DL=210
LOG="${XDG_CONFIG_HOME:-$HOME/.config}/talos/chronos-refresh.log"
log() { mkdir -p "$(dirname "$LOG")" 2>/dev/null; printf '%s %s\n' "$(date '+%F %T')" "$*" >> "$LOG" 2>/dev/null; }
detail() { log "$@"; printf 'chronos refresh: %s\n' "$*" >&2; }                  # the log, and stderr where the agent reads it
lineA() { echo "The scheduler was updated too."; }
lineB() { echo "The scheduler wasn't updated this time ($1). It'll try again on the next update."; }
lineC() { echo "The scheduler didn't finish updating ($1). Your Talos update is fine. Details: $LOG."; }
if [ "${CHRONOS_TEST_MODE:-}" = 1 ]; then
  OS="${CHRONOS_REFRESH_OS:-$OS}"; LCTL="${CHRONOS_LAUNCHCTL:-launchctl}"; SCTL="${CHRONOS_SYSTEMCTL:-systemctl}"; DL="${CHRONOS_REFRESH_DEADLINE_S:-20}"
  INSTALL_DL="${CHRONOS_REFRESH_INSTALL_DEADLINE_S:-$INSTALL_DL}"
fi

# A hold left by a refresh that was killed before it could lift it (its note, minutes old) is lifted FIRST, whatever else this run finds
# to do, so a crash can never leave the scheduler paused for good. (The tick lifts it too, at its next pass.)
export CHRONOS_CONFIG="$CFG"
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
PY="$(ch_find_py || true)"
CH_LOGS=/dev/null
if [ -n "$PY" ] && [ -f "$CFG" ] && [ -f "$SRC/bin/chronos-deadline.sh" ]; then
  . "$SRC/bin/chronos-deadline.sh"
  if [ "$(ch_step "$DL" unhold-stale "$PY" "$SRC/bin/chronos" unhold --stale-min 10 2>/dev/null)" = LIFTED ]; then
    log "the scheduler was left paused by an earlier refresh that didn't finish; the hold was lifted and it is running again"
  fi
fi

# 0. the clone an older kit made (apps/chronos/old-clone.sh decides; refresh-live.sh, kit/install.sh and the root ./install.sh all use it)
REC_FILE="${XDG_CONFIG_HOME:-$HOME/.config}/talos/chronos-dir"
REC="$(cat "$REC_FILE" 2>/dev/null || true)"
if [ "$OS" = Darwin ]; then TICKFILE="${CHRONOS_LAUNCHAGENTS_DIR:-$HOME/Library/LaunchAgents}/io.github.chronos.tick.plist"
else TICKFILE="${CHRONOS_SYSTEMD_DIR:-$HOME/.config/systemd/user}/chronos-tick.service"; fi
OLDMODE=0; OLDDIR=""; OLDHOOKONLY=0
# the folder the scheduler runs from once it is on this checkout (a Mac keeps a copy of a Desktop, Documents or Downloads checkout)
case "$OS" in
  Darwin) case "$SRC" in "$HOME/Desktop"/*|"$HOME/Documents"/*|"$HOME/Downloads"/*|"$HOMEP/Desktop"/*|"$HOMEP/Documents"/*|"$HOMEP/Downloads"/*) NEWRUN="$LIVE" ;; *) NEWRUN="$SRC" ;; esac ;;
  *) NEWRUN="$LIVE" ;;
esac
if [ -f "$SRC/old-clone.sh" ] && [ -n "$REC" ] && [ -f "$CFG" ]; then
  . "$SRC/old-clone.sh"
  OLDDIR="$(chronos_old_clone_dir)"
  if [ "$REC" = "$OLDDIR" ] || { [ -d "$REC" ] && [ "$(cd "$REC" 2>/dev/null && pwd -P)" = "$(cd "$OLDDIR" 2>/dev/null && pwd -P)" ]; }; then OLDMODE=1
  elif [ "$(cd "$REC" 2>/dev/null && pwd -P)" = "$SRC" ]; then
    # moved only in part: the tick, or the agent's session hook, still names the old clone
    AGENTDIR0="$(cat "${XDG_CONFIG_HOME:-$HOME/.config}/talos/agent-dir" 2>/dev/null || true)"
    if grep -qF "$OLDDIR/bin/chronos-tick.sh" "$TICKFILE" 2>/dev/null; then OLDMODE=2
    elif [ -n "$AGENTDIR0" ] && grep -qF "$OLDDIR/hooks/" "$AGENTDIR0/.claude/settings.json" 2>/dev/null; then OLDMODE=2; OLDHOOKONLY=1; fi
  fi
  if [ "$OLDMODE" != 0 ]; then
    OLDST="$(chronos_old_clone_state "$OLDDIR")"
    case "$OLDST" in
      none) OLDMODE=0 ;;
      unchanged)
        if [ "$OLDHOOKONLY" = 1 ]; then
          # the scheduler already runs from this checkout; only the agent's session hook still names the old clone: point it here and say
          # nothing (nothing moved now, so nothing to tell about deleting)
          TJ0="$SRC/../../kit/scripts/talos-jobs.py"
          if [ -n "$PY" ] && [ -f "$TJ0" ] && [ -f "$NEWRUN/hooks/chronos-session-start.py" ]; then
            if hout="$("$PY" "$TJ0" hook-add --agent-dir "$AGENTDIR0" --chronos-dir "$NEWRUN" --replace-from "$OLDDIR" 2>&1)"; then log "the agent's session hook was pointed at $NEWRUN (it still named the old copy)"
            else detail "the agent's session hook was not re-pointed: $hout. It will be tried again on the next update."; fi
          fi
          # the normal refresh of the live copy still runs, so a hook that keeps failing never holds back scheduler fixes
          OLDMODE=0
        fi ;;
      unknown:*)
        # a stale hook alone is no reason to say anything about the old copy: the normal refresh goes on
        if [ "$OLDHOOKONLY" = 1 ]; then OLDMODE=0
        else
          chronos_old_clone_unknown_words "${OLDST#unknown: }"
          detail "the old scheduler copy was left where it is (${OLDST})"
          exit 0
        fi ;;
      *)
        if [ "$OLDHOOKONLY" = 1 ]; then OLDMODE=0
        else
          if chronos_old_clone_told_once "${OLDST#changed: }"; then chronos_old_clone_changed_words "${OLDST#changed: }"; fi
          detail "the old scheduler copy was left where it is (${OLDST})"
          exit 0
        fi ;;
    esac
  fi
fi

if [ "$OLDMODE" = 0 ]; then
# 1. installed, and Talos's own for this checkout
REC="$(cat "${XDG_CONFIG_HOME:-$HOME/.config}/talos/chronos-dir" 2>/dev/null || true)"
[ -n "$REC" ] || exit 0
RECP="$(cd "$REC" 2>/dev/null && pwd -P)" || exit 0
[ "$RECP" = "$SRC" ] || exit 0                                  # another Chronos than this checkout's: not ours to change
[ -f "$LIVE/bin/chronos" ] && [ -f "$CFG" ] || exit 0           # not installed as a copy: nothing to refresh
[ "$(cd "$LIVE" && pwd -P)" != "$SRC" ] || exit 0               # the checkout itself is the live copy: it was refreshed by the update

# 2. the scheduler runs from the copy
grep -qF "$LIVE/bin/chronos-tick.sh" "$TICKFILE" 2>/dev/null || exit 0

# 3. the copy differs from the checkout
differs=0
for d in bin lib ui hooks examples systemd; do
  diff -rq -x __pycache__ "$SRC/$d" "$LIVE/$d" >/dev/null 2>&1 || { differs=1; break; }
done
[ "$differs" = 1 ] || exit 0
fi   # (OLDMODE = 0: steps 1 to 3 do not apply to the old clone)
COPYARGS=(--copy); COPYTXT=" --copy"
[ "$OLDMODE" = 0 ] || { COPYARGS=(); COPYTXT=""; }   # the old clone moves the way the kit installs it: the installer decides on a copy

# the options that keep how it was installed
cfgval() { "$PY" -c '
import json, sys
try:
    d = json.load(open(sys.argv[1]))
except Exception:
    sys.exit(11)
if not isinstance(d, dict):
    sys.exit(11)
v = d.get(sys.argv[2])
print("" if v is None else v)
' "$CFG" "$1" 2>/dev/null; }
OPTS=()
if [ "$OS" = Darwin ]; then
  [ -f "${CHRONOS_LAUNCHAGENTS_DIR:-$HOME/Library/LaunchAgents}/io.github.chronos.ui.plist" ] || OPTS+=(--no-ui)
  "$LCTL" print "gui/$(id -u)/io.github.chronos.tick" >/dev/null 2>&1 || OPTS+=(--no-load)
else
  OPTS+=(--no-ui)                                               # the installer never makes a UI service on Linux
  "$SCTL" --user is-enabled chronos-tick.timer >/dev/null 2>&1 || OPTS+=(--no-load)
fi
WS=""; PT=""
if [ -n "$PY" ]; then
  HD=""
  WS="$(cfgval workspace)" && PT="$(cfgval ui_port)" && HD="$(cfgval home_dir)" && case "$PT" in ''|*[!0-9]*) [ -z "$PT" ] ;; *) true ;; esac && case "$WS" in *$'\n'*) false ;; *) true ;; esac
  cfgok=$?
else cfgok=1; fi
if [ "$cfgok" != 0 ]; then
  detail "not refreshed: the config ($CFG) could not be read, so how Chronos was installed (UI, workspace, port) is not known. It will be tried again on the next update. By hand, once the config reads: bash $(printf '%q' "$SRC/refresh-live.sh")"
  lineB "couldn't read its settings"
  exit 0
fi
case "$WS" in "~") WS="$HOME" ;; "~/"*) WS="$HOME/${WS#\~/}" ;; esac
case "$HD" in "") HD="$HOME/.chronos" ;; "~") HD="$HOME" ;; "~/"*) HD="$HOME/${HD#\~/}" ;; esac
[ -z "$WS" ] || OPTS+=(--workspace "$WS")
[ -z "$PT" ] || OPTS+=(--port "$PT")
BYHAND="bash $(printf '%q' "$SRC/install.sh")$COPYTXT"
for o in ${OPTS[@]+"${OPTS[@]}"}; do BYHAND="$BYHAND $(printf '%q' "$o")"; done

# one refresh at a time (the CLI and the Mac app can both run one): a lock folder in Chronos's home; a lock left by a dead one is taken over
. "$SRC/bin/chronos-deadline.sh"
LOCK="$HD/refresh.lock"; LOCKED=""; HELD=""
release() {
  # (the old-clone guard may hold before it returns, and a signal can land in between: its own variable knows)
  [ -n "$HELD" ] || HELD="${CHRONOS_OLD_CLONE_HELD:-}"
  [ "$HELD" = HELD ] && ch_step 20 unhold "$PY" "$SRC/bin/chronos" unhold >/dev/null 2>&1; HELD=""
  [ "$LOCKED" = 1 ] && rmdir "$LOCK" 2>/dev/null; LOCKED=""
  return 0
}
other() { detail "not refreshed: another update holds $LOCK. It will be tried again on the next update. By hand, once it is done: $BYHAND"; lineB "another update was doing it"; exit 0; }
mkdir -p "$HD" 2>/dev/null
if ! mkdir "$LOCK" 2>/dev/null; then
  [ -n "$(find "$LOCK" -maxdepth 0 -mmin +10 2>/dev/null)" ] && rmdir "$LOCK" 2>/dev/null
  mkdir "$LOCK" 2>/dev/null || other
fi
LOCKED=1
trap release EXIT
trap 'exit 129' HUP; trap 'exit 130' INT; trap 'exit 143' TERM
# the copy may have been refreshed by the one that held the lock a moment ago
if [ "$OLDMODE" = 0 ]; then
for d in bin lib ui hooks examples systemd; do
  diff -rq -x __pycache__ "$SRC/$d" "$LIVE/$d" >/dev/null 2>&1 || { differs=2; break; }
done
[ "$differs" = 2 ] || exit 0
fi
cannot() { detail "not refreshed: could not tell whether a job is running (no python3, or Chronos did not answer in $DL seconds). It will be tried again on the next update. By hand, once no job is running: $BYHAND"; lineB "couldn't check"; exit 0; }
if [ "$OLDMODE" != 0 ]; then
  # the shared guard (old-clone.sh): the clone checked again under the lock, new starts held, no job running
  chronos_old_clone_guard "$SRC" "$PY" && grc=0 || grc=$?
  HELD="${CHRONOS_OLD_CLONE_HELD:-}"
  case "$grc" in
    0) ;;
    10) if chronos_old_clone_told_once "$CHRONOS_OLD_CLONE_SUMMARY"; then chronos_old_clone_changed_words "$CHRONOS_OLD_CLONE_SUMMARY"; fi; exit 0 ;;
    11)
      detail "not moved: a job was running ($CHRONOS_OLD_CLONE_BUSY). It will be tried again on the next update. By hand, once the job has finished: $BYHAND"
      lineB "a job was running"
      exit 0 ;;
    13) chronos_old_clone_unknown_words "$CHRONOS_OLD_CLONE_UNKNOWN"; detail "the old scheduler copy was left where it is (unknown: $CHRONOS_OLD_CLONE_UNKNOWN)"; exit 0 ;;
    1) exit 0 ;;
    *) cannot ;;
  esac
else
[ -n "$PY" ] || cannot
HELD="$(ch_step "$DL" hold "$PY" "$SRC/bin/chronos" hold 2>/dev/null)" || { HELD=""; cannot; }
case "$HELD" in HELD|ALREADY) ;; *) HELD=""; cannot ;; esac
sleep 2
BUSY="$(ch_step "$DL" busy "$PY" "$SRC/bin/chronos" busy 2>/dev/null)" || cannot
if [ -n "$BUSY" ]; then
  detail "not refreshed: a job was running ($(printf '%s' "$BUSY" | tr '\n' ' ')). It will be tried again on the next update. By hand, once the job has finished: $BYHAND"
  lineB "a job was running"
  exit 0
fi

fi

out="$(
  # Keep the capture shell alive until the watchdog finishes, so rollback runs while the hold and lock are still in place.
  trap ':' HUP INT TERM
  ch_step --group "$INSTALL_DL" install bash "$SRC/install.sh" ${COPYARGS[@]+"${COPYARGS[@]}"} --quiet ${OPTS[@]+"${OPTS[@]}"} 2>&1 </dev/null
)"
rc=$?
if [ "$rc" = 0 ] && [ "$OLDMODE" != 0 ]; then
  # the installer is done: the tick must now name the new runtime, then the agent hook, and only then the record (a move that stops
  # before the record is done again by the next update, which is why the record comes last)
  if ! grep -qF "$NEWRUN/bin/chronos-tick.sh" "$TICKFILE" 2>/dev/null; then
    detail "moved only in part: the tick ($TICKFILE) does not name $NEWRUN yet. The old copy keeps running; it will be tried again on the next update. By hand: $BYHAND"
    lineC "the tick still points at the old copy"
    exit 0
  fi
  # settings that name a file in the old clone follow it onto the identical file in the copy that RUNS (NEWRUN); a failure leaves them as they were
  if ! chronos_old_clone_settings_repoint "$SRC" "$PY" "$CFG" "$NEWRUN"; then
    detail "moved only in part: ${CHRONOS_OLD_CLONE_REPOINT_ERR:-the settings could not be updated}. The settings are as they were; it will be tried again on the next update. By hand: $BYHAND"
    lineC "its settings could not be updated"
    exit 0
  fi
  AGENTDIR="$(cat "${XDG_CONFIG_HOME:-$HOME/.config}/talos/agent-dir" 2>/dev/null || true)"
  TJ="$SRC/../../kit/scripts/talos-jobs.py"
  if [ -n "$AGENTDIR" ] && [ -f "$TJ" ]; then
    if ! hout="$("$PY" "$TJ" hook-add --agent-dir "$AGENTDIR" --chronos-dir "$NEWRUN" --replace-from "$OLDDIR" 2>&1)"; then
      detail "the agent's session hook was not re-pointed: $hout. It will be tried again on the next update."
      lineC "its session hook could not be updated"
      exit 0
    fi
  else
    log "the agent's session hook was not re-pointed (no agent folder recorded, or no talos-jobs.py in this checkout)"
  fi
  RTMP="$(mktemp "$(dirname "$REC_FILE")/.chronos-dir.XXXXXX" 2>/dev/null)" && printf '%s\n' "$SRC" > "$RTMP" && mv -f "$RTMP" "$REC_FILE" || {
    [ -z "${RTMP:-}" ] || rm -f "$RTMP"
    detail "moved, but the record ($REC_FILE) could not be written. It will be tried again on the next update."
    lineC "its record could not be written"
    exit 0
  }
  log "moved: the scheduler runs from $SRC; the old copy at $OLDDIR was left in place"
  chronos_old_clone_owner_line "$CFG"
  exit 0
fi
if [ "$rc" = 0 ]; then
  log "refreshed: install.sh --copy --quiet finished (exit 0)"
  lineA
  exit 0
fi
# install.sh copies the runtime FIRST, then writes the config and plists and loads: after 11, 12, 14 and 15 the files are already the new ones
case "$rc" in
  137)
    unit=seconds; [ "$INSTALL_DL" = 1 ] && unit=second
    why="its installer was stopped after $INSTALL_DL $unit"
    ;;
  11) why="its config, jobs or token step failed" ;;
  12) why="a launchd file could not be written" ;;
  14) why="launchctl refused to load it" ;;
  15) why="launchctl took it but the tick is not listed as loaded" ;;
  2) why="it was given an option it does not know" ;;
  10) why="python3 is missing or older than 3.9" ;;
  13) why="this is not your own home folder, so it will not load into your login session" ;;
  *) why="" ;;
esac
case "$rc" in
  11|12|14|15) did="the files were refreshed to this version, but the installer stopped afterwards" ;;
  2|10|13) did="the files were NOT refreshed" ;;
  137) did="the files may be only partly refreshed" ;;
  *) did="the installer stopped, so the files may be only partly refreshed" ;;
esac
detail "installer exit $rc${why:+ ($why)}: $did. Your Talos update itself is fine and was not undone. By hand: $BYHAND"
printf '%s\n' "$out" | tail -n 3 | while IFS= read -r l; do log "  installer said: $l"; done
if [ "$rc" = 137 ]; then lineC "$why"; else lineC "its installer stopped"; fi
exit 0
