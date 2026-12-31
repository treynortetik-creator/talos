#!/bin/bash
# Chronos installer (macOS, with launchd).
#
#   ./install.sh [--workspace DIR] [--port N] [--no-ui] [--no-load] [--copy | --no-copy] [--with-examples] [--force-config] [--quiet]
#
# Creates the folders, writes ~/.config/chronos/config.json from the template (never overwrites an
# existing one unless --force-config), generates the UI token (mode 0600), renders both launchd plists
# with your paths and loads them with `launchctl bootstrap gui/$(id -u)`.
#
#   --workspace DIR   directory headless jobs run in (default ~/chronos-workspace, created if missing)
#   --port N          web UI port (default 4747)
#   --no-ui           install the scheduler only
#   --no-load         write everything but do not touch launchctl (useful for review)
#   --copy            copy the runtime to ~/.local/share/chronos and run from there. This is the DEFAULT
#                     when this checkout lives under ~/Desktop, ~/Documents or ~/Downloads, because
#                     macOS privacy (TCC) can stop launchd jobs reading those folders. --no-copy overrides.
#   --with-examples   install the example jobs (disabled) when you have no jobs.json yet
#   --force-config    overwrite an existing config.json
#   --quiet           print only warnings, errors and ONE summary line. For another installer that calls this one
#                     (Talos does); it adds its own next steps.
#
# Exit codes (the Talos kit reads them to say why a scheduler was not added, kit/scripts/install-chronos-marker.sh):
#   0 done   1 not supported here / other   2 bad option   10 python3 missing or older than 3.9   11 config, jobs or token step failed
#   12 a plist could not be written or failed plutil -lint
#   13 refused to load: launchctl is the system one but HOME is not this user's real home (nothing was loaded or written; --no-load
#      is never refused)
#   14 launchctl refused to load an agent   15 launchctl accepted the agents but the tick is not listed as loaded (checked for a few seconds)
# After 12, 14 and 15 nothing this run loaded stays loaded, a plist this run made is removed and one that was there is put back
# (and loaded again, best effort).
#
# Environment: CHRONOS_CONFIG (config path), CHRONOS_LAUNCHAGENTS_DIR (plist folder, for tests), CHRONOS_PYTHON (a stand-in
# python) and CHRONOS_PRINT_TRIES (seconds to wait for the tick to be listed), the last two with CHRONOS_TEST_MODE=1 only.
# CHRONOS_KEEP_CHANGED=1 (refresh-live.sh, an update): a launchd entry that is not exactly what an installer wrote is not rewritten,
# reloaded or unloaded; CHRONOS_ENTRY_DIRS names, one a line, the folders such an entry may also run from.
set -eu

SRC="$(cd "$(dirname "$0")" && pwd)"
WORKSPACE="$HOME/chronos-workspace"; PORT=4747; UI=1; LOAD=1; COPY=auto; EXAMPLES=0; FORCE=0; QUIET=0
while [ $# -gt 0 ]; do
  case "$1" in
    --workspace) WORKSPACE="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --no-ui) UI=0; shift ;;
    --no-load) LOAD=0; shift ;;
    --copy) COPY=yes; shift ;;
    --no-copy) COPY=no; shift ;;
    --with-examples) EXAMPLES=1; shift ;;
    --force-config) FORCE=1; shift ;;
    --quiet) QUIET=1; shift ;;
    -h|--help) awk 'NR > 1 && /^#/ { print; next } NR > 1 { exit }' "$0"; exit 0 ;;   # the whole header, however long it grows
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

say() { [ "$QUIET" = 1 ] || printf '%s\n' "$*"; }     # informational output; --quiet silences it (warnings and errors never go through say)

case "$(uname -s)" in
  Darwin) ;;
  *) echo "Chronos runs on macOS only." >&2; exit 1 ;;
esac
case "$PORT" in ''|*[!0-9]*) echo "--port must be a number" >&2; exit 2 ;; esac

PYFAIL=10   # exit code of a python problem (see "Exit codes" above)
PY=""
# TALOS_PYTHON (the Talos app's python3) first. Then /usr/bin/python3 (launchd's PATH reaches it) or the one on PATH, but never
# Apple's stub: with no command line tools, running it opens an install dialog. Decided by path; nothing is run to test it.
if [ -f "${TALOS_PYTHON:-}" ] && [ -x "$TALOS_PYTHON" ]; then PY="$TALOS_PYTHON"
else
  for _c in /usr/bin/python3 "$(command -v python3 || true)"; do
    [ -n "$_c" ] && [ -x "$_c" ] || continue
    # the stub (that path or a link to it) only counts with the tools installed; no xcode-select to ask counts as the stub
    if [ "$_c" -ef "${TALOS_TEST_SHIM_PYTHON:-/usr/bin/python3}" ] && [ "$(uname)" = Darwin ]; then { command -v xcode-select >/dev/null 2>&1 && xcode-select -p >/dev/null 2>&1; } || continue; fi
    PY="$_c"; break
  done
fi
# test seam: a stand-in python only with CHRONOS_TEST_MODE=1 (an unusable path counts as no python)
if [ "${CHRONOS_TEST_MODE:-}" = 1 ] && [ -n "${CHRONOS_PYTHON+x}" ]; then PY="$CHRONOS_PYTHON"; [ -x "$PY" ] || PY=""; fi
if [ -z "$PY" ]; then
  echo "python3 not found (open the Talos app to finish setup, or install the Xcode command line tools: xcode-select --install)" >&2
  exit "$PYFAIL"
fi
"$PY" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)' || { echo "Python 3.9 or newer is required." >&2; exit "$PYFAIL"; }
command -v claude >/dev/null 2>&1 || echo >&2 "warning: the 'claude' CLI is not on PATH. Install Claude Code and run 'claude' once to log in, or set claude_bin in the config."

# ---- never load a pretend HOME's agents into the real user's launchd (see launchd-guard.sh): refused before anything is written
if [ "$LOAD" = 1 ] && [ -f "$SRC/launchd-guard.sh" ]; then
  . "$SRC/launchd-guard.sh"
  if chronos_launchd_refused; then
    echo "Nothing was loaded and nothing was written: this HOME ($HOME) is not your own home folder, and launchctl would load these agents into your real login session. Run it as yourself with your own HOME (or add --no-load)." >&2
    exit 13
  fi
fi

# ---- where the runtime lives
# the home folder with its links resolved: a path made with pwd -P (macOS: /var is a link to /private/var) must still match it
HOMEP="$(cd "$HOME" 2>/dev/null && pwd -P || printf '%s' "$HOME")"
case "$SRC" in "$HOME/Desktop"/*|"$HOME/Documents"/*|"$HOME/Downloads"/*|"$HOMEP/Desktop"/*|"$HOMEP/Documents"/*|"$HOMEP/Downloads"/*) PROTECTED=1 ;; *) PROTECTED=0 ;; esac
if [ "$COPY" = auto ]; then COPY=no; [ "$PROTECTED" = 1 ] && COPY=yes; fi
# the checkout already sits where the copy would go (cloned straight into ~/.local/share/chronos): run it in place, never copy
# a folder onto itself (the copy loop would delete the checkout's own files first)
if [ "$COPY" = yes ] && [ "$(cd "$HOME/.local/share/chronos" 2>/dev/null && pwd -P)" = "$(cd "$SRC" && pwd -P)" ]; then
  COPY=no
  say "note: this checkout is already in ~/.local/share/chronos, so it runs from here; nothing was copied."
fi
INSTALL_DIR="$SRC"
if [ "$COPY" = yes ]; then
  INSTALL_DIR="$HOME/.local/share/chronos"
  [ "$PROTECTED" = 1 ] && say "note: this checkout is in a macOS-protected folder, so the runtime is copied to $INSTALL_DIR (see README, TCC)."
  # only a folder that is provably this installer's own copy is ever replaced (runtime-copy.sh, the one rule; uninstall.sh asks it too)
  if [ ! -f "$SRC/runtime-copy.sh" ]; then
    echo "$SRC/runtime-copy.sh is missing, so this installer cannot tell whether $INSTALL_DIR is its own copy. Get a complete Chronos and run its install.sh. Nothing was changed." >&2
    exit 1
  fi
  . "$SRC/runtime-copy.sh"
  if ! WHY="$(chronos_runtime_ours "$INSTALL_DIR")"; then
    OR=""; case "$WHY" in "is a git checkout"*) OR=", or run that checkout's own install.sh" ;; esac
    echo "$INSTALL_DIR $WHY, so this installer will not replace it. Move it aside (for example: mv $(printf '%q %q' "$INSTALL_DIR" "$INSTALL_DIR.mine")), then run this installer again$OR. Nothing was changed." >&2
    exit 1
  fi
  mkdir -p "$INSTALL_DIR"
  # the mark goes first, so a copy that is cut short is still known as ours; a whole one is not written again (a full disk would empty it)
  [ "$(chronos_copy_mark "$INSTALL_DIR")" = whole ] || printf '%s\n' "$CHRONOS_COPY_MARK_LINE" > "$INSTALL_DIR/$CHRONOS_COPY_MARK"
  for d in $CHRONOS_COPY_DIRS; do rm -rf "$INSTALL_DIR/$d"; { [ "$d" = systemd ] && [ ! -d "$SRC/$d" ]; } || cp -R "$SRC/$d" "$INSTALL_DIR/$d"; done   # systemd/ is no longer shipped: it is not copied, and one an older copy has is cleared
  find "$INSTALL_DIR" -name __pycache__ -prune -exec rm -rf {} + 2>/dev/null || true
  say "re-run ./install.sh after you pull updates to refresh the copy."
fi

CONFIG="${CHRONOS_CONFIG:-$HOME/.config/chronos/config.json}"
CONFIG_DIR="$(dirname "$CONFIG")"
HOME_DIR="$HOME/.chronos"
AGENTS="${CHRONOS_LAUNCHAGENTS_DIR:-$HOME/Library/LaunchAgents}"
umask 077
# macOS: a failing step ends with a code that names it (11 config, 12 plist, 14 launchctl, 15 loaded but not running), and a failed
# load leaves nothing loaded and nothing launchd would load at the next login (the EXIT trap puts the plists back as they were).
STAGE=""; BK=""; HAD=""; TOUCHED=""; LABELS=""
STAGE=config
# launchd may still be letting go of an entry it was just told to drop: the load is tried again for a few seconds, and only the last try's
# error is shown (CHRONOS_PRINT_TRIES, with CHRONOS_TEST_MODE=1 only, is the number of tries for a test)
load_entry() { # label
  local n=1 tries=5
  [ "${CHRONOS_TEST_MODE:-}" != 1 ] || tries="${CHRONOS_PRINT_TRIES:-5}"
  while [ "$n" -lt "$tries" ]; do
    if launchctl bootstrap "gui/$(id -u)" "$AGENTS/$1.plist" 2>/dev/null; then return 0; fi
    n=$((n + 1)); sleep 1
  done
  launchctl bootstrap "gui/$(id -u)" "$AGENTS/$1.plist"
}
rollback() {   # best effort, never fails: nothing this run loaded stays loaded; a plist it made goes, one that was there comes back
  local l
  for l in $LABELS; do
    rm -f "$AGENTS/$l.plist.new"
    case " $TOUCHED " in *" $l "*) launchctl bootout "gui/$(id -u)/$l" >/dev/null 2>&1 || true ;; esac
    if [ -n "$BK" ] && [ -f "$BK/$l.plist" ]; then
      cp -p "$BK/$l.plist" "$AGENTS/$l.plist" 2>/dev/null || true
      case " $TOUCHED " in *" $l "*) load_entry "$l" >/dev/null || echo "the earlier $l could not be loaded again" >&2 ;; esac
    else
      # no backup: it was not there before this run (only then is it ours to remove)
      case " $HAD " in *" $l "*) ;; *) rm -f "$AGENTS/$l.plist" ;; esac
    fi
  done
  [ -z "$BK" ] || rm -rf "$BK"; BK=""
}
on_exit() {
  local rc=$?
  local code=$rc
  trap - EXIT
  if [ "$rc" != 0 ] && [ -n "$STAGE" ]; then
    case "$STAGE" in plist|launchctl|notloaded) rollback ;; esac
    if [ "$rc" -lt 128 ]; then
      case "$STAGE" in config) code=11 ;; plist) code=12 ;; launchctl) code=14 ;; *) code=$rc ;; esac
      [ "$STAGE" = notloaded ] || echo "Chronos's installer failed at the $STAGE step (exit $code)." >&2
    fi
  fi
  exit "$code"
}
trap on_exit EXIT
# a signal ends the installer through the EXIT trap too (a plain TERM would skip it and leave a half-written plist)
trap 'exit 143' TERM; trap 'exit 130' INT; trap 'exit 129' HUP
mkdir -p "$CONFIG_DIR" "$HOME_DIR/state" "$HOME_DIR/logs" "$WORKSPACE"
mkdir -p "$AGENTS"
chmod 700 "$HOME_DIR" "$HOME_DIR/state" "$HOME_DIR/logs"

# ---- config
if [ ! -f "$CONFIG" ] || [ "$FORCE" = 1 ]; then
  CFG_SRC="$INSTALL_DIR/examples/config.json" WS="$WORKSPACE" PT="$PORT" OUT="$CONFIG" "$PY" - <<'PYEOF'
import json, os
c = json.load(open(os.environ["CFG_SRC"]))
c["workspace"] = os.environ["WS"]
c["ui_port"] = int(os.environ["PT"])
json.dump(c, open(os.environ["OUT"], "w"), indent=2); open(os.environ["OUT"], "a").write("\n")
PYEOF
  chmod 600 "$CONFIG"
  say "wrote $CONFIG"
else
  say "kept existing $CONFIG"
fi

# ---- jobs
JOBS_FILE="$CONFIG_DIR/jobs.json"; JOBS_DIR="$CONFIG_DIR/jobs"
mkdir -p "$JOBS_DIR"
if [ ! -f "$JOBS_FILE" ]; then
  if [ "$EXAMPLES" = 1 ]; then
    cp "$INSTALL_DIR/examples/jobs.json" "$JOBS_FILE"
    for j in "$INSTALL_DIR"/examples/jobs/*/; do [ -d "$JOBS_DIR/$(basename "$j")" ] || cp -R "${j%/}" "$JOBS_DIR/"; done
    say "installed the example jobs (all disabled; enable one in the UI after reading its prompt)"
  else
    echo "[]" > "$JOBS_FILE"
    say "no jobs yet: created an empty jobs.json. Add one in the web UI, or re-run with --with-examples for a few disabled samples."
  fi
fi

# ---- UI token (0600)
TOKEN_FILE="$HOME_DIR/ui-token"
if [ ! -s "$TOKEN_FILE" ]; then
  "$PY" -c 'import secrets; print(secrets.token_urlsafe(32))' > "$TOKEN_FILE"
  chmod 600 "$TOKEN_FILE"
  say "generated $TOKEN_FILE"
fi

# ---- plists
TALOS_PY_ENV=""; [ "$PY" != "${TALOS_PYTHON:-}" ] || TALOS_PY_ENV="$PY"   # the tick finds the app's python through its own environment
# both start through a small file named "Talos", so that macOS shows that name and not "bash" (named-launcher.sh); where it can't be made or run, through bash
RUN_AS=/bin/bash
if [ -f "$SRC/named-launcher.sh" ] && . "$SRC/named-launcher.sh"; then
  if WHY="$(chronos_named_launcher 2>&1)"; then RUN_AS="$CHRONOS_NAMED"; else echo "starts through bash: ${WHY##*$'\n'}" >&2; fi
fi
render() { # template -> destination, what it starts with. Written beside it, checked, then moved into place: the entry launchd reads at login is never half written
  rm -f "$2.new"
  sed -e "s|<string>/bin/bash</string>|<string>$3</string>|" -e "s|__INSTALL_DIR__|$INSTALL_DIR|g" -e "s|__HOME_DIR__|$HOME_DIR|g" -e "s|__CONFIG__|$CONFIG|g" -e "s|__PYTHON__|$PY|g" -e "s|__TALOS_PYTHON__|$TALOS_PY_ENV|g" "$1" > "$2.new"
  plutil -lint "$2.new" >/dev/null
  chmod 644 "$2.new"
  mv -f "$2.new" "$2"
}
LABELS="io.github.chronos.tick"; [ "$UI" = 1 ] && LABELS="$LABELS io.github.chronos.ui"
if [ "${CHRONOS_KEEP_CHANGED:-}" = 1 ]; then
  DIRS=("$SRC" "$INSTALL_DIR" "$HOME/.local/share/chronos")
  while IFS= read -r d; do [ -z "$d" ] || DIRS+=("$d"); done <<<"${CHRONOS_ENTRY_DIRS:-}"
  MINE=""
  for label in $LABELS; do
    if { [ ! -e "$AGENTS/$label.plist" ] && [ ! -L "$AGENTS/$label.plist" ]; } || chronos_entry_ours "$AGENTS/$label.plist" "$label" "$PY" "${DIRS[@]}"; then
      MINE="$MINE $label"
    else
      echo "left the launchd entry $label as it is (changed by hand, or not readable)"
    fi
  done
  LABELS="$MINE"
fi
# the plists that are here now, so a failure puts them back. A rollback exists only once this backup is complete (STAGE is still config
# until then): a failed mktemp or copy must never delete or truncate a working plist.
BK="$(mktemp -d)"; HAD=""
for label in $LABELS; do
  if [ -f "$AGENTS/$label.plist" ]; then cp -p "$AGENTS/$label.plist" "$BK/$label.plist"; HAD="$HAD $label"; fi
done
STAGE=plist
for label in $LABELS; do
  render "$SRC/launchd/$label.plist.tmpl" "$AGENTS/$label.plist" "$RUN_AS"
done
say "wrote plists in $AGENTS"

# ---- load
if [ "$LOAD" = 1 ]; then
  UIDN="$(id -u)"
  STAGE=launchctl
  for label in $LABELS; do
    TOUCHED="$TOUCHED $label"
    launchctl bootout "gui/$UIDN/$label" 2>/dev/null || true
    load_entry "$label"
    say "loaded $label"
  done
  # launchd can lag behind bootstrap: ask for the tick for a few seconds before saying it is not there
  # (CHRONOS_PRINT_TRIES, with CHRONOS_TEST_MODE=1 only, shortens the wait for a test)
  TRIES=10; [ "${CHRONOS_TEST_MODE:-}" = 1 ] && TRIES="${CHRONOS_PRINT_TRIES:-10}"
  n=0; RUNNING=0
  case " $LABELS " in *" io.github.chronos.tick "*) ;; *) TRIES=0; RUNNING=1 ;; esac   # a tick left as it is is not ours to judge
  while [ "$n" -lt "$TRIES" ]; do
    if launchctl print "gui/$UIDN/io.github.chronos.tick" >/dev/null 2>&1; then RUNNING=1; break; fi
    n=$((n + 1)); sleep 1
  done
  if [ "$RUNNING" != 1 ]; then
    echo "launchctl accepted the Chronos tick but does not list it as loaded (launchctl print gui/$UIDN/io.github.chronos.tick); it was unloaded again." >&2
    STAGE=notloaded; exit 15
  fi
else
  say "--no-load: nothing loaded."
fi
STAGE=""; rm -rf "$BK"; BK=""
rm -f "$HOME_DIR/timer-removed"   # uninstall.sh's note that the owner took the timer out: it is in again

CHVER="$("$PY" "$SRC/bin/chronos" --version 2>/dev/null || echo chronos)"
OPEN_PAGE="$(printf 'CHRONOS_CONFIG=%q %q %q open' "$CONFIG" "$PY" "$INSTALL_DIR/bin/chronos")"
if [ "$LOAD" = 1 ]; then SCHED_NOTE="scheduler loaded"; UI_NOTE="UI $OPEN_PAGE"
else SCHED_NOTE="scheduler NOT loaded (--no-load)"; UI_NOTE="UI NOT running (--no-load)"; fi
[ "$UI" = 1 ] || UI_NOTE="no UI (--no-ui)"
if [ "$QUIET" = 1 ]; then
  echo "$CHVER installed: $SCHED_NOTE; $UI_NOTE; config $CONFIG"
  exit 0
fi
echo
echo "Chronos is installed."
if [ "$LOAD" = 1 ]; then
  [ "$UI" = 1 ] && echo "  UI:         $OPEN_PAGE"
else
  echo "  Nothing is running yet (--no-load). Start it by hand:"
  echo "    Scheduler (every 5 minutes, what launchd does):  launchctl bootstrap gui/\$(id -u) $AGENTS/io.github.chronos.tick.plist"
  echo "                              or one tick right now:  CHRONOS_CONFIG=$CONFIG bash $INSTALL_DIR/bin/chronos-tick.sh"
  [ "$UI" = 1 ] && echo "    UI:  launchctl bootstrap gui/\$(id -u) $AGENTS/io.github.chronos.ui.plist"
  [ "$UI" = 1 ] && echo "         or in a terminal:  CHRONOS_CONFIG=$CONFIG python3 $INSTALL_DIR/ui/server.py"
  [ "$UI" = 1 ] && echo "         $OPEN_PAGE"
fi
echo "  Config:     $CONFIG"
echo "  Jobs:       $JOBS_FILE  (prompts in $JOBS_DIR/<id>/prompt.md)"
echo "  Workspace:  $WORKSPACE   (jobs run here; change it in the config)"
echo "  Next: set \"notify\" in the config if you want messages (see examples/notify/), then try:"
echo "        $INSTALL_DIR/bin/chronos list"
