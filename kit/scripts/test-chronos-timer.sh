#!/bin/bash
# A Mac restored from a copy: Chronos's config and Talos's record (naming THIS clone) are back, the launchd timer is not.
# The installer's rule must not call that "installed": it has to install the timer again. A timer the owner took out on purpose, or
# a scheduler of the owner's own that starts the tick, stays as it is and the owner is told.
# Run: bash kit/scripts/test-chronos-timer.sh   (nothing here reaches launchd or a real crontab)
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/_test-env.sh"
T="$(mktemp -d)" || exit 2
trap 'rm -rf "$T"' EXIT
export HOME="$T/home"; mkdir -p "$HOME"
talos_test_sandbox "$T"
unset XDG_CONFIG_HOME CHRONOS_CONFIG
REPO="$T/clone"; AGENT_DIR="$HOME/talos-agent"; CHRONOS=1; KIT_ARGS=(); KIT_CHRONOS_ONLY=(); KARGS=()
AG="$HOME/Library/LaunchAgents"; TICK="$AG/io.github.chronos.tick.plist"; REC="$HOME/.config/talos/chronos-dir"
mkdir -p "$HOME/.config/chronos" "$HOME/.config/talos" "$HOME/.chronos" "$AG" "$REPO/apps/chronos" "$AGENT_DIR"
printf '{"workspace": "%s"}\n' "$AGENT_DIR" > "$HOME/.config/chronos/config.json"
printf '[{"id": "talos-wiki-check"}]\n' > "$HOME/.config/chronos/jobs.json"
printf '%s\n' "$REPO/apps/chronos" > "$REC"
export CHRONOS_LAUNCHAGENTS_DIR="$AG"
OSNAME=Darwin; CRON=""; DISABLED=""; SAID=""
say() { SAID="$SAID$*
"; }
fail() { :; }; uname() { echo "$OSNAME"; }
crontab() { [ -n "$CRON" ] || return 1; printf '%s\n' "$CRON"; }
launchctl() { case "$1" in print-disabled) printf '%s\n' "$DISABLED" ;; *) return 113 ;; esac; }
. "$HERE/install-chronos-scope.sh"
rc=0
check() {   # NAME WANTED_ADD [WORDS THE OWNER IS TOLD]
  SAID=""; KARGS=(); chronos_scope
  if [ "$CHRONOS_ADD" != "$2" ]; then echo "  FAIL  $1 (CHRONOS_ADD=$CHRONOS_ADD, wanted $2)"; rc=1; return; fi
  case "$SAID" in *"${3:-}"*) echo "  ok    $1" ;; *) echo "  FAIL  $1: the owner is not told \"$3\", only: $SAID"; rc=1 ;; esac
}
check "no timer on this Mac: the scheduler is installed again" 1
KIT_ARGS=(--no-load); check "with --no-load too (its files are written)" 1; KIT_ARGS=()
OSNAME=Linux; check "on Linux the Mac's timer is not looked for" 0; OSNAME=Darwin
: > "$TICK"
check "the timer is there: a rerun changes nothing" 0
: > "$HOME/.chronos/timer-restoring"
check "the timer's file is there but the run that put it back was killed: installed again" 1
KIT_ARGS=(--no-load); check "with --no-load too, after a killed run" 1; KIT_ARGS=()
OSNAME=Linux; check "on Linux a killed run's note means nothing" 0; OSNAME=Darwin
: > "$HOME/.chronos/timer-removed"
check "killed, then taken out with Chronos's uninstaller: left out" 0
rm -f "$HOME/.chronos/timer-removed"
DISABLED='	"io.github.chronos.tick" => disabled'
check "killed, then turned off in launchd: left off" 0
DISABLED=""
printf '%s\n' "$HOME/my-chronos" > "$REC"
check "a killed run's note never takes over a Chronos of the owner's own" 0 "left it alone"
printf '%s\n' "$REPO/apps/chronos" > "$REC"
rm -f "$HOME/.chronos/timer-restoring" "$TICK"
: > "$HOME/.chronos/timer-removed"
check "taken out with Chronos's uninstaller: left out, and said" 0 "./install.sh --reinstall-chronos"
rm -f "$HOME/.chronos/timer-removed"
DISABLED='	"io.github.chronos.tick" => disabled'
check "turned off in launchd: left off, and said" 0 "turned off in launchd"
DISABLED='	"io.github.chronos.tick" => true'
check "the older spelling of turned off" 0 "turned off in launchd"
DISABLED='	"io.github.chronos.tick" => enabled
	"io.github.chronos.ui" => disabled'
check "only the UI is turned off: the timer is installed" 1
DISABLED=""
printf '<string>%s/bin/chronos-tick.sh</string>\n' "$REPO/apps/chronos" > "$AG/com.example.mine.plist"
check "a launchd file of the owner's own starts the tick: left alone, and said" 0 "com.example.mine.plist"
rm -f "$AG/com.example.mine.plist"
CRON='*/5 * * * * /bin/bash /x/bin/chronos-tick.sh'
check "a crontab line of the owner's own starts the tick: left alone, and said" 0 "your crontab"
CRON='  # */5 * * * * /bin/bash /x/bin/chronos-tick.sh'
check "a commented-out crontab line does not count" 1
CRON=""
printf '%s\n' "$HOME/my-chronos" > "$REC"
check "a Chronos of the owner's own is never taken over" 0 "left it alone"
rm -f "$REC"
check "no record in the copy: left alone, and the missing timer is said" 0 "timer is not on this Mac"
# nobody's: no record, no job, nothing that starts it. A new one is made, also after an uninstall. A job, a prompt or a timer makes it somebody's.
echo '[]' > "$HOME/.config/chronos/jobs.json"; : > "$HOME/.chronos/timer-removed"
check "an empty scheduler nobody runs: a new one is made" 1
: > "$TICK"; check "an empty one with a timer: left alone" 0 "left it alone"; rm -f "$TICK" "$HOME/.chronos/timer-removed"
CRON='*/5 * * * * /bin/bash /x/bin/chronos-tick.sh'; check "an empty one the crontab starts: left alone" 0 "left it alone"; CRON=""
mkdir -p "$HOME/.config/chronos/jobs/mine"; check "a prompt of the owner's: left alone" 0 "left it alone"; rm -rf "$HOME/.config/chronos/jobs"
echo '[{"id": "mine"}]' > "$HOME/.config/chronos/jobs.json"; check "a job of the owner's: left alone" 0 "left it alone"

# What a run that puts the timer back says about the jobs is read from the jobs list, before and after: never "as they were" when it is not so.
printf '%s\n' "$REPO/apps/chronos" > "$REC"
JOBS="$HOME/.config/chronos/jobs.json"; WAS="your jobs are as they were"
says() {   # NAME BEFORE AFTER WORDS_IN_THE_CLOSING_LINE [WORDS_THAT_MUST_NOT_BE_THERE]
  local l
  if [ "$2" = - ]; then rm -f "$JOBS"; else printf '%s\n' "$2" > "$JOBS"; fi
  SAID=""; KARGS=(); chronos_scope
  if [ "$3" = - ]; then rm -f "$JOBS"; else printf '%s\n' "$3" > "$JOBS"; fi
  l="$(chronos_closing_line)"
  case "$l" in *"$4"*) ;; *) echo "  FAIL  $1: wanted \"$4\", got: $l"; rc=1; return ;; esac
  if [ -n "${5:-}" ]; then case "$l" in *"$5"*) echo "  FAIL  $1: must not say \"$5\": $l"; rc=1; return ;; esac; fi
  echo "  ok    $1"
}
A='{"id": "a", "enabled": true, "time": "07:00"}'; A_OFF='{"id": "a", "enabled": false, "time": "07:00"}'; B='{"id": "talos-b", "enabled": true}'; C='{"id": "talos-c", "enabled": false}'
says "the same jobs: said to be as they were" "[$A, $C]" "[$A, $C]" "$WAS"
says "only the layout or the date of the last save differs: still as they were" "[$A]" '[ {"time": "07:00", "updated": "2026-12-21T09:00:00", "id": "a", "enabled": true} ]' "$WAS"
says "jobs were added: named, with which are on" "[$A]" "[$A, $B, $C]" "added: talos-b (on), talos-c (off)" "$WAS"
says "jobs were added to an empty list" "[]" "[$B]" "added: talos-b (on)" "$WAS"
says "jobs were added where there was no list" - "[$B]" "added: talos-b (on)" "$WAS"
says "a job was turned on" "[$A_OFF]" "[$A]" "turned on: a" "$WAS"
says "a job was turned off" "[$A]" "[$A_OFF]" "turned off: a" "$WAS"
says "a job went away" "[$A, $C]" "[$A]" "removed: talos-c" "$WAS"
says "a job's time changed" "[$A]" '[{"id": "a", "enabled": true, "time": "08:00"}]' "changed: a" "$WAS"
says "a list that cannot be read after: nothing is claimed" "[$A]" "{oops" "could not be compared" "$WAS"
says "a list that cannot be read before: nothing is claimed" "{oops" "[$A]" "could not be compared" "$WAS"
says "a list that is no list: nothing is claimed" '{"a": 1}' '{"a": 1}' "could not be compared" "$WAS"
KIT_ARGS=(--no-load)
says "--no-load, jobs added: said too" "[$A]" "[$A, $B]" "added: talos-b (on)" "$WAS"
says "--no-load, the same jobs" "[$A]" "[$A]" "$WAS"
KIT_ARGS=(); DRY=1
says "a dry run never says the timer is back" "[$A]" "[$A]" "would be put back" "is back"
DRY=0
# a jobs file named in Chronos's own config is the one that is read
printf '{"workspace": "%s", "jobs_file": "~/elsewhere.json"}\n' "$AGENT_DIR" > "$HOME/.config/chronos/config.json"
JOBS="$HOME/elsewhere.json"
says "a jobs file named in the config is the one compared" "[$A]" "[$A, $B]" "added: talos-b (on)" "$WAS"
# a scheduler Talos has just made is Talos's from the start, but never one that holds a job this run did not write
printf '{"workspace": "%s"}\n' "$AGENT_DIR" > "$HOME/.config/chronos/config.json"; JOBS="$HOME/.config/chronos/jobs.json"
# the two cases that need the scheduler itself: a kit in an agent folder, where this runs as an upgrade's gate, has none beside it
CHR="$HERE/../../apps/chronos"; no_chr() { [ ! -f "$CHR/bin/chronos" ] && echo "  skip  $1 (no apps/chronos beside this kit)"; }
ours() { chronos_make_ours "$CHR" python3 "$HOME/.config/chronos/config.json" "  registered talos-a (disabled)"; }
job() { printf '{"id": "%s", "name": "x", "kind": "command", "command": "true", "time": "08:00", "days": "daily", "enabled": true}' "$1"; }
echo "[$(job talos-a), $(job mine)]" > "$JOBS"
if ours || grep -q session_runner "$HOME/.config/chronos/config.json"; then echo "  FAIL  a list with the owner's own job was taken over"; rc=1; else echo "  ok    a list with the owner's own job is left alone"; fi
echo "[$(job talos-a)]" > "$JOBS"
if no_chr "a scheduler Talos just made is Talos's"; then :; elif ours && grep -q '"approval_required": true' "$HOME/.config/chronos/config.json"; then echo "  ok    a scheduler Talos just made is Talos's"; else echo "  FAIL  a scheduler Talos just made is not Talos's"; rc=1; fi
# a scheduler an older Talos set up for the Mac app and left to "another timer" is handed over at the update, but never when the owner
# answered, has a timer or a job of their own, or changed what a job does
KIT="$(cd "$HERE/.." && pwd -P)"; R="$(cd "$REPO" && pwd -P)"; CF="$HOME/.config/chronos/config.json"; ln -s "$KIT" "$REPO/kit"
mkdir -p "$HOME/Library/Application Support/app.talos.desktop"; echo "$REPO" > "$HOME/Library/Application Support/app.talos.desktop/checkout"
echo "$AGENT_DIR" > "$HOME/.config/talos/agent-dir"; echo "$REPO/apps/chronos" > "$REC"; echo "$R/apps/chronos/bin/chronos-tick.sh" > "$TICK"
fresh() {
  rm -rf "$HOME/.chronos/state" "$HOME/.config/chronos/jobs"; printf '{"workspace": "%s"}\n' "$AGENT_DIR" > "$CF"; echo '[]' > "$JOBS"; CRON=""
  if [ -f "$T/registered.json" ]; then
    cp "$T/registered.json" "$JOBS" || exit 2
    if [ -d "$T/jobs" ]; then cp -R "$T/jobs" "$HOME/.config/chronos/jobs" || exit 2; fi
    return
  fi
  python3 "$KIT/scripts/talos-jobs.py" register --agent-dir "$AGENT_DIR" --full-access >/dev/null
  python3 - "$JOBS" <<'PY'
import json, sys
p = sys.argv[1]; jobs = [j for j in json.load(open(p)) if j.get("kind") == "command"]
jobs[0]["enabled"] = True; json.dump(jobs, open(p, "w"))
PY
  if [ -d "$HOME/.config/chronos/jobs" ]; then cp -R "$HOME/.config/chronos/jobs" "$T/jobs" || exit 2; fi
  cp "$JOBS" "$T/registered.json" || exit 2
}
left() {   # NAME yes|no
  local got=no; if chronos_left_by_setup "$R/apps/chronos" python3 "$CF"; then got=yes; fi
  if [ "$got" = "$2" ]; then echo "  ok    $1"; else echo "  FAIL  $1 (handed over: $got, wanted $2)"; rc=1; fi
}
fresh; left "left by an older setup, nobody answered: handed over" yes
if no_chr "handed over once, never again"; then :; elif chronos_hand_over "$CHR" python3 "$CF"; then left "handed over once, never again" no; else echo "  FAIL  it could not be handed over"; rc=1; fi
fresh; printf '{"session_runner": "hook"}\n' > "$CF"; left "the owner chose another timer: asked as before" no
fresh; CRON='*/5 * * * * /bin/bash /x/bin/chronos-tick.sh'; left "the owner's crontab starts it: asked as before" no
fresh; sed -i.bak 's/weekly-snapshot.sh/other.sh/g' "$JOBS"; left "a job of Talos's was changed: asked as before" no
fresh; echo "[$(job mine)]" > "$JOBS"; left "a job of the owner's own: asked as before" no
exit $rc
