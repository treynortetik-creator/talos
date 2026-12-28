# Sourced by the root install.sh (step 4): whose Chronos is on this Mac, and so what the kit may do to it.
# The kit's record (~/.config/talos/chronos-dir) names the Chronos Talos set up:
#   - this clone's apps/chronos: Talos's own and current, nothing to install again (CHRONOS_ADD=0), unless its launchd timer is not on
#     this Mac (a Mac restored from a copy): then the timer is installed again, but never one the owner took out (chronos_timer_restore_due);
#   - the clone an older kit made (~/.local/share/talos/chronos): Talos's own, moved to apps/chronos (config and jobs kept) when nobody
#     changed it. A changed one is never moved: it is left as it is and the owner is told once (apps/chronos/old-clone.sh decides, for
#     this file, kit/install.sh and apps/chronos/refresh-live.sh alike);
#   - no record, no job and nothing that starts it (what an uninstall leaves): nobody's, a new one is made (chronos_leftover);
#   - no record but a config (made by hand), or a record naming any other folder (--chronos-path, a Chronos of your own):
#     the owner's, never taken over (CHRONOS_FOREIGN=1). Not by a plain run, not by a feature flag on an existing agent
#     (--with-vault, --with-memory-search), and not by --with-chronos either (the Mac app passes it on every Create). Only
#     --reinstall-chronos (or a --chronos-path DIR you name) says "take it over". The kit then gets --no-chronos: no jobs
#     registered, none turned on, no session hook.
# One rule for both installers (the root install.sh sources this file, and so does kit/install.sh), so a direct kit call and the
# root installer agree on whose Chronos a record names.
# A new run that stopped before the scheduler was in place leaves a marker (install-chronos-marker.sh): the record then names a Chronos
# that is Talos's own and NOT finished, so the next run finishes it (its installer runs again) and never calls it hand-made.
# shellcheck source=install-chronos-marker.sh
. "$(dirname "${BASH_SOURCE[0]}")/install-chronos-marker.sh"
_tp="$(dirname "${BASH_SOURCE[0]}")/_talos_py.sh"; [ ! -f "$_tp" ] || { . "$_tp"; talos_use_python; }   # python3 by path, never the Apple stub

# chronos_handmade_after_unfinished AGENT_DIR: 0 when a run of Talos stopped before its Chronos was in place (the marker is there) and a
# Chronos was made by hand since: the config's workspace is an existing folder that is not this agent folder and has no .talos-version.
# A Talos folder is always stamped before Chronos runs and Chronos's installer always makes its workspace, so that folder is not one
# Talos made: the Chronos is the owner's and is left alone. Only while the marker is present; an agent folder that Talos kept (stamped)
# or the same workspace is Talos's and gets finished. A Chronos whose jobs.json holds a talos- job is never hand-made (Talos finished it
# once: a takeover keeps the owner's workspace).
chronos_handmade_after_unfinished() {
  local cfg="${CHRONOS_CONFIG:-$HOME/.config/chronos/config.json}" w a
  chronos_marker_present || return 1
  [ -f "$cfg" ] || return 1
  # a Chronos that Talos ever finished holds talos- jobs; one made by hand after an unfinished run holds none (an unreadable or bad
  # jobs.json says nothing: the answer is then the workspace's, below)
  python3 -c 'import json, os, sys
try:
    jobs = json.load(open(os.path.join(os.path.dirname(sys.argv[1]), "jobs.json")))
    sys.exit(0 if any(isinstance(j, dict) and str(j.get("id", "")).startswith("talos-") for j in jobs) else 1)
except Exception:
    sys.exit(1)' "$cfg" 2>/dev/null && return 1
  w="$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1])).get("workspace") or "")' "$cfg" 2>/dev/null)" || return 1
  case "$w" in "~"|"~/"*) w="$HOME${w#\~}" ;; esac
  { [ -n "$w" ] && [ -d "$w" ]; } || return 1
  [ ! -f "$w/.talos-version" ] || return 1
  w="$(cd "$w" && pwd -P)" || return 1
  a="$(cd "$1" 2>/dev/null && pwd -P)" || a="$1"
  [ "$w" != "$a" ]
}

# chronos_record_is_ours REC BUNDLED VENDOR: 0 when REC names a Chronos Talos set up: this clone's apps/chronos (BUNDLED), the older
# Talos clone (VENDOR, matched by NAME: the folder need not exist), or the apps/chronos of another Talos checkout (its kit/install.sh
# is there). An older Windows PC Setup relied on the VENDOR match: it writes that name
# as the record for a Chronos an earlier Setup downloaded, so the install moves it onto apps/chronos. Do not make the match need the
# folder (kit/scripts/test-install.sh pins it). For any other record, a folder that is gone (an unplugged disk) says nothing
# about whose it was, so it is left alone. An empty record, and a record naming any other folder, are not Talos's.
chronos_record_is_ours() {
  local r="$1" p
  [ -n "$r" ] || return 1
  if [ "$r" = "$2" ] || [ "$r" = "$3" ]; then return 0; fi
  case "$r" in
    */apps/chronos) p="${r%/apps/chronos}"; if [ -f "$p/kit/install.sh" ]; then return 0; fi ;;
  esac
  return 1
}

# chronos_leftover CONFIG: 0 on a Mac when this scheduler belongs to nobody, so a new one can be made in its place: Talos has no record of
# it, no job is in it, and nothing starts it. What an uninstall leaves is one: its note "taken out" says nothing about a new setup.
# Any doubt (a list that can't be read, a prompt without its job, a timer of any kind, one turned off in launchd) says no.
chronos_leftover() {
  local talos="${XDG_CONFIG_HOME:-$HOME/.config}/talos" ag="${CHRONOS_LAUNCHAGENTS_DIR:-$HOME/Library/LaunchAgents}" g
  { [ "$(uname -s)" = Darwin ] && [ -f "$1" ] && [ ! -L "$1" ]; } || return 1
  if chronos_marker_present || [ -e "$talos/chronos-dir" ] || [ -L "$talos/chronos-dir" ]; then return 1; fi
  if ! chronos_timer_missing || [ -e "$ag/io.github.chronos.ui.plist" ] || chronos_timer_own >/dev/null || chronos_timer_off; then return 1; fi
  g="$(dirname "${BASH_SOURCE[0]}")/../../apps/chronos/launchd-guard.sh"
  if ! { [ -f "$g" ] && . "$g" && chronos_launchd_refused; } && launchctl print "gui/$(id -u)/io.github.chronos.tick" >/dev/null 2>&1; then return 1; fi
  python3 - "$1" 2>/dev/null <<'PYEOF'
import json, os, sys
with open(sys.argv[1], encoding="utf-8") as fh:
    cfg = json.load(fh)
jobs, prompts = (os.path.expanduser(cfg.get(k) or "~/.config/chronos/" + d) for k, d in (("jobs_file", "jobs.json"), ("jobs_dir", "jobs")))
if os.path.lexists(jobs):
    with open(jobs, encoding="utf-8") as fh:
        if json.load(fh) != []:
            sys.exit(1)
sys.exit(1 if os.path.lexists(prompts) and [n for n in os.listdir(prompts) if n != ".DS_Store"] else 0)
PYEOF
}

# chronos_timer_needs_enable: 0 on Linux when Chronos's installer left its "deferred" marker (~/.chronos/timer-deferred: it could not
# turn the timer on for want of a user session, and was not told --no-load), the timer files are written, the timer is not enabled,
# and systemd's user session answers now. Chronos's installer then turns it on: a plain rerun of ./install.sh. Without the marker
# nothing here ever touches the timer, so one the owner switched off or masked stays as he left it.
chronos_timer_needs_enable() {
  [ "$(uname -s)" = Linux ] || return 1
  [ -f "$HOME/.chronos/timer-deferred" ] || return 1
  [ -f "${CHRONOS_SYSTEMD_DIR:-$HOME/.config/systemd/user}/chronos-tick.timer" ] || return 1
  command -v systemctl >/dev/null 2>&1 || return 1
  systemctl --user show-environment >/dev/null 2>&1 || return 1
  # already on (the owner turned it on by hand, as the installer's words say): the marker has done its job
  if systemctl --user is-enabled chronos-tick.timer >/dev/null 2>&1; then rm -f "$HOME/.chronos/timer-deferred"; return 1; fi
}
# The Mac's timer: a config and a record can come back with a copy of the owner's folders while the launchd file does not.
# chronos_timer_missing: 0 on a Mac with no tick file in LaunchAgents.
chronos_timer_missing() {
  local p="${CHRONOS_LAUNCHAGENTS_DIR:-$HOME/Library/LaunchAgents}/io.github.chronos.tick.plist"
  [ "$(uname -s)" = Darwin ] && [ ! -e "$p" ] && [ ! -L "$p" ]
}
# chronos_timer_kept_out: prints why a missing timer is the owner's choice, or returns 1 when nothing says so. It is one when
#   - Chronos's uninstaller took it out (apps/chronos/uninstall.sh leaves ~/.chronos/timer-removed; its installer removes that file),
#   - the tick is turned off in launchd (launchctl disable), or
#   - something else of the owner's starts the tick: another file in LaunchAgents, or a line in the crontab.
# launchctl and crontab answer for the real login, so with a pretend HOME (apps/chronos/launchd-guard.sh) they are not asked.
chronos_timer_kept_out() {
  if [ -e "$HOME/.chronos/timer-removed" ]; then echo "it was taken out with Chronos's uninstaller"; return 0; fi
  if chronos_timer_own; then return 0; fi
  if chronos_timer_off; then echo "it is turned off in launchd"; return 0; fi
  return 1
}
# chronos_timer_own: prints what else of the owner's starts the tick, or returns 1
chronos_timer_own() {
  local ag="${CHRONOS_LAUNCHAGENTS_DIR:-$HOME/Library/LaunchAgents}" f g
  for f in "$ag"/*.plist; do
    case "${f##*/}" in io.github.chronos.*) continue ;; esac
    if [ -f "$f" ] && grep -q 'chronos-tick\.sh' "$f" 2>/dev/null; then echo "your own $f runs the scheduler"; return 0; fi
  done
  g="$(dirname "${BASH_SOURCE[0]}")/../../apps/chronos/launchd-guard.sh"
  if [ -f "$g" ] && . "$g" && chronos_launchd_refused; then return 1; fi
  # (read whole, never `grep -q` at the end of a pipe: under pipefail an early exit there would read as "no")
  if [ -n "$(crontab -l 2>/dev/null | grep -v '^[[:space:]]*#' | grep 'chronos-tick\.sh')" ]; then echo "your crontab runs the scheduler"; return 0; fi
  return 1
}
# chronos_timer_off: 0 when the tick is turned off in launchd
chronos_timer_off() {
  local g; g="$(dirname "${BASH_SOURCE[0]}")/../../apps/chronos/launchd-guard.sh"
  if [ -f "$g" ] && . "$g" && chronos_launchd_refused; then return 1; fi
  [ -n "$(launchctl print-disabled "gui/$(id -u)" 2>/dev/null | grep -E '"io\.github\.chronos\.tick" => (disabled|true)')" ]
}
# A run that puts back only the timer leaves the empty file ~/.chronos/timer-restoring until launchd has the tick. Chronos's installer writes the
# timer's file before it loads it, so after a kill or a power cut in between the file alone would look like a finished install. (The marker of
# install-chronos-marker.sh is not used for this: it has the next run register Talos's jobs too, also one the owner deleted.)
# chronos_timer_unfinished: 0 on a Mac while that file is there.
chronos_timer_unfinished() { [ "$(uname -s)" = Darwin ] && [ -e "$HOME/.chronos/timer-restoring" ]; }
# chronos_timer_note: leaves the file; sets TIMER_NOTE_NEW=1 when it was not there before
chronos_timer_note() {
  TIMER_NOTE_NEW=0
  [ ! -e "$HOME/.chronos/timer-restoring" ] || return 0
  if ( umask 077; mkdir -p "$HOME/.chronos" && : > "$HOME/.chronos/timer-restoring" ) 2>/dev/null; then TIMER_NOTE_NEW=1
  else say "   (could not write $HOME/.chronos/timer-restoring: if this run is cut short, use ./install.sh --reinstall-chronos to put the timer back)"; fi
}
# chronos_timer_restore_due: 0 when the timer is missing, or a run that put it back did not finish, and nothing says the owner wants it so
chronos_timer_restore_due() { { chronos_timer_missing || chronos_timer_unfinished; } && ! chronos_timer_kept_out >/dev/null; }
# chronos_timer_kept_out_words WHY: what the owner is told when the timer stays out
chronos_timer_kept_out_words() {
  case "$1" in
    your\ *) echo "Chronos: its background timer is not on this Mac and $1, so Talos did not add a second one. To use Talos's own timer: remove yours, then ./install.sh --reinstall-chronos" ;;
    *turned\ off*) echo "Chronos: its background timer is not on this Mac and $1, so Talos left it out and scheduled jobs do not run by themselves. To put it back: launchctl enable gui/$(id -u)/io.github.chronos.tick, then ./install.sh --reinstall-chronos" ;;
    *) echo "Chronos: its background timer is not on this Mac ($1), so Talos left it out and scheduled jobs do not run by themselves. To put it back: ./install.sh --reinstall-chronos" ;;
  esac
}

# What a run that puts the timer back may say about the owner's jobs is read from the jobs list itself, before and after: other parts of the
# same run can change it (a new agent folder gets Talos's missing jobs, and so do --full-access-jobs and the memory search's setup).
# chronos_jobs_snapshot: prints the jobs list as one line, [[id, on or off, fingerprint of the rest], ...]; [] for no list, ? when it cannot be read.
chronos_jobs_snapshot() {
  python3 - "${CHRONOS_CONFIG:-$HOME/.config/chronos/config.json}" 2>/dev/null <<'PYEOF' || echo '?'
import hashlib, json, os, sys
with open(sys.argv[1], encoding="utf-8") as fh:
    path = os.path.expanduser(str(json.load(fh).get("jobs_file") or "~/.config/chronos/jobs.json"))
jobs = []
if os.path.lexists(path):
    with open(path, encoding="utf-8") as fh:
        jobs = json.load(fh)
if not isinstance(jobs, list) or not all(isinstance(j, dict) for j in jobs):
    sys.exit(1)
def row(j):
    rest = {k: v for k, v in j.items() if k not in ("enabled", "updated")}   # "updated" is only the date of the last save
    return [str(j.get("id")), bool(j.get("enabled")), hashlib.sha256(json.dumps(rest, sort_keys=True).encode()).hexdigest()[:16]]
print(json.dumps(sorted(row(j) for j in jobs)))
PYEOF
}
# chronos_jobs_words BEFORE: what became of the jobs since that snapshot, in words. "As they were" only when both lists were read and are the same.
chronos_jobs_words() {
  python3 - "${1:-?}" "$(chronos_jobs_snapshot)" 2>/dev/null <<'PYEOF' || echo "your jobs list could not be compared with the one before this run, so look at which jobs are on (SETUP.md, step 9.1)"
import json, re, sys
before, after = (json.loads(a) for a in sys.argv[1:3])   # "?" is no JSON: nothing is claimed
if before == after:
    print("your jobs are as they were")
    sys.exit(0)
was, now = ({r[0]: r[1:] for r in rows} for rows in (before, after))
name = lambda i: re.sub(r"[^A-Za-z0-9_.-]", "?", i)
both = [i for i in now if i in was]
said = [
    ("added", ["%s (%s)" % (name(i), "on" if now[i][0] else "off") for i in now if i not in was]),
    ("turned on", [name(i) for i in both if now[i][0] and not was[i][0]]),
    ("turned off", [name(i) for i in both if was[i][0] and not now[i][0]]),
    ("changed", [name(i) for i in both if was[i][1] != now[i][1]]),
    ("removed", [name(i) for i in was if i not in now]),
]
said = ["%s: %s" % (what, ", ".join(ids)) for what, ids in said if ids]
if not said:
    sys.exit(1)
rest = "; your other jobs are as they were" if any(was[i] == now[i] for i in both) else ""
print("the jobs list changed in this run (%s)%s" % ("; ".join(said), rest))
PYEOF
}

# chronos_make_ours CHRONOS_DIR PY CONFIG REGISTERED: hands a scheduler Talos has just made to Talos: its shipped jobs are recorded as they
# were written a moment ago, and Talos runs the jobs, with approval on. REGISTERED is what talos-jobs.py register said. Returns 1, with
# nothing changed, when the list holds any job this run did not write: that one is the owner's to look at.
chronos_make_ours() {
  REG="$4" "$2" - "$3" <<'PYEOF' 2>/dev/null || return 1
import json, os, re, sys
with open(sys.argv[1], encoding="utf-8") as fh:
    cfg = json.load(fh)
with open(os.path.expanduser(cfg.get("jobs_file") or "~/.config/chronos/jobs.json"), encoding="utf-8") as fh:
    ids = [j["id"] for j in json.load(fh)]
wrote = re.findall(r"^ *registered (talos-[a-z0-9-]+) \(disabled\)$", os.environ["REG"], re.M)
sys.exit(0 if ids and sorted(ids) == sorted(wrote) else 1)
PYEOF
  chronos_hand_over "$1" "$2" "$3"
}
# chronos_hand_over CHRONOS_DIR PY CONFIG: records every job as it stands, then turns the switch (the last thing migrate does); one yes for each job
chronos_hand_over() {
  local _out; _out="$(printf 'y\n%.0s' {1..60} | CHRONOS_CONFIG="$3" "$2" "$1/bin/chronos" api migrate 2>/dev/null)" || return 1
  case "$_out" in *'"switched": true'*) ;; *) return 1 ;; esac
}

# chronos_left_by_setup CHRONOS_DIR PY CONFIG: 0 when this scheduler is one an older Talos (0.1.64 or before) set up for the Mac app and left as
# if another timer ran its jobs, and nothing says the owner wants it so. Talos's update then hands it over (apps/chronos/refresh-live.sh).
# Never when any of these holds, and the question in the app stays:
#   - the config names a runner or an approval rule, or a job has an approved record: somebody has answered;
#   - Talos's record names another scheduler, its setup did not finish, or the Mac app uses another checkout (or there is no app);
#   - the owner took the timer out or turned it off, or another file or the crontab starts the scheduler (chronos_timer_kept_out);
#   - a job is not one Talos wrote, or what it does was changed.
chronos_left_by_setup() {
  local _talos="${XDG_CONFIG_HOME:-$HOME/.config}/talos" _root="${1%/apps/chronos}" _d _app="" _agent _plist
  _plist="${CHRONOS_LAUNCHAGENTS_DIR:-$HOME/Library/LaunchAgents}/io.github.chronos.tick.plist"
  [ "$(cd "$(cat "$_talos/chronos-dir" 2>/dev/null)" 2>/dev/null && pwd -P)" = "$1" ] || return 1
  if chronos_marker_present; then return 1; fi
  for _d in app.talos.desktop Talos; do   # (AutoSetup.recordFolders, in this order)
    [ -n "$_app" ] || _app="$(head -n 1 "$HOME/Library/Application Support/$_d/checkout" 2>/dev/null)"
  done
  [ -n "$_app" ] && [ "$(cd "$_app" 2>/dev/null && pwd -P)" = "$_root" ] || return 1
  grep -qF -e "$1/bin/chronos-tick.sh" -e "$HOME/.local/share/chronos/bin/chronos-tick.sh" "$_plist" 2>/dev/null || return 1
  if chronos_timer_kept_out >/dev/null; then return 1; fi
  "$2" - "$3" <<'PYEOF' 2>/dev/null || return 1
import json, os, sys
with open(sys.argv[1], encoding="utf-8") as fh:
    cfg = json.load(fh)
approved = os.path.join(os.path.expanduser(cfg.get("state_dir") or "~/.chronos/state"), "approved")
answered = "session_runner" in cfg or "approval_required" in cfg or (os.path.isdir(approved) and os.listdir(approved))
sys.exit(1 if answered else 0)
PYEOF
  _agent="$(cat "$_talos/agent-dir" 2>/dev/null)"
  [ -n "$_agent" ] && "$2" "$_root/kit/scripts/talos-jobs.py" as-shipped --agent-dir "$_agent" --chronos-config "$3" >/dev/null 2>&1
}

# chronos_no_load_asked: 0 when --no-load is among the kit flags given (the owner wants the files written and nothing started)
chronos_no_load_asked() {
  local _a
  for _a in ${KIT_ARGS[@]+"${KIT_ARGS[@]}"}; do [ "$_a" != --no-load ] || return 0; done
  return 1
}

# Needs: CHRONOS, REPO, KIT_ARGS, KIT_CHRONOS_ONLY, KARGS, and the installer's `say` and `fail`. Sets: _rec, CHRONOS_ADD, CHRONOS_FOREIGN,
# CHRONOS_TIMER_BACK (1: this run puts the missing or unfinished timer back), CHRONOS_JOBS_BEFORE (the jobs list before that) and CHRONOS_TIMER_OUT (why a missing timer stays out).
chronos_scope() {
  local _a _explicit=0 _whose _path=0 _vendor _st=""
  CHRONOS_ADD="$CHRONOS"; CHRONOS_FOREIGN=0; CHRONOS_KEPT=0; CHRONOS_UNKNOWN=0; CHRONOS_TIMER_BACK=0; CHRONOS_JOBS_BEFORE=""; CHRONOS_TIMER_OUT=""
  _rec="$(cat "${XDG_CONFIG_HOME:-$HOME/.config}/talos/chronos-dir" 2>/dev/null || true)"
  for _a in ${KIT_ARGS[@]+"${KIT_ARGS[@]}"}; do case "$_a" in --reinstall-chronos|--chronos-path) _explicit=1 ;; esac; [ "$_a" != --chronos-path ] || _path=1; done
  # (one that belongs to nobody counts as none: the kit puts its settings aside and makes a new one)
  if [ "$CHRONOS" = 1 ] && [ -f "${CHRONOS_CONFIG:-$HOME/.config/chronos/config.json}" ] \
    && { [ "$_explicit" = 1 ] || ! chronos_leftover "${CHRONOS_CONFIG:-$HOME/.config/chronos/config.json}"; }; then
    if [ "$_rec" = "$REPO/apps/chronos" ]; then
      if chronos_marker_present; then :   # Talos's own, not finished: its installer runs again
      elif chronos_timer_needs_enable && ! chronos_no_load_asked; then :   # Linux: the timer's files are written and systemd answers now: it runs again, and turns it on
      elif chronos_timer_restore_due; then CHRONOS_TIMER_BACK=1; CHRONOS_JOBS_BEFORE="$(chronos_jobs_snapshot)"   # a Mac restored from a copy: its installer writes the timer again, --no-load or not
      else
        CHRONOS_ADD=0   # a rerun changes nothing
        if [ "$_explicit" != 1 ] && chronos_timer_missing; then
          CHRONOS_TIMER_OUT="$(chronos_timer_kept_out)" || true
          say "   $(chronos_timer_kept_out_words "$CHRONOS_TIMER_OUT")"
        fi
      fi
    elif chronos_record_is_ours "$_rec" "$REPO/apps/chronos" "${TALOS_VENDOR_DIR:-$HOME/.local/share/talos}/chronos"; then   # moves to this copy ...
      # ... but only the clone an older kit made AND nobody changed (apps/chronos/old-clone.sh: the one rule, shared with kit/install.sh and
      # refresh-live.sh). A changed one is never moved, by any run; a folder that is gone has nothing to protect.
      _vendor="${TALOS_VENDOR_DIR:-$HOME/.local/share/talos}/chronos"
      if [ "$_rec" = "$_vendor" ] && [ "$_path" != 1 ]; then
        if [ -f "$REPO/apps/chronos/old-clone.sh" ] && . "$REPO/apps/chronos/old-clone.sh"; then _st="$(chronos_old_clone_state "$_vendor")"
        else _st="unknown: the rule that checks it was not found"; fi
        case "$_st" in none|unchanged) ;; unknown:*) CHRONOS_KEPT=1; CHRONOS_ADD=0; CHRONOS_UNKNOWN=1 ;; *) CHRONOS_KEPT=1; CHRONOS_ADD=0 ;; esac
      fi
    elif [ "$_explicit" != 1 ]; then CHRONOS_ADD=0; CHRONOS_FOREIGN=1; fi
    if [ "$CHRONOS_FOREIGN" != 1 ] && [ "$_explicit" != 1 ] && chronos_handmade_after_unfinished "$AGENT_DIR"; then CHRONOS_ADD=0; CHRONOS_FOREIGN=1; _rec=""; fi
  fi
  [ "$CHRONOS" = 1 ] && [ "$CHRONOS_FOREIGN" != 1 ] && [ "$CHRONOS_KEPT" != 1 ] || KARGS+=(--no-chronos)
  if [ "$CHRONOS_KEPT" = 1 ]; then
    [ ${#KIT_CHRONOS_ONLY[@]} -gt 0 ] && fail 2 "this computer runs its own changed copy of the scheduler, so Talos leaves it alone and ${KIT_CHRONOS_ONLY[*]} would change it. Nothing was changed."
    if [ "$CHRONOS_UNKNOWN" = 1 ]; then chronos_old_clone_unknown_words "${_st#unknown: }" | while IFS= read -r _l; do say "   $_l"; done
    elif chronos_old_clone_told_once "${_st#changed: }"; then chronos_old_clone_changed_words "${_st#changed: }" | while IFS= read -r _l; do say "   $_l"; done; fi
    return 0
  fi
  [ "$CHRONOS_FOREIGN" = 1 ] || return 0
  if [ -z "$_rec" ]; then _whose="was set up by hand"; else _whose="runs from $_rec"; fi
  [ ${#KIT_CHRONOS_ONLY[@]} -gt 0 ] && fail 2 "this computer's Chronos $_whose, so Talos leaves it alone and ${KIT_CHRONOS_ONLY[*]} would change it. To let Talos take it over (it moves to this clone's copy; its config and jobs are kept), add --reinstall-chronos. Nothing was changed."
  say "   Chronos: this computer's Chronos $_whose, so Talos left it alone (no jobs registered, none turned on, no session hook)."
  say "   To let Talos take it over (it moves to this clone's copy; its config and jobs are kept): ./install.sh --reinstall-chronos"
  # (only the missing file is looked at: launchd is never asked about a Chronos that is not Talos's)
  if chronos_timer_missing; then say "   Its background timer is not on this Mac. If you set this Mac up from a copy of your folders, its scheduled jobs do not run by themselves until that command puts the timer back."; fi
}

# chronos_not_moved_yet: 0 after a run that meant to add Chronos while the record still names the old clone (the move was refused: a job was
# running, or it could not be checked). The summary must not say "added" or "installed" then.
chronos_not_moved_yet() {
  local _r
  [ "${CHRONOS_ADD:-0}" = 1 ] && [ "${DRY:-0}" != 1 ] || return 1
  _r="$(cat "${XDG_CONFIG_HOME:-$HOME/.config}/talos/chronos-dir" 2>/dev/null || true)"
  [ "$_r" = "${TALOS_VENDOR_DIR:-$HOME/.local/share/talos}/chronos" ] && [ "$_r" != "${REPO:-}/apps/chronos" ]
}

# The closing "Chronos:" line of the install's summary.
chronos_closing_line() {
  if [ "${CHRONOS_KEPT:-0}" = 1 ] && [ "${CHRONOS_UNKNOWN:-0}" = 1 ]; then echo "left as it is (it could not be checked this time; it will check again next time)"
  elif [ "${CHRONOS_KEPT:-0}" = 1 ]; then echo "left as it is (your own changed copy)"
  elif chronos_not_moved_yet; then echo "not moved yet: a scheduled job was running (or it could not be checked). Run ./install.sh again when it has finished"
  elif [ "$CHRONOS_FOREIGN" = 1 ]; then echo "left alone: this computer's Chronos is not Talos's, so no jobs were added to it. ./install.sh --reinstall-chronos moves it to this clone's copy (config and jobs kept)"
  elif [ "$CHRONOS" = 1 ] && chronos_marker_present; then echo "not added: the agent is complete but the scheduler is not in place yet. ./install.sh (the same command, again) finishes it; $(chronos_log_path) says what stopped it (SETUP.md, step 9.1)"
  elif [ "$CHRONOS" = 1 ] && [ -n "${CHRONOS_TIMER_OUT:-}" ]; then echo "its background timer is not on this Mac, and Talos left it so: $CHRONOS_TIMER_OUT (step 4 above says how to change that)"
  elif [ "$CHRONOS" = 1 ] && [ "${CHRONOS_TIMER_BACK:-0}" = 1 ] && [ "${DRY:-0}" = 1 ]; then
    if chronos_timer_missing; then echo "its background timer is not on this Mac; it would be put back"; else echo "its background timer is not finished; it would be put back"; fi
  elif [ "$CHRONOS" = 1 ] && [ "${CHRONOS_TIMER_BACK:-0}" = 1 ] && chronos_no_load_asked; then echo "its background timer's files are written again, not started (--no-load); $(chronos_jobs_words "${CHRONOS_JOBS_BEFORE:-}")"
  elif [ "$CHRONOS" = 1 ] && [ "${CHRONOS_TIMER_BACK:-0}" = 1 ]; then echo "installed; its background timer is back on this Mac; $(chronos_jobs_words "${CHRONOS_JOBS_BEFORE:-}")"
  elif [ "$CHRONOS" = 1 ]; then echo 'installed; its jobs are off until you enable them (SETUP.md, step 9.1)'
  else echo 'not with this install (--no-chronos, a switch for the tests); ./install.sh adds it (SETUP.md, step 9.1)'; fi
}

# kit/install.sh, when no apps/chronos sits beside the kit (a kit copy inside an agent folder or a plugin release): which Chronos to use, decided
# before anything is written. Whose Chronos it is comes FIRST; only then is "no bundled Chronos" a reason to stop.
# chronos_shipped_dir REC VENDOR CFG REINSTALL: prints the folder to use and returns 0 (Talos's own, its folder complete: no move);
# returns 3 when the Chronos on this Mac is not Talos's (the caller leaves it alone, as in the repo); returns 1 with one plain message
# when there is none to use (no Chronos, or a record whose folder is gone, or --reinstall-chronos over one that is not ours).
chronos_shipped_dir() {
  local rec="$1" vendor="$2" cfg="$3" reinstall="$4" f
  if [ -f "$cfg" ]; then
    # BUNDLED is empty: a record can never equal a bundled folder that does not exist
    if chronos_record_is_ours "$rec" "" "$vendor"; then
      for f in install.sh bin/chronos lib/chronoslib.py; do [ -e "$rec/$f" ] || { rec=""; break; }; done
      if [ -n "$rec" ]; then printf '%s\n' "$rec"; return 0; fi
    elif [ "$reinstall" != 1 ]; then return 3; fi
  fi
  echo "this copy of the kit has no Chronos beside it (it is inside an agent folder, or in a clone older than the bundled Chronos): run ./install.sh in an up-to-date Talos clone, or add --no-chronos (or --chronos-path DIR). Nothing was changed." >&2
  return 1
}
