#!/bin/bash
# Talos uninstaller. Removes what install.sh put OUTSIDE your agent folder. Never deletes the agent folder.
#
#   ./uninstall.sh [--agent-dir DIR] [--remove-chronos | --purge-chronos] [--keep-clone] [--purge-app] [--yes]
#
#   (default)          unregister the talos-* jobs from Chronos (their prompts and entries), remove the
#                      Chronos SessionStart hook from the agent's settings, delete the files the kit itself wrote in
#                      ~/.config/talos (agent-dir, chronos-dir, chronos-not-added.json and .log, vault-dir, notify/, talos-app-bin, notify-errors.log, and the notify.env,
#                      notify.env.example, telegram.json, telegram-mirror.on files older kit versions wrote).
#                      Removes old document versions in app/document-history. Anything else there is kept and listed.
#                      chronos-dir (where Chronos is) stays while the Chronos it names is still installed: --remove-chronos needs it
#                      later, also when that folder was moved or deleted.
#   --agent-dir DIR    the agent folder whose settings.json carries the Chronos hook (default: the folder
#                      install.sh recorded in ~/.config/talos/agent-dir, else ~/talos-agent)
#   --remove-chronos   also run Chronos's own uninstaller (unloads and removes its two launchd agents; keeps data)
#   --purge-chronos    same, plus delete ~/.chronos and ~/.config/chronos. Takes ANY jobs you added yourself with it.
#   --keep-clone       leave the pinned Chronos clone in ~/.local/share/talos (one you changed always stays, and you are told where it is)
#   --remove-memory-search  also delete what semantic search put in ~/.local/share/talos: its search model, its reranker, and
#                      the shared venv unless the voice or yt-fetch uses it too (then the venv stays). Voice models are kept.
#                      A per-agent .index/ lives in the agent folder.
#   --purge-app        also delete the Talos app's data (app/, action-rules.yaml, brand.json), after stopping and removing the
#                      login jobs Talos made for it: the background helper (com.talos.supervise), the Talos server inside the app
#                      (com.talos.own-server) and a relay on this Mac (com.talos.relay-local). A job of another Talos home is left
#                      alone; a job that will not stop keeps the data. Talos.app opening at login and Keychain items are named, never removed. Asked first, before anything changes:
#                      type 'purge-app' on a real terminal; refused when stdin is not one, even with --yes.
#                      Unknown entries in ~/.config/talos are still kept and listed for you to delete by hand.
#   --yes              do not ask before the destructive options
#
# Your agent folder (memory, wiki, notes) is yours: delete it by hand when you are sure. See UNINSTALL.md.
set -u
KIT="$(cd "$(dirname "$0")" && pwd)"
. "$KIT/scripts/_talos_py.sh"; talos_use_python; talos_use_git   # python3 and git by path, never the Apple stubs
[ -f "$KIT/scripts/_launchd_guard.sh" ] && . "$KIT/scripts/_launchd_guard.sh"   # chronos_launchd_refused; without it no login job is touched
AGENT_DIR=""; RM_CHRONOS=0; PURGE=0; KEEP_CLONE=0; YES=0; RM_MEM=0; PURGE_APP=0
while [ $# -gt 0 ]; do
  case "$1" in
    --agent-dir) case "${2-}" in ""|--*) echo "--agent-dir needs a value (got '${2-}')" >&2; exit 2 ;; esac; AGENT_DIR="$2"; shift 2 ;;
    --remove-chronos) RM_CHRONOS=1; shift ;;
    --purge-chronos) RM_CHRONOS=1; PURGE=1; shift ;;
    --keep-clone) KEEP_CLONE=1; shift ;;
    --remove-memory-search) RM_MEM=1; shift ;;
    --purge-app) PURGE_APP=1; shift ;;
    --yes) YES=1; shift ;;
    -h|--help) awk 'NR>1 { if ($0 ~ /^#/) print; else exit }' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done
[ "$PURGE_APP" = 1 ] && [ ! -t 0 ] && { echo "--purge-app needs a real terminal (stdin is not one); refusing. Nothing was removed." >&2; exit 1; }
# Ask FIRST, before any change: a wrong answer must leave jobs, hooks, pointers and settings exactly as they were.
ans=""
if [ "$PURGE_APP" = 1 ]; then
  read -r -p "--purge-app deletes the Talos app's data in ${XDG_CONFIG_HOME:-$HOME/.config}/talos (app/, action-rules.yaml, brand.json) on top of the kit's files, and first stops and removes the login jobs that use it (the background helper, the Talos server inside the app, a relay on this Mac). Type 'purge-app': " ans
  [ "$ans" = purge-app ] || { echo "aborted; nothing removed."; exit 1; }
fi
if [ "$PURGE" = 1 ] && [ "$YES" != 1 ]; then
  ans=""
  read -r -p "--purge-chronos deletes ~/.chronos and ~/.config/chronos, including jobs that are not Talos's. Type 'purge': " ans
  [ "$ans" = purge ] || { echo "aborted; nothing removed."; exit 1; }
fi
# Every step's status is looked at: a step that fails is named at the end, and the run exits 1, never "Done."
FAILED=()
failed() { FAILED+=("$1"); echo "  FAILED: $1" >&2; }
# Default to the folder install.sh recorded; fall back to the historical default.
if [ -z "$AGENT_DIR" ]; then
  _rec="${XDG_CONFIG_HOME:-$HOME/.config}/talos/agent-dir"
  [ -f "$_rec" ] && AGENT_DIR="$(head -1 "$_rec")"
  [ -n "$AGENT_DIR" ] || { if [ -e "$HOME/my-agent" ] && [ ! -e "$HOME/talos-agent" ]; then AGENT_DIR="$HOME/my-agent"; else AGENT_DIR="$HOME/talos-agent"; fi; }
fi
case "$AGENT_DIR" in "~"|"~/"*) AGENT_DIR="$HOME${AGENT_DIR#\~}" ;; esac
PY="$(talos_py || true)"
VENDOR="${TALOS_VENDOR_DIR:-$HOME/.local/share/talos}"
CFG="${CHRONOS_CONFIG:-$HOME/.config/chronos/config.json}"

REMEMBERED=""
[ -f "${XDG_CONFIG_HOME:-$HOME/.config}/talos/chronos-dir" ] && REMEMBERED="$(head -1 "${XDG_CONFIG_HOME:-$HOME/.config}/talos/chronos-dir")"
AGENTS="${CHRONOS_LAUNCHAGENTS_DIR:-$HOME/Library/LaunchAgents}"
TICK="$AGENTS/io.github.chronos.tick.plist"
UI_JOB="$AGENTS/io.github.chronos.ui.plist"
# is_talos_clone DIR: 0 when DIR is a whole Talos clone. A kit/ folder alone does not say so: an agent folder may be called ~/kit.
is_talos_clone() { [ -f "$1/kit/install.sh" ] && grep -Eq '^[[:space:]]*"name":[[:space:]]*"talos-app"' "$1/package.json" 2>/dev/null; }
# The copy in the same clone, which install.sh uses. Empty when this kit is not in a clone: beside an agent folder in the home folder,
# apps/chronos is ~/apps/chronos, a folder of the owner's.
BUNDLED=""; _root="$(cd "$KIT/.." 2>/dev/null && pwd)"
if [ "$_root/kit" -ef "$KIT" ] && is_talos_clone "$_root"; then BUNDLED="$_root/apps/chronos"; fi
COPY="$HOME/.local/share/chronos"                           # where Chronos's installer copies a Desktop, Documents or Downloads checkout

# the folder the scheduler runs from, as its launchd file says (the web page's file when only that one is left); nothing when there is
# no such file or it cannot be read
scheduler_folder() {
  local f="$TICK" end=/bin/chronos-tick.sh
  [ -f "$f" ] || { f="$UI_JOB"; end=/ui/server.py; }
  [ -f "$f" ] || return 0
  "$PY" - "$f" "$end" <<'PYEOF' 2>/dev/null
import plistlib, sys
end = sys.argv[2]
with open(sys.argv[1], "rb") as fh:
    args = plistlib.load(fh).get("ProgramArguments") or []
print(next((str(a)[:-len(end)] for a in args if str(a).endswith(end)), ""))
PYEOF
}
# by name (a folder that is gone has only that), or the same folder under another spelling
same_folder() { [ -n "$1" ] && [ -n "$2" ] && { [ "${1%/}" = "${2%/}" ] || [ "$1" -ef "$2" ]; }; }
is_installer_copy() { same_folder "$1" "$COPY" && [ ! -e "$1/.git" ]; }   # a git checkout there is one the owner cloned
# record_matches: 0 when the record names the scheduler that is installed: it runs from the recorded folder, or from the copy Chronos's
# installer makes of a checkout in Desktop, Documents or Downloads (kit/install.sh has the same rule). Then the job is the one Talos set up.
record_matches() {
  local h
  { [ -n "$REMEMBERED" ] && [ -n "$RUNS_FROM" ]; } || return 1
  same_folder "$RUNS_FROM" "$REMEMBERED" && return 0
  is_installer_copy "$RUNS_FROM" || return 1
  h="$(cd "$HOME" 2>/dev/null && pwd -P || printf '%s' "$HOME")"
  case "$REMEMBERED" in "$HOME/Desktop"/*|"$HOME/Documents"/*|"$HOME/Downloads"/*|"$h/Desktop"/*|"$h/Documents"/*|"$h/Downloads"/*) return 0 ;; esac
  return 1
}
# record_orphaned: 0 when the record names the installed scheduler and Chronos is gone from the recorded folder: the clone was moved, deleted,
# or half deleted (no uninstall.sh to run, and one of the files kit/install.sh asks of a Chronos folder is missing). A whole Chronos that
# only has no uninstall.sh is not gone.
record_orphaned() {
  [ ! -x "$REMEMBERED/uninstall.sh" ] || return 1
  [ ! -e "$REMEMBERED/install.sh" ] || [ ! -e "$REMEMBERED/bin/chronos" ] || [ ! -e "$REMEMBERED/lib/chronoslib.py" ] || return 1
  record_matches
}
# runs_elsewhere: 0 when the scheduler runs from a folder that is there and is none of Talos's: not the recorded one, not this clone's or
# another Talos clone's, not the clone an older kit made, not the installer's copy. It is the owner's own, and no uninstaller may unload it.
# A folder on another disk counts as there: the disk may only be unplugged.
runs_elsewhere() {
  case "$RUNS_FROM" in "") return 1 ;; /Volumes/*) ;; *) [ -d "$RUNS_FROM" ] || return 1 ;; esac
  if record_matches || same_folder "$RUNS_FROM" "$BUNDLED" || same_folder "$RUNS_FROM" "$VENDOR/chronos" || is_installer_copy "$RUNS_FROM"; then return 1; fi
  case "$RUNS_FROM" in */apps/chronos) ! is_talos_clone "${RUNS_FROM%/apps/chronos}" || return 1 ;; esac
  return 0
}
# bundled_may_remove: may this clone's own copy (apps/chronos) uninstall the scheduler when the recorded folder cannot? Only one the
# record names although its folder is gone, or one that runs from this clone, from the clone an older kit made, or from the copy
# Chronos's installer makes; or when none is scheduled. One that runs from any other folder, or whose launchd file cannot be read, may be the owner's own: never.
bundled_may_remove() {
  { [ -f "$TICK" ] || [ -f "$UI_JOB" ]; } || return 0
  record_orphaned || same_folder "$RUNS_FROM" "$VENDOR/chronos" || is_installer_copy "$RUNS_FROM" || same_folder "$RUNS_FROM" "$BUNDLED"
}
# remove_jobs_here: no Chronos folder with an uninstall.sh is left, and the record proves the job is Talos's: do what Chronos's own
# uninstall.sh does with the two launchd jobs. Like it, ask the guard first (scripts/launchd-guard.sh, the same file as
# apps/chronos/launchd-guard.sh): the system launchctl is never asked to unload anything for a HOME that is not this user's own.
remove_jobs_here() {
  local label ok=0 ask=1
  if [ -n "${CHRONOS_NO_LAUNCHCTL:-}" ]; then ask=0
  elif ! . "$KIT/scripts/launchd-guard.sh"; then ask=0; echo "  not unloaded: $KIT/scripts/launchd-guard.sh is missing. The Chronos jobs stop at your next login." >&2
  elif chronos_launchd_refused; then
    ask=0; echo "  not unloaded: this HOME ($HOME) is not your own home folder, so launchctl was not asked to unload the Chronos jobs. Run it as yourself with your own HOME to unload them."
  fi
  for label in io.github.chronos.tick io.github.chronos.ui; do
    if [ "$ask" = 1 ]; then launchctl bootout "gui/$(id -u)/$label" 2>/dev/null && echo "  unloaded $label"; fi
    [ -f "$AGENTS/$label.plist" ] || continue
    if rm -f "$AGENTS/$label.plist"; then echo "  removed $AGENTS/$label.plist"; else ok=1; fi
  done
  if grep -q 'written by the Chronos installer' "$AGENTS/Talos" 2>/dev/null; then rm -f "$AGENTS/Talos" || ok=1; fi
  return $ok
}

RUNS_FROM="$(scheduler_folder)"
# The record is worth keeping while Chronos is installed and it names that Chronos: it finds the uninstaller, and when the folder is gone
# it is the only proof that the job is Talos's.
KEEP_REC=0
if { [ -f "$TICK" ] || [ -f "$UI_JOB" ]; } && [ -n "$REMEMBERED" ]; then
  if record_orphaned || { [ -x "$REMEMBERED/uninstall.sh" ] && ! runs_elsewhere; }; then KEEP_REC=1; fi
fi

echo "== Talos jobs"
JOBS_OK=1
if [ -f "$CFG" ]; then
  "$PY" "$KIT/scripts/talos-jobs.py" unregister || { JOBS_OK=0; failed "unregistering the talos-* jobs from Chronos (they are still registered)"; }
else echo "  no Chronos config at $CFG; nothing to unregister"; fi

echo "== Chronos session hook"
EDITED_SETTINGS=0
if [ -d "$AGENT_DIR/.claude" ]; then
  _hm="$("$PY" "$KIT/scripts/talos-jobs.py" hook-remove --agent-dir "$AGENT_DIR" ${REMEMBERED:+--chronos-dir "$REMEMBERED"} --chronos-dir "$VENDOR/chronos")" || failed "removing the Chronos SessionStart hook from $AGENT_DIR/.claude/settings.json"
  [ -z "$_hm" ] || printf '%s\n' "$_hm"
  case "$_hm" in *"removed the Chronos SessionStart hook"*) EDITED_SETTINGS=1 ;; esac
else echo "  no $AGENT_DIR/.claude; skipped"; fi

echo "== Global pointer"
"$PY" "$KIT/scripts/global-pointer.py" remove || failed "removing the global pointer"

echo "== Talos config"
TCFG="${XDG_CONFIG_HOME:-$HOME/.config}/talos"
# Chronos's `notify` may point at a wrapper inside the folder we are about to delete. chronos-notify swallows
# the failure, so every OTHER job's alert would silently stop. Clear it first, only if it is ours.
# Only once the jobs are gone: jobs still registered keep their alerts.
if [ -f "$CFG" ] && [ "$JOBS_OK" = 1 ]; then
  TCFGP="$TCFG" CFGP="$CFG" "$PY" - <<'PYEOF'
import json, os, shlex
p = os.environ["CFGP"]; tcfg = os.environ["TCFGP"].rstrip("/") + "/"
try:
    c = json.load(open(p))
except Exception:
    raise SystemExit(0)
n = str(c.get("notify") or "")
# the kit stores the path shell-quoted when it needs it (a space or a quote in it); older installs stored it bare: both are ours
try:
    first = (shlex.split(n) or [""])[0]
except ValueError:
    first = ""
if n.startswith(tcfg) or first.startswith(tcfg):
    c["notify"] = ""
    mode = os.stat(p).st_mode & 0o777
    tmp = p + ".tmp.%d" % os.getpid()
    json.dump(c, open(tmp, "w"), indent=2); open(tmp, "a").write("\n")
    os.chmod(tmp, mode); os.replace(tmp, p)
    print("  cleared Chronos's notify (it pointed at %s)" % n)
PYEOF
fi
# --purge-app: a login job that serves this app/ would be started again at every login on a folder that is gone, so it goes first.
# HOLD_APP=1 when one is still there: the app's data then stays.
HOLD_APP=0
AGENTS_DIR="$HOME/Library/LaunchAgents"
# job_serves PATH_IN_APP KEY [PLIST]: whose job is it? Reads KEY from the plist's environment, or the value itself on stdin.
# Prints `ours` (the value is that path in this app/), `other <value>`, or `unknown`.
job_serves() {
  local out
  out="$(MINE="$1" KEY="$2" PLIST="${3-}" "$PY" -c '
import os, plistlib, sys
e = os.environ
try:
    if e["PLIST"]:
        with open(e["PLIST"], "rb") as f:
            v = plistlib.load(f)["EnvironmentVariables"][e["KEY"]]
    else:
        v = sys.stdin.read().rstrip("\n")
    if not isinstance(v, str) or not os.path.isabs(v):
        raise ValueError(v)
    try:
        same = os.path.samefile(v, e["MINE"])
    except OSError:
        same = os.path.realpath(v) == os.path.realpath(e["MINE"])
    print("ours" if same else "other " + v)
except Exception:
    print("unknown")
' 2>/dev/null)" && [ -n "$out" ] || out=unknown
  printf '%s\n' "$out"
}
job_print() { launchctl print "gui/$(id -u)/$1" 2>/dev/null; }
job_loaded() { case "$(job_print "$1")" in *"$1"*) return 0 ;; *) return 1 ;; esac; }
# stop_job LABEL WHAT KEY PATH_IN_APP OFF_COMMAND [hand]: stops and removes the job when it serves this app/. `hand` = Talos did not make
# it: it is only named. Returns 0 when it stopped or removed something.
stop_job() {
  local label="$1" what="$2" key="$3" mine="$4" off="$5" hand="${6-}" plist="$AGENTS_DIR/$1.plist" file=none live=none rc n gone=0
  # the plist of a HOME that is not this user's says nothing about their login session, and that session is not ours to change
  if ! command -v chronos_launchd_refused >/dev/null 2>&1 || chronos_launchd_refused; then
    [ -e "$plist" ] || [ -L "$plist" ] || return 1
    HOLD_APP=1; failed "stopping $what ($label): this HOME ($HOME) could not be matched to your own home folder, so it was left alone. Run this from your own account's shell"
    return 1
  fi
  if ! command -v launchctl >/dev/null 2>&1; then
    [ -e "$plist" ] || [ -L "$plist" ] || return 1
    HOLD_APP=1; failed "stopping $what ($label): launchctl was not found, so it cannot be seen or stopped. Run this from a Terminal window with the usual PATH (it is /bin/launchctl)"
    return 1
  fi
  { [ -e "$plist" ] || [ -L "$plist" ]; } && file="$(job_serves "$mine" "$key" "$plist")"
  if job_loaded "$label"; then
    # what launchd runs now is what counts; the file may have changed since
    live="$(job_print "$label" | awk -v k="$key" '$1 == "environment" && $2 == "=" { f = 1; next } /^[ \t]*}/ { f = 0 } f && $1 == k && $2 == "=>" { sub(/^[^>]*> /, ""); print; exit }' | job_serves "$mine" "$key")"
    [ "$live" = unknown ] && [ "$file" != none ] && live="$file"
  fi
  [ "$live" = none ] && [ "$file" = none ] && return 1
  if [ "$live" = unknown ] || [ "$file" = unknown ]; then
    HOLD_APP=1; failed "stopping $what ($label): could not tell which Talos folder it serves, so it was left alone. If it is this one, turn it off: $off"
    return 1
  fi
  if [ "$live" != ours ] && [ "$file" != ours ]; then
    n="$live"; [ "$n" = none ] && n="$file"
    echo "  kept $label: it serves another Talos folder (${n#other })"; return 1
  fi
  if [ -n "$hand" ]; then
    HOLD_APP=1; failed "$what ($label) is still set up for this Talos home. Talos did not make it, so it was left alone; turn it off yourself: $off"
    return 1
  fi
  if [ "$live" = ours ]; then
    launchctl bootout "gui/$(id -u)/$label" >/dev/null 2>&1; rc=$?
    # 0 and 36 (in progress) mean it was accepted: the process then gets time to finish
    n=0; case "$rc" in 0|36) n=30 ;; esac
    while job_loaded "$label"; do
      if [ "$n" -le 0 ]; then
        HOLD_APP=1; failed "stopping $what ($label): it is still loaded (launchctl's exit code was $rc). Turn it off: $off"
        return 1
      fi
      n=$((n-1)); sleep 1
    done
    echo "  stopped $what ($label)"; gone=1
  fi
  if [ "$file" = ours ]; then
    if rm -f "$plist"; then echo "  removed $plist"; gone=1
    else HOLD_APP=1; failed "deleting $plist (it starts $what at every login)"; return 1; fi
  fi
  [ "$gone" = 1 ]
}
APP_REAL=""
if [ "$PURGE_APP" = 1 ]; then
  # the bridge names this home's Keychain items by its real path (apps/bridge/src/secrets/home-scope.ts): read before app/ goes
  APP_REAL="$(APPD="$TCFG/app" "$PY" -c 'import hashlib, os; print(hashlib.sha256(os.path.realpath(os.environ["APPD"]).encode()).hexdigest()[:16])' 2>/dev/null)"
  if [ "$JOBS_OK" = 1 ]; then
    stop_job com.talos.supervise "the background helper" TALOS_APP_HOME "$TCFG/app" \
      "talos-app supervise launchd off"
    stop_job com.talos.fleet-supervise "a second background helper" TALOS_APP_HOME "$TCFG/app" \
      "launchctl bootout gui/$(id -u)/com.talos.fleet-supervise, then delete $AGENTS_DIR/com.talos.fleet-supervise.plist" hand
    stop_job com.talos.own-server "the Talos server inside the app" DATA_DIR "$TCFG/app/own-server/data" \
      "talos-app own-server off"
    stop_job com.talos.relay-local "the relay on this Mac" DATA_DIR "$TCFG/app/relay-local/data" \
      "talos-app relay-local off" \
      && echo "  its address may still be published: run 'tailscale serve status', and if port 443 is the relay's, 'tailscale serve --https=443 off'"
    # The app itself may open at login ("Open Talos when I log in"), and opening it sets the helper up again. It is the app's switch and serves
    # no folder, so it is named, not removed: the file it writes when macOS will not register it (LoginItemManager.swift), and the login
    # item macOS keeps otherwise, which a script cannot see.
    echo "  Talos.app is not removed, and opening it sets the background helper up again: quit it, and delete it if you are done with it."
    _login="$AGENTS_DIR/app.talos.desktop.plist"
    if [ -e "$_login" ] || [ -L "$_login" ]; then
      echo "  Talos.app is set to open at every login: turn off \"Open Talos when I log in\" (Settings > This Mac > General) before you quit it, or delete $_login"
    fi
    echo "  If Talos is listed in System Settings > General > Login Items, remove it there too."
  fi
fi
# The Talos app shares this folder, and so can the user's own files. Delete ONLY names the kit itself writes
# (install.sh and the notify setup); everything else is kept and listed. Never `rm -rf` the folder.
# notify.env, notify.env.example, telegram.json and telegram-mirror.on are legacy files from older kit versions.
KIT_NAMES=" agent-dir chronos-dir chronos-not-added.json chronos-not-added.log chronos-refresh-pending vault-dir notify talos-app-bin notify-errors.log notify.env notify.env.example telegram.json telegram-mirror.on "
APP_NAMES=" app action-rules.yaml brand.json "
if [ "$JOBS_OK" != 1 ]; then
  # the jobs that are still registered run the notify wrapper and read the records kept here: they stay until the jobs go
  echo "  kept: the talos-* jobs are still registered and use these files; fix the problem above and run this again"
elif [ -d "$TCFG" ]; then
  KEPT_APP=(); KEPT_OTHER=()
  # find prints NUL-separated names so an odd file name cannot split into several entries
  while IFS= read -r -d '' _e; do
    _n="${_e##*/}"
    [ "$_n" = chronos-dir ] && [ "$KEEP_REC" = 1 ] && continue   # decided below, after the Chronos step
    case "$KIT_NAMES" in
      *" $_n "*) if rm -rf "$_e"; then echo "  removed $_n"; else failed "deleting $_e"; fi ;;
      *) case "$APP_NAMES" in
           *" $_n "*)
             if [ "$PURGE_APP" = 1 ] && [ "$HOLD_APP" = 1 ]; then
               echo "  kept $_n (the app's data): a login job that uses it could not be removed"
             elif [ "$PURGE_APP" = 1 ]; then
               if rm -rf "$_e"; then echo "  removed $_n (the app's data)"; else failed "deleting $_e"; fi
             else
               if [ "$_n" = app ] && [ -d "$_e" ] && [ ! -L "$_e" ]; then
                 rm -rf "$_e/document-history" || failed "deleting old document versions"
               fi
               KEPT_APP+=("$_n")
             fi ;;
           *) KEPT_OTHER+=("$_n") ;;
         esac ;;
    esac
  done < <(find "$TCFG" -mindepth 1 -maxdepth 1 -print0)
  # arrays, quoted: a name with a space is one name, and a name like `*` is never expanded
  for _n in ${KEPT_APP[@]+"${KEPT_APP[@]}"}; do echo "  kept $_n (the Talos app's data; --purge-app removes it)"; done
  for _n in ${KEPT_OTHER[@]+"${KEPT_OTHER[@]}"}; do echo "  kept $_n (not the kit's) -- delete it by hand if you want it gone: $TCFG/$_n"; done
  [ "$KEEP_REC" = 1 ] && [ "$RM_CHRONOS" != 1 ] && echo "  kept chronos-dir (it says where Chronos is, and Chronos is still installed; --remove-chronos removes both)"
  rmdir "$TCFG" 2>/dev/null && echo "  $TCFG was empty and is removed"
else echo "  none"; fi

if [ "$PURGE_APP" = 1 ] && [ "$JOBS_OK" = 1 ] && [ "$HOLD_APP" = 0 ]; then
  echo "== Keychain"
  # Named, not deleted: the names without a suffix are shared by every Talos home of this account, and another one may still use them.
  # Every name is one Talos makes (scripts/uninstall-purge-app.test.ts compares them with the code that writes them).
  _svcs="talos-app.direct com.talos.app.launch-seal com.talos.app.draft-copy com.talos.app.accepted-clone com.talos.app.screen-allowed-apps"
  for _s in com.talos.app.peer com.talos.app.railway talos-slack-bot talos-app.nyx; do
    _svcs="$_svcs $_s"; [ -z "$APP_REAL" ] || _svcs="$_svcs $_s.$APP_REAL"
  done
  echo "  not deleted: the sign-ins, tokens and keys Talos may have saved in your login Keychain. If no other Talos folder on this"
  echo "  Mac uses them, delete them by pasting this in Terminal (it touches only these names):"
  echo "    for s in $_svcs; do while security delete-generic-password -s \"\$s\" >/dev/null 2>&1; do :; done; done"
fi

if [ "$RM_CHRONOS" = 1 ]; then
  echo "== Chronos"
  # (the --purge-chronos question was asked first, before any change)
  CH=""
  if ! runs_elsewhere; then   # a scheduler of the owner's own is never unloaded, whichever uninstaller is at hand
    for d in "$REMEMBERED" "$VENDOR/chronos"; do [ -n "$d" ] && [ -x "$d/uninstall.sh" ] && { CH="$d"; break; }; done
    [ -z "$CH" ] && [ -n "$BUNDLED" ] && [ -x "$BUNDLED/uninstall.sh" ] && bundled_may_remove && CH="$BUNDLED"
  fi
  # the record goes with the Chronos it names
  drop_record() {
    { [ "$KEEP_REC" = 1 ] && [ "$JOBS_OK" = 1 ]; } || return 0
    if rm -rf "$TCFG/chronos-dir"; then echo "  removed chronos-dir"; else failed "deleting $TCFG/chronos-dir"; fi
    rmdir "$TCFG" 2>/dev/null && echo "  $TCFG was empty and is removed"
  }
  if [ -n "$CH" ]; then
    CH_OK=1
    if [ "$PURGE" = 1 ]; then "$CH/uninstall.sh" --purge --yes || { CH_OK=0; failed "Chronos's uninstaller ($CH/uninstall.sh --purge)"; }
    else "$CH/uninstall.sh" || { CH_OK=0; failed "Chronos's uninstaller ($CH/uninstall.sh)"; }; fi
    [ "$CH_OK" = 1 ] && drop_record
  elif record_orphaned; then
    echo "  the folder Talos set Chronos up from ($REMEMBERED) is gone or incomplete, so its launchd jobs are removed here"
    if remove_jobs_here; then drop_record; else failed "removing the Chronos launchd jobs from $AGENTS"; fi
    if [ "$PURGE" = 1 ]; then
      # name the config folder only when it is Chronos's own (its uninstaller has the same rule): never "delete your home folder"
      _data="$(dirname "$CFG")"; [ "$(basename "$_data")" = chronos ] || _data="$CFG"
      failed "deleting Chronos's data: it was not deleted, because no Chronos uninstall.sh was found; delete $HOME/.chronos and $_data by hand if you want it gone"
    else echo "  Data kept (~/.chronos, ~/.config/chronos)."; fi
  elif [ -n "$RUNS_FROM" ] && [ -x "$RUNS_FROM/uninstall.sh" ]; then
    failed "removing Chronos: it runs from $RUNS_FROM, which Talos has no record of setting up, so it was left alone; to remove it, run: bash \"$RUNS_FROM/uninstall.sh\""
  elif [ -n "$RUNS_FROM" ]; then
    failed "removing Chronos: it runs from $RUNS_FROM, and no uninstall.sh for it was found; if Talos set it up, run apps/chronos/uninstall.sh in your Talos clone"
  elif [ -f "$TICK" ] || [ -f "$UI_JOB" ]; then
    _job="$TICK"; [ -f "$_job" ] || _job="$UI_JOB"
    failed "removing Chronos: $_job does not say which folder it runs from, so it was left alone; if Talos set it up, run apps/chronos/uninstall.sh in your Talos clone"
  else
    failed "removing Chronos: no Chronos folder with an uninstall.sh was found; run apps/chronos/uninstall.sh in your Talos clone"
  fi
fi

if [ "$RM_MEM" = 1 ]; then
  echo "== Semantic memory search"
  _data="${XDG_DATA_HOME:-$HOME/.local/share}/talos"
  # what memory search added: its search model and its reranker. models/ also holds the voice models (Kokoro, whisper,
  # diarization), which stay.
  for d in models/fastembed models/bge-reranker-v2-m3-int8; do
    if [ ! -d "$_data/$d" ]; then echo "  no $_data/$d"
    elif rm -rf "$_data/$d"; then echo "  removed $_data/$d"; else failed "deleting $_data/$d"; fi
  done
  rmdir "$_data/models" 2>/dev/null || true
  rm -f "$_data/memory-setup.lock"
  # the venv is shared: the Kokoro voice and yt-fetch (youtube-transcript-api) run in it too
  _shared_pkg() { local p; for p in "$1"/lib/python*/site-packages/kokoro_onnx* "$1"/lib/python*/site-packages/youtube_transcript_api*; do [ -e "$p" ] && return 0; done; return 1; }
  if [ ! -d "$_data/venv" ]; then echo "  no $_data/venv"
  elif [ -d "$_data/models/kokoro" ] || _shared_pkg "$_data/venv"; then
    rm -f "$_data/venv/.talos-memory-ok"
    echo "  kept $_data/venv: the voice or yt-fetch uses it too (search is switched off in it; delete the venv by hand if you drop the voice as well)"
  elif rm -rf "$_data/venv"; then echo "  removed $_data/venv"; else failed "deleting $_data/venv"; fi
  echo "  (the per-agent index, <agent folder>/.index/, stays with the agent folder and can be deleted by hand)"
fi

# clone_state DIR: what the one rule for this clone (apps/chronos/old-clone.sh, beside this kit or in the Chronos install.sh recorded) says
# of it: "unchanged", "changed: <what>" or "unknown: <why>". Deleting also loses what moving off the clone does not, so that counts here too:
#   - commits that are not checked out and on no remote branch: on a branch, a tag or a stash (--all), or only in a reflog (made on a detached
#     HEAD). A tag counts because its reflog entry expires; every tag of the old Chronos repository, which is frozen, is on one of its branches.
#     The reflogs of remote branches do not count: they name what upstream had before it rewrote a branch.
#   - a linked git worktree: its folder is elsewhere, but its git data is in the clone.
clone_state() {
  local f st n logs trees
  for f in "$KIT/../apps/chronos/old-clone.sh" "${REMEMBERED:-$KIT}/old-clone.sh"; do [ -f "$f" ] && break; done
  [ -f "$f" ] || { echo "unknown: this copy of the kit has no apps/chronos beside it; run uninstall.sh from your Talos clone"; return; }
  st="$(. "$f" && chronos_old_clone_state "$1")"
  [ "$st" = unchanged ] || { echo "${st:-unknown: the check did not run}"; return; }
  logs="$(git -C "$1" -c log.showSignature=false log -g --all --format='%gD %H' 2>/dev/null)" &&
    n="$(printf '%s\n' "$logs" | sed -e '/^refs\/remotes\//d' -e 's/^.* //' -e '/^$/d' | git -C "$1" rev-list --count --all --stdin --not --remotes HEAD 2>/dev/null)" &&
    trees="$(git -C "$1" worktree list --porcelain 2>/dev/null)" && [ -n "$n" ] && [ -n "$trees" ] || { echo "unknown: its git history could not be read"; return; }
  if [ "$n" != 0 ]; then echo "changed: commits of your own that are not checked out"
  elif [ "$(printf '%s\n' "$trees" | grep -c '^worktree ')" != 1 ]; then echo "changed: a git worktree of yours is linked to it"
  else echo unchanged; fi
}
if [ "$KEEP_CLONE" != 1 ] && [ -d "$VENDOR/chronos" ] && [ ${#FAILED[@]} -gt 0 ]; then
  # Chronos (its launchd agents, or the jobs still registered) may still run from it: kept until a run that fails nothing
  echo "kept the Chronos clone at $VENDOR/chronos (a step above failed)"
elif [ "$KEEP_CLONE" != 1 ] && [ -d "$VENDOR/chronos" ]; then
  if [ "$RM_CHRONOS" = 1 ] || [ ! -f "$CFG" ]; then
    _cs="$(clone_state "$VENDOR/chronos")"
    case "$_cs" in
      unchanged) if rm -rf "$VENDOR/chronos"; then echo "removed the pinned Chronos clone at $VENDOR/chronos"; else failed "deleting $VENDOR/chronos"; fi ;;
      "changed: "*) echo "kept the Chronos clone at $VENDOR/chronos: it is not as Talos installed it (${_cs#changed: }). Delete that folder by hand if you do not need it." ;;
      *) echo "kept the Chronos clone at $VENDOR/chronos: Talos could not check it for changes of yours (${_cs#unknown: }). Look inside, then delete that folder by hand if you do not need it." ;;
    esac
    rmdir "$VENDOR" 2>/dev/null || true
  else echo "kept the Chronos clone at $VENDOR/chronos (Chronos is still installed; pass --remove-chronos to remove both)"; fi
fi
echo
if [ ${#FAILED[@]} -gt 0 ]; then
  echo "Not done: these steps failed (their messages are above):" >&2
  for _f in "${FAILED[@]}"; do echo "  - $_f" >&2; done
  echo "Your agent folder ($AGENT_DIR) is yours and nothing in it was deleted$([ "$EDITED_SETTINGS" = 1 ] && echo "; the Chronos hook entry was removed from its .claude/settings.json"). Fix the problem and run this again." >&2
  exit 1
fi
if [ "$EDITED_SETTINGS" = 1 ]; then
  echo "Done. Your agent folder ($AGENT_DIR) is yours and nothing in it was deleted."
  echo "The one change inside it: the Chronos hook entry was removed from $AGENT_DIR/.claude/settings.json."
else
  echo "Done. Your agent folder ($AGENT_DIR) was not touched."
fi
