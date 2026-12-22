#!/bin/bash
# Talos uninstaller. Removes what install.sh put OUTSIDE your agent folder. Never deletes the agent folder.
#
#   ./uninstall.sh [--agent-dir DIR] [--remove-chronos | --purge-chronos] [--keep-clone] [--purge-app] [--yes]
#
#   (default)          unregister the talos-* jobs from Chronos (their prompts and entries), remove the
#                      Chronos SessionStart hook from the agent's settings, delete the files the kit itself wrote in
#                      ~/.config/talos (agent-dir, chronos-dir, chronos-not-added.json and .log, vault-dir, notify/, talos-app-bin, notify-errors.log, and the notify.env,
#                      notify.env.example, telegram.json, telegram-mirror.on files older kit versions wrote). Anything else there is kept and listed, never deleted.
#                      chronos-dir (where Chronos is) stays while Chronos is still installed: --remove-chronos needs it later.
#   --agent-dir DIR    the agent folder whose settings.json carries the Chronos hook (default: the folder
#                      install.sh recorded in ~/.config/talos/agent-dir, else ~/talos-agent)
#   --remove-chronos   also run Chronos's own uninstaller (unloads and removes its two launchd agents; keeps data)
#   --purge-chronos    same, plus delete ~/.chronos and ~/.config/chronos. Takes ANY jobs you added yourself with it.
#   --keep-clone       leave the pinned Chronos clone in ~/.local/share/talos
#   --remove-memory-search  also delete what semantic search put in ~/.local/share/talos: its search model, its reranker, and
#                      the shared venv unless the voice or yt-fetch uses it too (then the venv stays). Voice models are kept.
#                      A per-agent .index/ lives in the agent folder.
#   --purge-app        also delete the Talos app's data (app/, action-rules.yaml, brand.json). Asked first, before
#                      anything changes: type 'purge-app' on a real terminal; refused when stdin is not one, even with
#                      --yes. Unknown entries in ~/.config/talos are still kept and listed for you to delete by hand.
#   --yes              do not ask before the destructive options
#
# Your agent folder (memory, wiki, notes) is yours: delete it by hand when you are sure. See UNINSTALL.md.
set -u
KIT="$(cd "$(dirname "$0")" && pwd)"
. "$KIT/scripts/_talos_py.sh"; talos_use_python; talos_use_git   # python3 and git by path, never the Apple stubs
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
  read -r -p "--purge-app deletes the Talos app's data in ${XDG_CONFIG_HOME:-$HOME/.config}/talos (app/, action-rules.yaml, brand.json) on top of the kit's files. Type 'purge-app': " ans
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
# The record is worth keeping while Chronos is installed and the folder it names can still uninstall it.
KEEP_REC=0
if { [ -f "$TICK" ] || [ -f "$AGENTS/io.github.chronos.ui.plist" ]; } && [ -n "$REMEMBERED" ] && [ -x "$REMEMBERED/uninstall.sh" ]; then KEEP_REC=1; fi

# the folder the scheduler runs from, as its launchd file says; nothing when there is no such file or it cannot be read
tick_folder() {
  [ -f "$TICK" ] || return 0
  "$PY" - "$TICK" <<'PYEOF' 2>/dev/null
import plistlib, sys
end = "/bin/chronos-tick.sh"
with open(sys.argv[1], "rb") as fh:
    args = plistlib.load(fh).get("ProgramArguments") or []
print(next((str(a)[:-len(end)] for a in args if str(a).endswith(end)), ""))
PYEOF
}
# bundled_may_remove RUNTIME: with no record, may this clone's own copy (apps/chronos) uninstall the scheduler? Only one that runs from
# this clone, from the clone an older kit made, or from the copy Chronos's installer makes; or when none is scheduled. One that runs from
# any other folder, or whose launchd file cannot be read, may be the owner's own: never.
bundled_may_remove() {
  [ -f "$TICK" ] || return 0
  [ -n "$1" ] || return 1
  [ "$1" = "$VENDOR/chronos" ] && return 0
  [ "$1" = "$HOME/.local/share/chronos" ] && [ ! -e "$1/.git" ] && return 0
  [ "$1" -ef "$BUNDLED" ]
}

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
# The Talos app shares this folder, and so can the user's own files. Delete ONLY names the kit itself writes
# (install.sh and the notify setup); everything else is kept and listed. Never `rm -rf` the folder.
# notify.env, notify.env.example, telegram.json and telegram-mirror.on are legacy files from older kit versions.
KIT_NAMES=" agent-dir chronos-dir chronos-not-added.json chronos-not-added.log vault-dir notify talos-app-bin notify-errors.log notify.env notify.env.example telegram.json telegram-mirror.on "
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
             if [ "$PURGE_APP" = 1 ]; then
               if rm -rf "$_e"; then echo "  removed $_n (the app's data)"; else failed "deleting $_e"; fi
             else KEPT_APP+=("$_n"); fi ;;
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

if [ "$RM_CHRONOS" = 1 ]; then
  echo "== Chronos"
  # (the --purge-chronos question was asked first, before any change)
  CH=""
  for d in "$REMEMBERED" "$VENDOR/chronos"; do [ -n "$d" ] && [ -x "$d/uninstall.sh" ] && { CH="$d"; break; }; done
  if [ -z "$CH" ]; then
    BUNDLED="$(cd "$KIT/.." 2>/dev/null && pwd)/apps/chronos"   # the copy in the same clone, which install.sh uses
    _run="$(tick_folder)"
    [ -x "$BUNDLED/uninstall.sh" ] && bundled_may_remove "$_run" && CH="$BUNDLED"
  fi
  if [ -n "$CH" ]; then
    CH_OK=1
    if [ "$PURGE" = 1 ]; then "$CH/uninstall.sh" --purge --yes || { CH_OK=0; failed "Chronos's uninstaller ($CH/uninstall.sh --purge)"; }
    else "$CH/uninstall.sh" || { CH_OK=0; failed "Chronos's uninstaller ($CH/uninstall.sh)"; }; fi
    if [ "$KEEP_REC" = 1 ] && [ "$CH_OK" = 1 ] && [ "$JOBS_OK" = 1 ]; then
      if rm -rf "$TCFG/chronos-dir"; then echo "  removed chronos-dir"; else failed "deleting $TCFG/chronos-dir"; fi
      rmdir "$TCFG" 2>/dev/null && echo "  $TCFG was empty and is removed"
    fi
  elif [ -n "$_run" ] && [ -x "$_run/uninstall.sh" ]; then
    failed "removing Chronos: it runs from $_run, which Talos has no record of setting up, so it was left alone; to remove it, run: bash \"$_run/uninstall.sh\""
  elif [ -n "$_run" ]; then
    failed "removing Chronos: it runs from $_run, and no uninstall.sh for it was found; if Talos set it up, run apps/chronos/uninstall.sh in your Talos clone"
  elif [ -f "$TICK" ]; then
    failed "removing Chronos: $TICK does not say which folder it runs from, so it was left alone; if Talos set it up, run apps/chronos/uninstall.sh in your Talos clone"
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
  # the venv is shared: the Kokoro voice and yt-fetch (youtube-transcript-api) run in it too
  _shared_pkg() { local p; for p in "$1"/lib/python*/site-packages/kokoro_onnx* "$1"/lib/python*/site-packages/youtube_transcript_api*; do [ -e "$p" ] && return 0; done; return 1; }
  if [ ! -d "$_data/venv" ]; then echo "  no $_data/venv"
  elif [ -d "$_data/models/kokoro" ] || _shared_pkg "$_data/venv"; then
    rm -f "$_data/venv/.talos-memory-ok"
    echo "  kept $_data/venv: the voice or yt-fetch uses it too (search is switched off in it; delete the venv by hand if you drop the voice as well)"
  elif rm -rf "$_data/venv"; then echo "  removed $_data/venv"; else failed "deleting $_data/venv"; fi
  echo "  (the per-agent index, <agent folder>/.index/, stays with the agent folder and can be deleted by hand)"
fi

if [ "$KEEP_CLONE" != 1 ] && [ -d "$VENDOR/chronos" ] && [ ${#FAILED[@]} -gt 0 ]; then
  # Chronos (its launchd agents, or the jobs still registered) may still run from it: kept until a run that fails nothing
  echo "kept the Chronos clone at $VENDOR/chronos (a step above failed)"
elif [ "$KEEP_CLONE" != 1 ] && [ -d "$VENDOR/chronos" ]; then
  if [ "$RM_CHRONOS" = 1 ] || [ ! -f "$CFG" ]; then
    if rm -rf "$VENDOR/chronos"; then echo "removed the pinned Chronos clone at $VENDOR/chronos"; else failed "deleting $VENDOR/chronos"; fi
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
