#!/bin/bash
# Talos installer (macOS and Linux, Claude Code CLI).
#
#   ./install.sh [--agent-dir DIR] [--chronos-path DIR | --no-chronos] [options]
#
# What it does, in order. Every step is skipped cleanly if it has already happened:
#   1. checks python3, git and the claude CLI
#   2. copies this kit into your agent folder (default ~/talos-agent): a COPY, never the clone itself, so
#      your memory and wiki never sit inside a git checkout that has a remote
#   3. builds the Talos plugin release (hooks, skills, agents, scripts) under ~/.local/share/talos/kit, links hooks/ and scripts/ to it,
#      writes .claude/settings.json (the local marketplace and enabledPlugins) and stamps .talos-version
#   4. Chronos, the scheduler: the copy in this repository (apps/chronos; or --chronos-path), whose own installer runs with
#      the agent folder as its workspace. Nothing is cloned or fetched.
#   5. registers the Talos jobs in Chronos, all DISABLED until your agent has finished setup
#   6. optionally wires a delivery command (--notify macos | talos)
#
# Chronos comes with every install. --no-chronos (for the tests) leaves it out: you lose scheduled jobs and nothing else.
#
# A scheduler that cannot be set up never fails a NEW install (no --add-to-existing, --reinstall-chronos, --chronos-path or
# --set-chronos-workspace): the agent is finished (copy, git, checks, memory search), one plain line says the scheduler was not added
# and how to add it, the failing step's whole output goes to ~/.config/talos/chronos-not-added.log (mode 600), a marker
# ~/.config/talos/chronos-not-added.json says why ({"v":1,"reason":...,"at":...}; scripts/install-chronos-marker.sh has the codes),
# and the exit code is 0. Running ./install.sh again finishes the scheduler. Those explicit asks, and any --add-to-existing run, stay
# loud: they exit with Chronos's own exit code (apps/chronos/install.sh lists them) or 1 for the jobs, hook and delivery steps.
#
#   --agent-dir DIR       where the agent will live (default ~/talos-agent). A fresh install needs an empty folder by default.
#   --move-existing-aside  save an earlier folder next to the new one before installing.
#   --chronos-path DIR    use this Chronos instead of the repository's apps/chronos (for development)
#   --no-chronos          for the tests only: do not install Chronos and do not register jobs
#   --no-jobs             install Chronos but do not register the Talos jobs
#   --full-access-jobs    register the Claude jobs WITHOUT the tool restriction: their scheduled runs then skip
#                         permission prompts and can do anything your account can. Off by default; the shipped jobs
#                         are restricted to a short tool list (README, "Scheduled jobs are restricted by default").
#                         You can also switch one job later: scripts/talos-jobs.py access <job> --full ...
#   --reinstall-chronos   run Chronos's installer even if a Chronos config already exists
#   --set-chronos-workspace  when Chronos is already configured with a different workspace, point it at this
#                         agent folder (atomic edit, file mode kept). Without it the installer only warns.
#   --notify KIND         macos | talos | none (default none). Only sets Chronos's `notify` if it is empty.
#   --no-load             tell Chronos not to start its scheduler (a Mac: write the launchd plists and load nothing; Linux: write the timer and start nothing)
#   --no-session-hook     do not register the Chronos SessionStart hook in the agent's settings
#   --allow-protected-folder   allow an agent folder under ~/Desktop, ~/Documents or ~/Downloads. The install then
#                         WARNS: every Claude Code auto-update triggers a macOS "would like to access files in your
#                         Desktop folder" prompt that silently blocks background runs until you click Allow.
#                         Prefer a folder outside them, for example ~/agent.
#   --allow-synced-folder      allow an agent folder inside Google Drive, OneDrive, Dropbox or iCloud
#   --with-memory-search  also enable semantic memory search: runs scripts/memory/setup.sh after the install (a shared
#                         Python 3.10+ venv of about 160 MB, an embedding model of about 210 MB, and an index of
#                         the agent's notes). Opt-in: without it, search is grep and the link graph. A stock Mac
#                         has only Python 3.9: if no 3.10+ is found the install still succeeds and prints the one
#                         command that fixes it (brew install uv) and how to add search afterwards.
#   --memory-search-later the root installer's default, with --with-memory-search: nobody waits for those downloads. Talos sets the
#                         search up by itself after the agent's first answer (or the daily index job does), not on battery.
#                         At once, as without it, when there are no jobs or the search is on this computer already
#   --embed-model M       auto (default: small under 15 GiB of memory, base otherwise) | base (about 210 MB) |
#                         small (about 67 MB); only with --with-memory-search
#   --global-pointer      also add a small marked block to your GLOBAL ~/.claude/CLAUDE.md telling every Claude Code
#                         session on this Mac where this agent's memory lives and how to search it. It edits a file
#                         that applies to ALL your projects, so it is opt-in; ./uninstall.sh removes exactly that block.
#   --with-voice          also install the Kokoro neural voice for scripts/tts.sh (about 350 MB; needs Python 3.10+).
#                         Without it, tts.sh uses macOS `say` and needs nothing. Speech-to-text is separate:
#                         bash scripts/voice/setup.sh --stt
#   --with-qwen-voice     also set up the Qwen3-TTS voice-cloning backend for scripts/tts.sh (Apple Silicon; a separate venv; you must
#                         supply your OWN reference clip afterwards and check the model licence). Delegates to
#                         bash scripts/voice/setup.sh --qwen. Needs Python 3.10+. Suggested, never required.
#   --with-parakeet       also set up Parakeet TDT speech-to-text for scripts/stt.sh (Apple Silicon): bash scripts/voice/setup.sh --parakeet
#   --with-diarize        also set up speaker-labelled transcription (scripts/stt-diarize/): bash scripts/voice/setup.sh --diarize
#   --reranker-auto       the root installer's default: like --with-reranker, but skipped (one line) on a computer with
#                         under 3 GiB of memory, and downloaded later by the daily index job, once the agent has 50 notes
#   --with-reranker       also download the opt-in reranker model for `recall.py --rerank` (about 571 MB; implies
#                         --with-memory-search's stack: run that first or together)
#   --with-vault DIR      also create a private personal vault at DIR from optional/personal/: a second folder for
#                         your personal life that the agent may read but must never copy into work notes. DIR must
#                         be new or empty, outside this agent folder and outside any synced or work storage. The
#                         installer records it for hooks/check-vault.py and prints the block to add to CLAUDE.md.
#   --add-to-existing     the agent folder is ALREADY a Talos agent (it has .talos-version): skip the copy and add only what
#                         the other flags ask for (Chronos and its jobs, --notify, --with-vault, the opt-in extras). Refuses a
#                         folder that is not a Talos agent. This is how to add Chronos after the first install.
#   --parent-will-exist   only with --dry-run: accept an agent folder whose parent folder does not exist yet (a real install
#                         still refuses it; this is for a plan of an install that would create the parent first)
#   --dry-run             print the plan and change nothing
#   -h, --help            this text
#
# Environment (for tests): TALOS_VENDOR_DIR overrides where Chronos is cloned
# (default ~/.local/share/talos/chronos); XDG_CONFIG_HOME moves ~/.config; CHRONOS_CONFIG and
# CHRONOS_LAUNCHAGENTS_DIR are honoured by Chronos itself.
set -eu

KIT="$(cd "$(dirname "$0")" && pwd)"
# python3 and git by path, never Apple's stubs (no command line tools): the Talos app sets TALOS_PYTHON (scripts/_talos_py.sh)
. "$KIT/scripts/_talos_py.sh"; talos_use_git
# Chronos lives in this repository (apps/chronos, beside kit/): the standalone chronos repository is frozen at 48846b3 and no longer
# maintained (the owner, 2026-11-19; apps/chronos/PROVENANCE.md). Nothing here clones or fetches it.
CHRONOS_BUNDLED="$(cd "$KIT/.." 2>/dev/null && pwd)/apps/chronos"
# test seam, only with CHRONOS_TEST_MODE=1: another place for the bundled Chronos (a clone without it), so a test edits no checkout
if [ "${CHRONOS_TEST_MODE:-}" = 1 ] && [ -n "${TALOS_CHRONOS_BUNDLED:-}" ]; then CHRONOS_BUNDLED="$TALOS_CHRONOS_BUNDLED"; fi

AGENT_DIR="$HOME/talos-agent"; CHRONOS_PATH=""
DO_CHRONOS=1; DO_JOBS=1; FULL_JOBS=0; REINSTALL=0; SET_WS=0; MEMSEARCH=0; SEARCH_LATER=0; EMBED=auto; VAULT=""; VAULT_EXISTS=0; VOICE=0; GPOINTER=0; QWEN=0; PARAKEET=0; DIARIZE=0; RERANKER=0; NOTIFY=none; NOLOAD=0; SESSION_HOOK=1; PROTECTED_OK=0; SYNCED_OK=0; DRY=0; ADD_ONLY=0; MOVE_ASIDE=0; PARENT_OK=0

usage() { awk 'NR>1 { if ($0 ~ /^#/) print; else exit }' "$0" | sed 's/^# \{0,1\}//'; }
# A flag's value is never the next flag: `--with-vault --dry-run` must not make "--dry-run" a folder name.
val() { case "${2-}" in ""|--*) echo "$1 needs a value (got '${2-}')" >&2; exit 2 ;; esac; }
AGENT_DIR_GIVEN=0
while [ $# -gt 0 ]; do
  case "$1" in
    --agent-dir) val "$@"; AGENT_DIR="$2"; AGENT_DIR_GIVEN=1; shift 2 ;;
    --chronos-path) val "$@"; CHRONOS_PATH="$2"; shift 2 ;;
    --no-chronos) DO_CHRONOS=0; shift ;;
    --no-jobs) DO_JOBS=0; shift ;;
    --full-access-jobs) FULL_JOBS=1; shift ;;
    --reinstall-chronos) REINSTALL=1; shift ;;
    --set-chronos-workspace) SET_WS=1; shift ;;
    --with-memory-search) MEMSEARCH=1; shift ;;
    --memory-search-later) SEARCH_LATER=1; shift ;;
    --with-voice) VOICE=1; shift ;;
    --global-pointer) GPOINTER=1; shift ;;
    --with-qwen-voice) QWEN=1; shift ;;
    --with-parakeet) PARAKEET=1; shift ;;
    --with-diarize) DIARIZE=1; shift ;;
    --with-reranker) RERANKER=1; shift ;;
    --reranker-auto) [ "$RERANKER" = 1 ] || RERANKER=auto; shift ;;
    --with-vault) val "$@"; VAULT="$2"; shift 2 ;;
    --embed-model) val "$@"; EMBED="$2"; shift 2 ;;
    --notify) val "$@"; NOTIFY="$2"; shift 2 ;;
    --no-load) NOLOAD=1; shift ;;
    --no-session-hook) SESSION_HOOK=0; shift ;;
    --allow-protected-folder) PROTECTED_OK=1; shift ;;
    --allow-synced-folder) SYNCED_OK=1; shift ;;
    --move-existing-aside) MOVE_ASIDE=1; shift ;;
    --add-to-existing) ADD_ONLY=1; shift ;;
    --parent-will-exist) PARENT_OK=1; shift ;;
    --dry-run) DRY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown option: $1 (try --help)" >&2; exit 2 ;;
  esac
done
# Version 1.x installed into ~/my-agent by default. With no --agent-dir, do not quietly start a second agent next to it.
if [ "$AGENT_DIR_GIVEN" = 0 ] && [ -e "$HOME/my-agent" ] && [ ! -e "$HOME/talos-agent" ]; then
  echo "found an agent at ~/my-agent (the old default folder) and none at ~/talos-agent (the new default)." >&2
  echo "Nothing was changed. Say which you mean:" >&2
  echo "  keep using the old one:   $0 --agent-dir ~/my-agent ...   (an upgrade: bash $KIT/scripts/upgrade.sh --into ~/my-agent --dry-run)" >&2
  echo "  move it to the new name:  mv ~/my-agent ~/talos-agent   (then re-run; run talos-app install-mcp --agent-dir ~/talos-agent --repoint if the bridge was set up)" >&2
  echo "  start a second, new one:  $0 --agent-dir ~/talos-agent ..." >&2
  exit 1
fi
case "$NOTIFY" in none|macos|talos) ;; *) echo "--notify must be macos, talos or none" >&2; exit 2 ;; esac
case "$EMBED" in auto|base|small) ;; *) echo "--embed-model must be auto, base or small" >&2; exit 2 ;; esac
[ "$DO_CHRONOS" = 1 ] || DO_JOBS=0

say()  { printf '%s\n' "$*"; }
step() { printf '\n== %s\n' "$*"; }
plan() { printf '   would: %s\n' "$*"; }
run()  { if [ "$DRY" = 1 ]; then plan "$*"; else "$@"; fi; }

# ---------------------------------------------------------------- 1. preflight
step "Checking this computer"
# TALOS_INSTALL_OS (tests only, as in the root install.sh) stands in for `uname -s`; the kit tests fake launchctl, so they run anywhere.
# Chronos runs on macOS (launchd) and on Linux (a systemd user timer; with no user systemd it still installs, and says what it needs).
case "${TALOS_INSTALL_OS:-$(uname -s)}" in Darwin|Linux) ;; *) echo "Talos's scheduler (Chronos) runs on macOS and Linux, and this computer is neither." >&2; [ "$DO_CHRONOS" = 0 ] || exit 1 ;; esac
PY="$(talos_py || true)"
[ -n "$PY" ] || { echo "python3 not found. Open the Talos app to finish setup (it brings its own). Without the app, run: xcode-select --install  (accept the dialog; it can take 15-40 minutes and looks frozen), then re-run this." >&2; exit 1; }
"$PY" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)' || { echo "Python 3.9 or newer is required." >&2; exit 1; }
# git is optional: only the day-zero commit and the weekly snapshot use it, and both are skipped with a note when there is none
HAVE_GIT=0; git --version >/dev/null 2>&1 && HAVE_GIT=1
if command -v claude >/dev/null 2>&1; then say "   claude CLI: $(command -v claude)"
else say "   warning: the 'claude' CLI is not on PATH. Install Claude Code (https://claude.com/claude-code) and run 'claude' once to log in before you start the agent or any scheduled job."; fi
say "   python3: $PY ($("$PY" -c 'import sys; print("%d.%d" % sys.version_info[:2])'))"

# ---------------------------------------------------------------- 2. the agent folder
step "Agent folder"
case "$AGENT_DIR" in "~"|"~/"*) AGENT_DIR="$HOME${AGENT_DIR#\~}" ;; esac
case "$AGENT_DIR" in /*) ;; *) AGENT_DIR="$PWD/$AGENT_DIR" ;; esac
# The parent is resolved on its own line: `A="$(cd ... && pwd)/$(basename ...)" || die` never fires, because the
# exit status of an assignment comes from the LAST command substitution (basename), so a missing parent used to
# silently turn into the filesystem root.
if [ "$PARENT_OK" = 1 ] && [ "$DRY" = 1 ] && [ ! -d "$(dirname "$AGENT_DIR")" ]; then
  PARENT="$(dirname "$AGENT_DIR")"; say "   (dry run) the parent folder $PARENT does not exist yet and would be created first"
else
PARENT="$(cd "$(dirname "$AGENT_DIR")" 2>/dev/null && pwd)" || { echo "the parent folder of $AGENT_DIR does not exist. Create it first, or pick another --agent-dir." >&2; exit 1; }
fi
AGENT_DIR="$PARENT/$(basename "$AGENT_DIR")"
say "   $AGENT_DIR"
# as given and as the disk has it (links resolved): a path that reaches the kit through a link is refused too
_phys() { local p="$1" rest="" base
  while [ ! -d "$p" ]; do rest="/$(basename "$p")$rest"; p="$(dirname "$p")"; done
  base="$(cd "$p" && pwd -P)" || base="$p"; [ "$base" = / ] && base=""; printf '%s%s' "$base" "$rest"; }
for _k in "$KIT" "$(cd "$KIT" && pwd -P)"; do for _a in "$AGENT_DIR" "$(_phys "$AGENT_DIR")"; do
  case "$_a/" in "$_k"/*) echo "refusing: the agent folder cannot be this kit's own folder or inside it." >&2; exit 1 ;; esac
  case "$_k/" in "$_a"/*) echo "refusing: the agent folder cannot contain this kit." >&2; exit 1 ;; esac
done; done
case "$AGENT_DIR" in
  *CloudStorage*|*"Google Drive"*|*OneDrive*|*Dropbox*|*"Mobile Documents"*)
    if [ "$SYNCED_OK" != 1 ]; then
      echo "refusing: $AGENT_DIR looks like cloud-synced storage. Two processes editing memory/ mid-sync corrupts it." >&2
      echo "Pick a plain folder in your home directory (the default ~/talos-agent), or pass --allow-synced-folder if you know why." >&2
      exit 1
    fi ;;
esac
case "$AGENT_DIR" in "$HOME/Desktop"/*|"$HOME/Documents"/*|"$HOME/Downloads"/*)
  if [ "$DO_CHRONOS" = 1 ] && [ "$PROTECTED_OK" != 1 ]; then
    echo "refusing: macOS privacy (TCC) can stop launchd jobs from reading files under Desktop, Documents and Downloads," >&2
    echo "so scheduled jobs would fail silently. Use ~/talos-agent or ~/agent, or pass --allow-protected-folder." >&2
    exit 1
  fi
  say "   WARNING: this folder is inside a macOS-protected folder (Desktop, Documents or Downloads)."
  say "   Every Claude Code auto-update will make macOS ask \"would like to access files in your Desktop folder\","
  say "   and until you click Allow, background runs (scheduled jobs) are silently blocked."
  say "   Put the agent outside those folders to avoid it, for example ~/agent (re-run with --agent-dir ~/agent). Continuing anyway." ;;
esac
saved_folder=""
if [ "$ADD_ONLY" = 1 ]; then
  [ -f "$AGENT_DIR/.talos-version" ] || { echo "refusing: --add-to-existing needs an agent folder that already has a Talos install, and $AGENT_DIR has no .talos-version. Run the installer without --add-to-existing to create it." >&2; exit 1; }
  say "   adding to the existing Talos install (no copy)"
elif [ "$MOVE_ASIDE" = 1 ] && [ -d "$AGENT_DIR" ]; then
  nonempty="$("$PY" -c 'import os, sys; print(int(next(os.scandir(sys.argv[1]), None) is not None))' "$AGENT_DIR")"
  if [ "$nonempty" = 1 ]; then
    base="$AGENT_DIR-old-$(date +%Y%m%d-%H%M%S)"
    # The folder is renamed, not copied: a running app or agent session would keep writing into the renamed folder.
    say "   Quit the Talos app and stop any agent sessions that use $AGENT_DIR before this goes on: the folder is about to be renamed."
    saved_folder="$base"; counter=0
    while [ -e "$saved_folder" ] || [ -L "$saved_folder" ]; do
      counter=$((counter + 1)); saved_folder="$base-$counter"
    done
  fi
elif [ -e "$AGENT_DIR" ]; then
  if [ -f "$AGENT_DIR/.talos-version" ]; then
    echo "$AGENT_DIR already has a Talos install (see .talos-version). To take a newer kit version, run in Terminal:" >&2
    if [ -L "$AGENT_DIR/hooks" ] || [ -L "$AGENT_DIR/scripts" ]; then
      # the plugin layout (every install this script makes): upgrade.sh refuses it, the release updater is the way. Named by
      # its path: no installer puts a `talos` command on PATH.
      _kh="$("$PY" "$KIT/scripts/plugin-release.py" paths 2>/dev/null | sed -n 's/^vendor=//p')"
      echo "    \"${_kh:-$HOME/.local/share/talos/kit}/current/talos-kit/bin/talos-update\" update --agent \"$AGENT_DIR\" --dry-run" >&2
      echo "    (then the same without --dry-run)" >&2
    else
      echo "    bash \"$KIT/scripts/upgrade.sh\" --into \"$AGENT_DIR\" --dry-run" >&2
    fi
    echo "Choose a new folder, or let Talos set this one aside: re-run this command with --move-existing-aside." >&2
    echo "To add Chronos or an opt-in extra to this agent instead, re-run with --add-to-existing." >&2
    exit 1
  fi
  if [ -n "$(ls -A "$AGENT_DIR" 2>/dev/null | grep -v '^\.DS_Store$' || true)" ]; then
    echo "$AGENT_DIR is not empty. Choose a new folder, or let Talos set this one aside." >&2
    echo "To set it aside, re-run this command with --move-existing-aside (for the root installer: ./install.sh --move-existing-aside)." >&2
    exit 1
  fi
fi

# the personal vault, validated BEFORE anything is written
if [ -n "$VAULT" ]; then
  case "$VAULT" in "~"|"~/"*) VAULT="$HOME${VAULT#\~}" ;; esac
  case "$VAULT" in /*) ;; *) VAULT="$PWD/$VAULT" ;; esac
  _vparent="$(cd "$(dirname "$VAULT")" 2>/dev/null && pwd)" || { echo "the parent folder of the vault $VAULT does not exist" >&2; exit 1; }
  VAULT="$_vparent/$(basename "$VAULT")"
  _vl="$(if [ "$(uname -s)" = Darwin ]; then printf '%s' "$VAULT/" | tr '[:upper:]' '[:lower:]'; else printf '%s' "$VAULT/"; fi)"
  _al="$(if [ "$(uname -s)" = Darwin ]; then printf '%s' "$AGENT_DIR/" | tr '[:upper:]' '[:lower:]'; else printf '%s' "$AGENT_DIR/"; fi)"
  _kl="$(if [ "$(uname -s)" = Darwin ]; then printf '%s' "$KIT/" | tr '[:upper:]' '[:lower:]'; else printf '%s' "$KIT/"; fi)"
  case "$_vl" in "$_al"*|"$_kl"*) echo "refusing: the vault cannot be inside the agent folder or the kit (it would travel with their git history)." >&2; exit 1 ;; esac
  case "$_al" in "$_vl"*) echo "refusing: the vault cannot contain the agent folder." >&2; exit 1 ;; esac
  case "$VAULT" in
    *CloudStorage*|*"Google Drive"*|*OneDrive*|*Dropbox*|*"Mobile Documents"*|*iCloud*)
      echo "refusing: $VAULT looks like synced or company storage. The whole point of the vault is that it is NOT there." >&2
      echo "Pick a plain folder in your home directory, for example ~/private-agent-vault." >&2; exit 1 ;;
  esac
  case "$VAULT" in "$HOME/Desktop"/*|"$HOME/Documents"/*)
    if [ "$SYNCED_OK" != 1 ]; then
      echo "refusing: $VAULT is under ~/Desktop or ~/Documents, which iCloud's 'Desktop & Documents' setting may sync to other devices" >&2
      echo "(and to your employer, if it manages this Mac). Pick a plain folder like ~/private-agent-vault, or pass --allow-synced-folder." >&2; exit 1
    fi ;;
  esac
  # Never inside a git work tree that can reach GitHub (one `git add -A && git push` from public), nor inside the clone this
  # kit came from. Walk up to the nearest folder that exists, then ask git about it.
  _anc="$VAULT"; while [ ! -d "$_anc" ] && [ "$_anc" != "/" ]; do _anc="$(dirname "$_anc")"; done
  _top="$(git -C "$_anc" rev-parse --show-toplevel 2>/dev/null || true)"
  if [ -z "$_top" ] && [ "$HAVE_GIT" = 0 ]; then   # no real git to ask: a .git above the vault is enough to refuse (it may have a remote)
    _w="$_anc"; while [ "$_w" != "/" ] && [ ! -e "$_w/.git" ]; do _w="$(dirname "$_w")"; done
    if [ -e "$_w/.git" ]; then echo "refusing: $VAULT is inside a git work tree ($_w), and this computer has no git to tell whether it has a remote. Pick a folder outside any repository, for example ~/private-agent-vault." >&2; exit 1; fi
  fi
  if [ -n "$_top" ]; then
    _kittop="$(git -C "$KIT" rev-parse --show-toplevel 2>/dev/null || true)"
    # macOS volumes ignore letter case, so compare lower-cased there
    _lc() { if [ "$(uname -s)" = Darwin ]; then printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; else printf '%s' "$1"; fi; }
    if [ -n "$_kittop" ] && [ "$(_lc "$(cd "$_top" && pwd -P)")" = "$(_lc "$(cd "$_kittop" && pwd -P)")" ]; then
      echo "refusing: $VAULT is inside the clone this kit came from ($_kittop). The vault is private and a clone can be pushed." >&2; exit 1
    fi
    if [ -n "$(git -C "$_top" config --get-regexp '^remote\..*\.url$' 2>/dev/null)" ]; then
      echo "refusing: $VAULT is inside a git work tree ($_top) that has a remote. The vault is private; one git add -A and git push would publish it. Pick a folder outside any repository with a remote, for example ~/private-agent-vault." >&2; exit 1
    fi
  fi
  # A vault this installer made earlier is recognised (its marker, or the vault-dir record) and left alone on a re-run;
  # any other non-empty folder is not ours and is refused.
  VAULT_EXISTS=0
  if [ -e "$VAULT" ] && [ -n "$(ls -A "$VAULT" 2>/dev/null | grep -v '^\.DS_Store$' || true)" ]; then
    _rec="$(cat "${XDG_CONFIG_HOME:-$HOME/.config}/talos/vault-dir" 2>/dev/null || true)"
    if [ -f "$VAULT/.talos-vault" ] || [ "$_rec" = "$VAULT" ]; then VAULT_EXISTS=1
    else echo "refusing: $VAULT exists, is not empty and was not made by this installer." >&2; exit 1; fi
  fi
fi

VERSION="$(tr -d ' \t\r\n' < "$KIT/VERSION" 2>/dev/null || echo unknown)"
COMMIT="$(talos_source_short "$KIT")"
say "   kit version $VERSION (commit $COMMIT)"

ROOT_INSTALL="$(cd "$KIT/.." 2>/dev/null && pwd)/install.sh"
# SOFT: a new install, where a scheduler that cannot be added is told in one line and never fails the install. An explicit ask is loud.
EXPLICIT=0; SOFT=0; FINISHING=0
if [ -n "$CHRONOS_PATH" ] || [ "$REINSTALL" = 1 ]; then EXPLICIT=1; fi
if [ "$ADD_ONLY" != 1 ] && [ "$EXPLICIT" != 1 ] && [ "$SET_WS" != 1 ] && [ "$DRY" != 1 ]; then SOFT=1; fi
if [ "$DO_CHRONOS" = 1 ]; then
  [ -f "$KIT/scripts/install-chronos-marker.sh" ] || { echo "this kit is incomplete: scripts/install-chronos-marker.sh is missing" >&2; exit 1; }
  . "$KIT/scripts/install-chronos-marker.sh"
  if chronos_marker_present; then FINISHING=1; fi
fi
# a scheduler step that failed after the agent was set up: a new install says so in one line and goes on, anything else exits RC
sched_fail() {   # CODE RC OUTPUT
  if [ "$SOFT" = 1 ]; then
    chronos_not_added "$1" "$3" "$AGENT_DIR" "$ROOT_INSTALL"
    # "not added" means nothing of it runs: what Chronos's installer loaded is unloaded again (its data stays; a rerun loads it)
    if [ "$CHRONOS_RAN" = 1 ] && [ "$TICK_BEFORE" != 1 ] && [ -x "$CHRONOS_DIR/uninstall.sh" ]; then "$CHRONOS_DIR/uninstall.sh" >/dev/null 2>&1 || true; rm -f "$HOME/.chronos/timer-removed"; fi   # (not the owner's doing: no note that they took it out)
    return 0
  fi
  chronos_marker_write "$1"
  echo "The scheduler step failed ($(chronos_reason_words "$1"); exit $2). Its output is above. Nothing else was changed in the agent folder." >&2
  exit "$2"
}
# A kit copy with no apps/chronos beside it (inside an agent folder, or a plugin release) decides its Chronos here, before anything is
# written or copied: whose it is first (a Chronos that is not Talos's is left alone by the section below), then the folder to use.
if [ "$DO_CHRONOS" = 1 ] && [ -z "$CHRONOS_PATH" ] && [ ! -d "$CHRONOS_BUNDLED" ]; then
  _sc=3; _scf="$KIT/scripts/install-chronos-scope.sh"
  # A NEW install started by the root ./install.sh (a clone: the root installer is beside this kit) never fails for a missing Chronos: it
  # goes on and says "not added" in the Chronos step. A kit called directly from inside an agent folder stays loud, before any copy.
  _softroot=0; _se=2   # (file descriptor 2, or 4 = /dev/null: never "/dev/stderr", which cannot be reopened when stderr is a socket)
  if [ "$SOFT" = 1 ] && [ -f "$ROOT_INSTALL" ] && grep -q 'kit/install.sh' "$ROOT_INSTALL" 2>/dev/null; then _softroot=1; _se=4; exec 4>/dev/null; fi
  if [ -f "$_scf" ]; then   # the rule missing fails closed: an existing Chronos counts as not Talos's
    . "$_scf"
    _sd="$(chronos_shipped_dir "$(cat "${XDG_CONFIG_HOME:-$HOME/.config}/talos/chronos-dir" 2>/dev/null || true)" "${TALOS_VENDOR_DIR:-$HOME/.local/share/talos}/chronos" "${CHRONOS_CONFIG:-$HOME/.config/chronos/config.json}" "$REINSTALL" 2>&"$_se")" && _sc=0 || _sc=$?
  elif [ ! -f "${CHRONOS_CONFIG:-$HOME/.config/chronos/config.json}" ]; then
    echo "this copy of the kit has no Chronos beside it: run ./install.sh in an up-to-date Talos clone, or add --chronos-path DIR (a Chronos of your own). Nothing was changed." >&2; _sc=1
  fi
  if [ "$_sc" = 1 ] && [ "$_softroot" != 1 ]; then exit 1; fi
  [ "$_sc" != 0 ] || CHRONOS_BUNDLED="$_sd"
fi

if [ -n "$saved_folder" ]; then
  if [ "$DRY" = 1 ]; then
    plan "set the earlier folder aside as $saved_folder"
  else
    # rename(2) cannot fall back to copying and deleting across volumes.
    "$PY" -c 'import os, sys; os.rename(sys.argv[1], sys.argv[2])' "$AGENT_DIR" "$saved_folder"
    if [ -f "$saved_folder/.talos-version" ]; then
      say "Talos found your earlier agent. It was saved as ${saved_folder##*/}."
    else
      say "Talos set your earlier folder aside as ${saved_folder##*/}. Nothing was deleted."
    fi
    say "AGENT_DIR_MOVED_ASIDE=$saved_folder"
  fi
fi
[ "$ADD_ONLY" = 1 ] || run mkdir -p "$AGENT_DIR"
if [ "$ADD_ONLY" = 1 ]; then
  say "   the kit is already installed here; nothing is copied"
elif [ "$DRY" = 1 ]; then
  plan "copy the kit's data and docs into $AGENT_DIR (excluding .git and caches), build the Talos plugin release under $("$PY" "$KIT/scripts/plugin-release.py" paths | sed -n 's/^vendor=//p'), link hooks/ and scripts/ to it, write .claude/settings.json (marketplace + enabledPlugins), then render the default CLAUDE.md with scripts/render-default.py"
else
  # The release is built first: a kit that cannot be built (changed without a VERSION bump) is found out before anything is
  # copied, so the agent folder is left as it was and a re-run does not loop on a partial copy.
  "$PY" "$KIT/scripts/plugin-release.py" build --source "$KIT" || { echo "could not build the Talos plugin release; nothing was copied into $AGENT_DIR. If it says the release already exists with different content, the kit changed without a new VERSION: raise kit/VERSION, or build from the commit that release came from." >&2; exit 1; }
  # tar pipe: portable, preserves dotfiles and modes, and lets us exclude without rsync
  # The agent folder gets what cannot move: CLAUDE.md, the floor rules, memory/, wiki/, .learnings/, the templates and docs.
  # The Talos zone (hooks, scripts, skills, agents, bin, migrations) is NOT copied: it lives in a read-only release outside
  # the folder, which Claude Code loads as a plugin, and hooks/ and scripts/ in the folder are links into it.
  ( cd "$KIT" && tar --exclude='./.git' --exclude='.DS_Store' --exclude='__pycache__' --exclude='*.pyc' \
        --exclude='./scripts' --exclude='./hooks' --exclude='./bin' --exclude='./migrations' \
        --exclude='./.claude/skills' --exclude='./.claude/agents' \
        --exclude='./docs' --exclude='./.releaseignore' -cf - . ) \
    | ( cd "$AGENT_DIR" && tar -xf - )
  chmod +x "$AGENT_DIR"/install.sh "$AGENT_DIR"/uninstall.sh "$AGENT_DIR"/notify/*.sh 2>/dev/null || true
  mkdir -p "$AGENT_DIR/.claude" "$AGENT_DIR/memory" "$AGENT_DIR/memory/briefs"
  KIT_HOME="$("$PY" "$KIT/scripts/plugin-release.py" paths | sed -n 's/^vendor=//p')"
  # `current` is shared: every agent linked to it follows it. A fresh install only activates it when there is none yet; it never
  # moves one that other agents use (that is an upgrade, done on purpose: plugin-release.py activate --version V).
  # A `current` whose release folder is gone counts as absent (a fresh install repairs it).
  # When another release stays active, THIS agent runs that release: its settings.json template and its version, so the agent
  # works against the code it will actually load (never the new kit's template with the old release's scripts).
  _cur="$(readlink "$KIT_HOME/current" 2>/dev/null || true)"
  TPL="$KIT/templates/dot-claude/settings.json"; REL_KIT="$KIT"; STAMP="$VERSION"
  if [ ! -e "$KIT_HOME/current/talos-kit" ]; then
    "$PY" "$KIT/scripts/plugin-release.py" activate --version "$VERSION" || exit 1
  elif [ "$_cur" != "releases/$VERSION" ]; then
    REL_KIT="$KIT_HOME/current/talos-kit"; STAMP="$(tr -d ' \t\r\n' < "$REL_KIT/VERSION" 2>/dev/null || true)"; STAMP="${STAMP:-${_cur#releases/}}"
    TPL="$REL_KIT/templates/dot-claude/settings.json"
    [ -f "$TPL" ] || { echo "the active release $STAMP has no settings template; nothing else was changed in $AGENT_DIR except the copied files" >&2; exit 1; }
    say "   note: another agent on this Mac uses release $STAMP, so this agent uses release $STAMP too (current was NOT moved to $VERSION)."
    say "         To move every agent together to $VERSION: $PY $KIT/scripts/plugin-release.py activate --version $VERSION"
  fi
  for _d in hooks scripts; do ln -s "$KIT_HOME/current/talos-kit/$_d" "$AGENT_DIR/$_d" || exit 1; done
  "$PY" "$KIT/scripts/plugin-settings.py" fresh --agent "$AGENT_DIR" --template "$TPL" --kit-home "$KIT_HOME" || exit 1
  "$PY" -m json.tool "$AGENT_DIR/.claude/settings.json" >/dev/null
  {
    printf '# Written by install.sh. What this folder is running.\n'
    printf 'version=%s\n' "$STAMP"
    printf 'kind=git-checkout\n'
    printf 'source_commit=%s\n' "$COMMIT"
    printf 'installed=%s\n' "$(date +%Y-%m-%d)"
  } > "$AGENT_DIR/.talos-version"
  # the agent was built in the layout every migration so far produces: record that, so `talos-migrate up` has nothing to do
  "$PY" "$KIT/scripts/talos-migrate.py" mark --agent "$AGENT_DIR" --release "$REL_KIT" --version "$STAMP" || exit 1
  say "   note: the hooks and guards are registered in .claude/settings.json and run in every session, trusted folder or not. The plugin's skills and agents load once you trust this folder (the first claude here asks)."
  say "   copied the kit, built the plugin release ($KIT_HOME/current/talos-kit), linked hooks/ and scripts/ to it, wrote .claude/settings.json and .talos-version"
  # A fresh agent works right away: render the default config over the shipped placeholder. A failure here is loud, never skipped.
  # This kit's renderer, not the folder's: beside an older `current` the folder's scripts/ is that release, which refuses this placeholder.
  if "$PY" "$KIT/scripts/render-default.py" --into "$AGENT_DIR" >/dev/null; then
    say "   rendered the default CLAUDE.md and the memory files (the setup interview is optional)"
  else
    say "   WARNING: could not render the default CLAUDE.md. The agent has only the placeholder. Retry: $PY $KIT_HOME/releases/$VERSION/talos-kit/scripts/render-default.py --into $AGENT_DIR"
  fi
fi

# The `talos` command (talos update, rollback, restore: docs/SETUP.md "Upgrading"): a two-line wrapper in ~/.local/bin that runs
# the active release's updater, so it follows `current` without being rewritten. Written only where ~/.local/bin exists or is
# on PATH, and never over a `talos` that is not ours; otherwise the full path and the PATH line are printed instead.
TALOS_MARK="# Written by the Talos kit installer: the kit's updater, from the active release."
if [ "$DRY" != 1 ]; then
  _kh="$("$PY" "$KIT/scripts/plugin-release.py" paths 2>/dev/null | sed -n 's/^vendor=//p')"
  _upd="${_kh:-$HOME/.local/share/talos/kit}/current/talos-kit/bin/talos-update"
  _bin="$HOME/.local/bin"
  case ":$PATH:" in *":$_bin:"*) _onpath=1 ;; *) _onpath=0 ;; esac
  if [ -d "$_bin" ] || [ "$_onpath" = 1 ]; then
    if [ -e "$_bin/talos" ] && ! grep -qF "$TALOS_MARK" "$_bin/talos" 2>/dev/null; then
      say "   $_bin/talos exists and is not the kit's; left alone. The kit's updater is: \"$_upd\""
    else
      mkdir -p "$_bin" && printf '#!/bin/sh\n%s\nexec "%s" "$@"\n' "$TALOS_MARK" "$_upd" > "$_bin/talos.tmp.$$" \
        && chmod 755 "$_bin/talos.tmp.$$" && mv -f "$_bin/talos.tmp.$$" "$_bin/talos" \
        && say "   wrote $_bin/talos (talos update, talos rollback, talos restore)$([ "$_onpath" = 1 ] || echo "; $_bin is not on your PATH yet: add  export PATH=\"\$HOME/.local/bin:\$PATH\"  to your shell profile")" \
        || say "   WARNING: could not write $_bin/talos; the kit's updater is: \"$_upd\""
    fi
  else
    say "   no ~/.local/bin, so no \`talos\` command was added. Run the kit's updater as \"$_upd\" (for example: \"$_upd\" update --dry-run),"
    say "   or create it and put it on your PATH (mkdir -p ~/.local/bin; add  export PATH=\"\$HOME/.local/bin:\$PATH\"  to your shell profile) and run this installer with --add-to-existing."
  fi
fi

# ---------------------------------------------------------------- 3. Chronos
# Does Chronos start its jobs in this agent folder? Says so, and with --set-chronos-workspace changes it.
chronos_workspace_check() {
  # Chronos cd's into its OWN workspace before it starts `claude -p`, so a job's CLAUDE.md, hooks and the
  # pre-tool guard load from THAT folder, not from the agent folder. The job prompt tells the agent to cd
  # to its folder, but that happens after the session has already started. If the two differ, say so loudly.
  CUR_WS="$("$PY" - "$CFG" <<'PYEOF'
import json, os, sys
try:
    c = json.load(open(sys.argv[1]))
    print(os.path.realpath(os.path.expanduser(str(c.get("workspace") or ""))) if c.get("workspace") else "")
except Exception:
    print("")
PYEOF
)"
  REAL_AGENT="$(cd "$AGENT_DIR" 2>/dev/null && pwd -P || echo "$AGENT_DIR")"
  if [ -n "$CUR_WS" ] && [ "$CUR_WS" != "$REAL_AGENT" ]; then
    if [ "$SET_WS" = 1 ] && [ "$DRY" != 1 ]; then
      CFGP="$CFG" WSP="$AGENT_DIR" "$PY" - <<'PYEOF'
import json, os
p = os.environ["CFGP"]; c = json.load(open(p)); c["workspace"] = os.environ["WSP"]
mode = os.stat(p).st_mode & 0o777
tmp = p + ".tmp.%d" % os.getpid()
json.dump(c, open(tmp, "w"), indent=2); open(tmp, "a").write("\n")
os.chmod(tmp, mode); os.replace(tmp, p)
PYEOF
      say "   set Chronos's workspace to $AGENT_DIR (was $CUR_WS)"
    else
      say "   WARNING: Chronos's workspace is $CUR_WS, not this agent folder."
      say "   Scheduled runs start there, so this agent's CLAUDE.md, hooks and pre-tool guard do NOT load for them."
      say "   Fix: re-run with --set-chronos-workspace (changes Chronos's config), or edit \"workspace\" in $CFG."
      say "   If you run more than one agent, jobs for the others need a per-job workspace (a newer Chronos)."
    fi
  else
    say "   Chronos's workspace already matches this agent folder."
  fi
}

CHRONOS_DIR=""; CHRONOS_RUNTIME=""; CHRONOS_RAN=0; CHRONOS_FOREIGN=0; SCHED_FAILED=0; SCHED_SKIP=0; CLAIM_NEW=0; TICK_BEFORE=0; TIMER_BACK=0; TIMER_ONLY=0; TIMER_NOTE_NEW=0; JOBS_BEFORE=""
# the clone an older kit made (it ran Chronos from there): left alone, as it may hold changes of the owner's
OLD_VENDOR="${TALOS_VENDOR_DIR:-$HOME/.local/share/talos}/chronos"
CFG="${CHRONOS_CONFIG:-$HOME/.config/chronos/config.json}"
# one that belongs to nobody (chronos_leftover) goes aside, so what follows makes a new one as on a new Mac. Nothing in it is deleted.
if [ "$DO_CHRONOS" = 1 ] && [ "$EXPLICIT" != 1 ] && [ -d "$CHRONOS_BUNDLED" ] && [ -f "$CFG" ] && [ -f "$KIT/scripts/install-chronos-scope.sh" ] \
  && . "$KIT/scripts/install-chronos-scope.sh" && chronos_leftover "$CFG"; then
  _aside="$CFG.old-$(date +%Y%m%d-%H%M%S)"
  if [ "$DRY" = 1 ]; then plan "put the settings of a scheduler nobody uses aside ($CFG) and make a new one"; CFG="$_aside"
  elif [ ! -e "$_aside" ] && mv "$CFG" "$_aside"; then
    say "   A scheduler was left on this Mac: no jobs in it, and nothing runs it. Talos makes a new one; the old settings are in $_aside"
    [ ! -e "$HOME/.chronos/PAUSED" ] || mv "$HOME/.chronos/PAUSED" "$HOME/.chronos/PAUSED.old-$(date +%Y%m%d-%H%M%S)" || true   # (a pause of the old one would hold the new one)
  fi
fi
# a scheduler this run makes (or finishes) for the whole Talos, which has a bridge to run its jobs: chronos_make_ours below
CHRONOS_NEW=0
if [ "${TALOS_ROOT_INSTALL:-0}" = 1 ] && [ "$EXPLICIT" != 1 ] && { [ ! -f "$CFG" ] || [ "$FINISHING" = 1 ]; }; then CHRONOS_NEW=1; fi
if [ "$DO_CHRONOS" = 1 ]; then
  step "Chronos (the scheduler)"
  if [ -n "$CHRONOS_PATH" ]; then
    case "$CHRONOS_PATH" in "~"|"~/"*) CHRONOS_PATH="$HOME${CHRONOS_PATH#\~}" ;; esac
    CHRONOS_DIR="$(cd "$CHRONOS_PATH" 2>/dev/null && pwd)" || { echo "--chronos-path $CHRONOS_PATH does not exist" >&2; exit 1; }
    for f in install.sh bin/chronos lib/chronoslib.py; do
      [ -e "$CHRONOS_DIR/$f" ] || { echo "$CHRONOS_DIR does not look like a Chronos checkout (no $f)" >&2; exit 1; }
    done
    say "   using local Chronos at $CHRONOS_DIR"
  else
    CHRONOS_DIR="$CHRONOS_BUNDLED"
    # (no apps/chronos at all was decided above, before anything was copied: only a folder that is there but incomplete reaches this)
    for f in install.sh bin/chronos lib/chronoslib.py; do
      [ -e "$CHRONOS_DIR/$f" ] && continue
      # no folder at all and not "missing" (the early block above saw a Chronos that is not Talos's): the ownership check below decides
      if [ ! -d "$CHRONOS_DIR" ] && [ "${_sc:-}" != 1 ]; then break; fi
      _m="this Talos clone has no Chronos at $CHRONOS_DIR (no $f): update the clone, or pass --chronos-path DIR (a Chronos of your own)"
      if [ "$SOFT" != 1 ]; then echo "$_m" >&2; exit 1; fi
      chronos_not_added missing "$_m" "$AGENT_DIR" "$ROOT_INSTALL"; DO_CHRONOS=0; DO_JOBS=0; break
    done
    if [ "$DO_CHRONOS" = 1 ] && [ -d "$CHRONOS_DIR" ]; then
      say "   Chronos from this clone: $CHRONOS_DIR"
      # (said only when the older clone is NOT the Chronos in use: a kit with no apps/chronos beside it can be using exactly that one)
      [ -d "$OLD_VENDOR" ] && [ "$CHRONOS_DIR" != "$OLD_VENDOR" ] && [ "$(cat "${XDG_CONFIG_HOME:-$HOME/.config}/talos/chronos-dir" 2>/dev/null || true)" != "$OLD_VENDOR" ] && say "   the Chronos clone an older install made, $OLD_VENDOR, is no longer used; remove it when you like."
    fi
  fi
if [ "$DO_CHRONOS" = 1 ]; then   # (still on: the bundled Chronos was found)
  # Chronos copies its runtime out of Desktop/Documents/Downloads on its own (TCC); mirror that rule so the
  # SessionStart hook points at the copy that actually exists.
  CHRONOS_RUNTIME="$CHRONOS_DIR"
  # the home folder with its links resolved: a path made with pwd -P (macOS: /var is a link to /private/var) must still match it
  HOMEP="$(cd "$HOME" 2>/dev/null && pwd -P || printf '%s' "$HOME")"
  case "$CHRONOS_DIR" in "$HOME/Desktop"/*|"$HOME/Documents"/*|"$HOME/Downloads"/*|"$HOMEP/Desktop"/*|"$HOMEP/Documents"/*|"$HOMEP/Downloads"/*) CHRONOS_RUNTIME="$HOME/.local/share/chronos" ;; esac
  # on Linux Chronos always runs from its copy in ~/.local/share/chronos (its installer's rule), wherever this clone is
  [ "$(uname -s)" != Linux ] || CHRONOS_RUNTIME="$HOME/.local/share/chronos"

  PREV_CHRONOS="$(cat "${XDG_CONFIG_HOME:-$HOME/.config}/talos/chronos-dir" 2>/dev/null || true)"
  # the copy launchd really ran for a recorded checkout under Desktop/Documents/Downloads: its hook may point there
  PREV_RUNTIME="${PREV_CHRONOS:-/nonexistent}"
  case "$PREV_CHRONOS" in "$HOME/Desktop"/*|"$HOME/Documents"/*|"$HOME/Downloads"/*|"$HOMEP/Desktop"/*|"$HOMEP/Documents"/*|"$HOMEP/Downloads"/*) PREV_RUNTIME="$HOME/.local/share/chronos" ;; esac
  # A Chronos that is not Talos's own (one made by hand: a config and no record; or a record naming another folder) is never taken
  # over, whoever calls this: no jobs registered, none turned on, no hook, no move. Only --reinstall-chronos or a --chronos-path you
  # name says "take it over". The rule is the root installer's (kit/scripts/install-chronos-scope.sh).
  # Fails closed: with the rule missing, any existing Chronos is treated as not Talos's.
  if [ -z "$CHRONOS_PATH" ] && [ "$REINSTALL" != 1 ] && [ -f "$CFG" ]; then
    if [ -f "$KIT/scripts/install-chronos-scope.sh" ]; then
      . "$KIT/scripts/install-chronos-scope.sh"
      # a bundled folder that is not there cannot have been set up by Talos: a record equal to its path is not Talos's (no match at all)
      _bd=""; [ ! -d "$CHRONOS_BUNDLED" ] || _bd="$CHRONOS_BUNDLED"
      chronos_record_is_ours "$PREV_CHRONOS" "$_bd" "$OLD_VENDOR" || CHRONOS_FOREIGN=1
      # a run of Talos that stopped before its Chronos was in place, and then a Chronos made by hand: not Talos's (install-chronos-scope.sh)
      if [ "$CHRONOS_FOREIGN" != 1 ] && [ "$EXPLICIT" != 1 ] && chronos_handmade_after_unfinished "$AGENT_DIR"; then CHRONOS_FOREIGN=1; PREV_CHRONOS=""; fi
    else CHRONOS_FOREIGN=1; fi
  fi
  # The clone an older kit made (apps/chronos/old-clone.sh, the one rule for it; the root installer and refresh-live.sh use it too): an
  # UNCHANGED one moves onto the bundled Chronos once new starts are held and no job is running; a CHANGED one is never moved, by any run.
  OLDCLONE_MOVE=0; OLDCLONE_KEPT=0; OLDCLONE_SAY=0
  if [ "$CHRONOS_FOREIGN" != 1 ] && [ -z "$CHRONOS_PATH" ] && [ -f "$CFG" ] && [ -n "$PREV_CHRONOS" ] && [ "$PREV_CHRONOS" = "$OLD_VENDOR" ] && [ "$CHRONOS_DIR" != "$OLD_VENDOR" ]; then
    if [ -f "$CHRONOS_DIR/old-clone.sh" ] && . "$CHRONOS_DIR/old-clone.sh"; then
      _ocs="$(chronos_old_clone_state "$OLD_VENDOR")"
      case "$_ocs" in
        none) ;;
        unchanged)
          if [ "$DRY" = 1 ]; then OLDCLONE_MOVE=1
          else
            # the guard holds new starts; the old clone's tick has no stale-hold rule, so every way out (an error, Ctrl-C, a kill) lifts the hold
            trap 'chronos_old_clone_release "$CHRONOS_DIR" "$PY"' EXIT; trap 'exit 130' INT; trap 'exit 143' TERM
            chronos_old_clone_guard "$CHRONOS_DIR" "$PY" && _ocg=0 || _ocg=$?
            case "$_ocg" in
              0) OLDCLONE_MOVE=1 ;;
              13) OLDCLONE_KEPT=1; say "   $(chronos_old_clone_unknown_words "$CHRONOS_OLD_CLONE_UNKNOWN")" ;;
              11) OLDCLONE_KEPT=1; say "   A scheduled job is running, so the scheduler was not moved this time. Run ./install.sh again when it has finished. Nothing of Chronos was changed." ;;
              10) OLDCLONE_KEPT=1; _ocs="changed: $CHRONOS_OLD_CLONE_SUMMARY" ;;
              *) OLDCLONE_KEPT=1; say "   Could not tell whether a scheduled job is running, so the scheduler was not moved this time. Run ./install.sh again. Nothing of Chronos was changed." ;;
            esac
            [ "$OLDCLONE_MOVE" = 1 ] || trap - EXIT INT TERM   # nothing is held after a refusal
          fi ;;
        unknown:*) OLDCLONE_KEPT=1; say "   $(chronos_old_clone_unknown_words "${_ocs#unknown: }")" ;;
        *) OLDCLONE_KEPT=1 ;;
      esac
      case "$_ocs" in
        "changed: "*)
          if [ "$NOTIFY" != none ] || [ "$SET_WS" = 1 ] || [ "$FULL_JOBS" = 1 ] || [ "$NOLOAD" = 1 ]; then
            echo "this computer runs its own changed copy of the scheduler, so Talos leaves it alone and --notify, --set-chronos-workspace, --full-access-jobs and --no-load would change it. Nothing was changed." >&2
            exit 2
          fi
          if chronos_old_clone_told_once "${_ocs#changed: }"; then chronos_old_clone_changed_words "${_ocs#changed: }" | while IFS= read -r _l; do say "   $_l"; done; fi ;;
      esac
    else
      OLDCLONE_KEPT=1; say "   Chronos: the older copy of the scheduler could not be checked here, so it was left where it is."
    fi
    [ "$OLDCLONE_KEPT" != 1 ] || { DO_CHRONOS=0; DO_JOBS=0; }
  fi
  # A Mac restored from a copy: the config and the record are back, the launchd timer is not. Its installer runs again (--no-load or not); a
  # timer the owner took out, or one of the owner's own, is left as it is (install-chronos-scope.sh). On an agent that is already here, with
  # its jobs, ONLY the timer goes back: a job the owner deleted or a session hook left out must not return with it.
  if [ "$CHRONOS_FOREIGN" != 1 ] && [ "$REINSTALL" != 1 ] && [ -f "$CFG" ] && [ -n "$PREV_CHRONOS" ] && [ "$PREV_CHRONOS" = "$CHRONOS_DIR" ] \
    && ! chronos_marker_present && type chronos_timer_restore_due >/dev/null 2>&1; then
    if chronos_timer_restore_due; then
      TIMER_BACK=1; JOBS_BEFORE="$(chronos_jobs_snapshot)"
      if [ "$ADD_ONLY" = 1 ]; then case "$JOBS_BEFORE" in "[]"|"?") ;; *) TIMER_ONLY=1 ;; esac; fi   # (no jobs, or a list that cannot be read: the jobs step runs)
    elif chronos_timer_missing; then say "   $(chronos_timer_kept_out_words "$(chronos_timer_kept_out || true)")"; fi
  fi
  if [ "$OLDCLONE_KEPT" = 1 ]; then :
  elif [ "$CHRONOS_FOREIGN" = 1 ]; then
    if [ -z "$PREV_CHRONOS" ]; then _whose="was set up by hand"; else _whose="runs from $PREV_CHRONOS"; fi
    if [ "$NOTIFY" != none ] || [ "$SET_WS" = 1 ] || [ "$FULL_JOBS" = 1 ] || [ "$NOLOAD" = 1 ]; then
      echo "this computer's Chronos $_whose, so Talos leaves it alone and --notify, --set-chronos-workspace, --full-access-jobs and --no-load would change it. To let Talos take it over (it moves to this clone's copy; its config and jobs are kept), add --reinstall-chronos (or name your own with --chronos-path DIR). Nothing was changed." >&2
      exit 2
    fi
    say "   Chronos: this computer's Chronos $_whose, so Talos left it alone (no jobs registered, none turned on, no session hook, no move)."
    say "   To let Talos take it over (its config and jobs are kept): --reinstall-chronos; to use a Chronos of your own on purpose: --chronos-path DIR"
    if type chronos_timer_missing >/dev/null 2>&1 && chronos_timer_missing; then say "   Its background timer is not on this Mac. If you set this Mac up from a copy of your folders, its scheduled jobs do not run by themselves until --reinstall-chronos puts the timer back."; fi
    DO_CHRONOS=0; DO_JOBS=0
  elif [ -f "$CFG" ] && [ "$REINSTALL" != 1 ] && [ "$TIMER_BACK" != 1 ] && { [ -z "$PREV_CHRONOS" ] || [ "$PREV_CHRONOS" = "$CHRONOS_DIR" ]; } && ! chronos_marker_present \
    && ! { [ "$PREV_CHRONOS" = "$CHRONOS_DIR" ] && [ "$NOLOAD" != 1 ] && type chronos_timer_needs_enable >/dev/null 2>&1 && chronos_timer_needs_enable; }; then
    say "   Chronos is already configured ($CFG): not running its installer again."
    say "   NOTE: that means the Chronos launchd runs may be OLDER than this one. Talos reads the version of the one launchd"
    say "   actually runs; the restricted jobs need 0.2.2 and are skipped if it is older or unknown (--reinstall-chronos updates it)."
    chronos_workspace_check
  else
    CARGS=(--workspace "$AGENT_DIR")
    [ "$NOLOAD" = 1 ] && CARGS+=(--no-load)
    # Chronos 0.2.1+ has --quiet (one summary line). An older --chronos-path checkout does not: then show its output labelled.
    grep -q -- '--quiet' "$CHRONOS_DIR/install.sh" 2>/dev/null && CARGS+=(--quiet)
    if [ "$TIMER_BACK" = 1 ]; then
      if chronos_timer_missing; then say "   Chronos's background timer is not on this Mac (a Mac set up from a copy of your folders has none), so its installer runs again. Its config and jobs are kept."
      else say "   An earlier run stopped before Chronos's background timer was in place, so its installer runs again. Its config and jobs are kept."; fi
      say "   To take the timer out for good: bash $(printf '%q' "$CHRONOS_DIR/uninstall.sh")   (your config and jobs stay)"
    fi
    if [ "$DRY" = 1 ]; then plan "$CHRONOS_DIR/install.sh ${CARGS[*]}"
    else
      if [ "$OLDCLONE_MOVE" != 1 ] && [ -n "$PREV_CHRONOS" ] && [ "$PREV_CHRONOS" != "$CHRONOS_DIR" ]; then
        if [ -d "$PREV_CHRONOS" ]; then say "   Chronos moves from $PREV_CHRONOS to $CHRONOS_DIR (its installer runs again; its config and jobs are kept)."
        else say "   Chronos moves onto $CHRONOS_DIR (its installer runs again; its config and jobs are kept)."; fi
      fi
      say "   running Chronos's installer (its own output is indented and labeled below)"
      # ownership first (a Chronos that is not Talos's was refused above): the marker, then the record, before Chronos touches anything
      # a Chronos that was already in place before this run (another agent's scheduler, a moved clone) is never unloaded by a later failure
      TICK_BEFORE=0; [ ! -f "${CHRONOS_LAUNCHAGENTS_DIR:-$HOME/Library/LaunchAgents}/io.github.chronos.tick.plist" ] || TICK_BEFORE=1
      # (only the timer: a note of its own instead of the claim, whose marker would have the next run register jobs too)
      if [ "$TIMER_ONLY" = 1 ]; then chronos_timer_note; else chronos_claim "$CHRONOS_DIR" "$PREV_CHRONOS"; fi
      if COUT="$("$CHRONOS_DIR/install.sh" "${CARGS[@]}" 2>&1)"; then CRC=0; else CRC=$?; fi
      # settings that name a file in the old clone follow it onto the identical file in the copy that RUNS (the hold is still on)
      if [ "$OLDCLONE_MOVE" = 1 ] && [ "$CRC" = 0 ] && ! chronos_old_clone_settings_repoint "$CHRONOS_DIR" "$PY" "$CFG" "$CHRONOS_RUNTIME"; then
        CRC=16; COUT="$COUT
${CHRONOS_OLD_CLONE_REPOINT_ERR:-the settings could not be updated}"
        echo "Your scheduler's settings could not be updated, so the move is not finished (they are as they were). ./install.sh again finishes it." >&2
      fi
      if [ "$OLDCLONE_MOVE" = 1 ]; then chronos_old_clone_release "$CHRONOS_DIR" "$PY"; trap - EXIT INT TERM; fi   # new starts may begin again, whatever the installer said
      printf '%s\n' "$COUT" | sed 's/^/   chronos: /'
      # (Chronos loads through launchd only where it runs on a Mac: the installer's own uname decides, so does this check)
      if [ "$CRC" = 0 ] && [ "$NOLOAD" != 1 ] && [ "$(uname -s)" = Darwin ] && ! chronos_tick_loaded; then
        CRC=15; COUT="$COUT
the tick (io.github.chronos.tick) is not listed as loaded by launchctl print"
        echo "Chronos's installer finished but the tick is not loaded." >&2
      fi
      if [ "$CRC" != 0 ]; then
        if [ "$SOFT" = 1 ]; then chronos_not_added "$(chronos_reason_for_exit "$CRC")" "$COUT" "$AGENT_DIR" "$ROOT_INSTALL"; DO_JOBS=0; SCHED_SKIP=1
        else
          echo "Chronos's installer failed (exit $CRC); see its output above." >&2
          # a takeover or a Chronos of your own that failed leaves the record as it was; any other run keeps its claim, to be finished
          if [ "$TIMER_ONLY" = 1 ]; then echo "The background timer is not in place yet. Fix what is said above, then run ./install.sh again." >&2
          elif [ "$EXPLICIT" = 1 ]; then chronos_unclaim "$PREV_CHRONOS"; else chronos_marker_write "$(chronos_reason_for_exit "$CRC")"; fi
          exit "$CRC"
        fi
      else
        CHRONOS_RAN=1
        # the tick is loaded: nothing of the timer is left to finish (a --no-load run loaded nothing, so it only takes away a note of its own)
        if [ "$NOLOAD" != 1 ] || [ "$TIMER_NOTE_NEW" = 1 ]; then rm -f "$HOME/.chronos/timer-restoring" || true; fi
        [ "$TIMER_BACK" != 1 ] || chronos_workspace_check
        [ "$OLDCLONE_MOVE" != 1 ] || OLDCLONE_SAY=1   # said after the session hook went in (below)
      fi
    fi
  fi
fi

fi

# remember where Chronos came from, so uninstall.sh can find its own uninstaller
if [ "$DO_CHRONOS" = 1 ] && [ "$DRY" != 1 ]; then
  if [ "$SOFT" = 1 ]; then
    # a new install: these two records are a convenience for the uninstaller and never fail the install (a state folder that cannot be
    # written, a record that is a folder): the writes warn and the install goes on
    chronos_state_dir_make
    if [ "$CHRONOS_RAN" = 1 ] || [ "$PREV_CHRONOS" = "$CHRONOS_DIR" ]; then chronos_record_set "$CHRONOS_DIR"; fi
    printf '%s\n' "$AGENT_DIR" > "${XDG_CONFIG_HOME:-$HOME/.config}/talos/agent-dir" 2>/dev/null || say "   (could not write ${XDG_CONFIG_HOME:-$HOME/.config}/talos/agent-dir; the uninstaller will ask for the folder)"
  else
    mkdir -p "${XDG_CONFIG_HOME:-$HOME/.config}/talos"; chmod 700 "${XDG_CONFIG_HOME:-$HOME/.config}/talos"
    # only the Chronos this run installed (or the one already recorded): a Chronos the owner set up by hand is never claimed
    { [ "$CHRONOS_RAN" = 1 ] || [ "$PREV_CHRONOS" = "$CHRONOS_DIR" ]; } && printf '%s\n' "$CHRONOS_DIR" > "${XDG_CONFIG_HOME:-$HOME/.config}/talos/chronos-dir"
    # and where the agent lives, so uninstall.sh finds the right settings.json without being told
    printf '%s\n' "$AGENT_DIR" > "${XDG_CONFIG_HOME:-$HOME/.config}/talos/agent-dir"
  fi
fi

# ---------------------------------------------------------------- 4. delivery
if [ "$DO_CHRONOS" = 1 ] && [ "$NOTIFY" != none ] && [ "$SCHED_SKIP" != 1 ]; then
  step "Delivery ($NOTIFY)"
  TCFG="${XDG_CONFIG_HOME:-$HOME/.config}/talos"
  if [ "$DRY" = 1 ]; then plan "copy notify/$NOTIFY.sh to $TCFG/notify/ and set Chronos's notify command if it is empty"
  else
    _drc=0
    _dout="$( { mkdir -p "$TCFG/notify" && chmod 700 "$TCFG" && cp "$KIT/notify/$NOTIFY.sh" "$TCFG/notify/$NOTIFY.sh" && chmod +x "$TCFG/notify/$NOTIFY.sh"; } 2>&1 )" || _drc=$?
    if [ "$_drc" != 0 ]; then printf '%s\n' "$_dout" >&2; sched_fail delivery "$_drc" "$_dout"; fi
    if [ "$_drc" != 0 ]; then :
    elif [ "$NOTIFY" = talos ]; then
      # Chronos runs with a thin PATH, so record where talos-app lives now (TALOS_APP_BIN overrides); talos.sh reads it
      TBIN="${TALOS_APP_BIN:-$(command -v talos-app 2>/dev/null || true)}"
      if [ -z "$TBIN" ]; then for c in "$HOME/.bun/bin/talos-app" "$HOME/.local/bin/talos-app"; do [ -x "$c" ] && { TBIN="$c"; break; }; done; fi
      if [ -n "$TBIN" ] && [ -x "$TBIN" ]; then
        printf '%s\n' "$TBIN" > "$TCFG/talos-app-bin"; chmod 600 "$TCFG/talos-app-bin"
        say "   recorded talos-app at $TBIN (notify/talos.sh uses it when Chronos's PATH has no talos-app)"
      else
        rm -f "$TCFG/talos-app-bin"
        say "   warning: --notify talos: the talos-app command was not found on PATH, in ~/.bun/bin or in ~/.local/bin. Install the Talos app first (docs/SETUP.md); until then notify/talos.sh logs 'talos-app not found' to $TCFG/notify-errors.log and delivers nothing."
      fi
    fi
    if [ "$_drc" != 0 ]; then :
    elif [ -f "$CFG" ]; then
      # Chronos runs "notify" as a shell command, so the path is stored shell-quoted (a plain path stays exactly as it is)
      _drc=0
      _dout="$(TCMD="$TCFG/notify/$NOTIFY.sh" CFGP="$CFG" "$PY" - 2>&1 <<'PYEOF'
import json, os, shlex, sys
p = os.environ["CFGP"]; cmd = shlex.quote(os.environ["TCMD"])
c = json.load(open(p))
if str(c.get("notify") or "").strip():
    print("   Chronos already has a notify command (%s); left as it is." % c["notify"])
else:
    c["notify"] = cmd
    mode = os.stat(p).st_mode & 0o777
    tmp = p + ".tmp.%d" % os.getpid()
    json.dump(c, open(tmp, "w"), indent=2); open(tmp, "a").write("\n")
    os.chmod(tmp, mode); os.replace(tmp, p)
    print("   set Chronos notify to %s" % cmd)
PYEOF
)" || _drc=$?
      printf '%s\n' "$_dout"
      if [ "$_drc" != 0 ]; then sched_fail delivery "$_drc" "$_dout"; fi
    else
      say "   no Chronos config yet; set \"notify\" to $TCFG/notify/$NOTIFY.sh in it by hand."
    fi
  fi
fi

# ---------------------------------------------------------------- 5. jobs and hook
if [ "$DO_JOBS" = 1 ] && [ "$TIMER_ONLY" = 1 ] && [ "$FULL_JOBS" != 1 ]; then
  say "   Only the timer goes back: no jobs are registered or turned on in this step."
elif [ "$DO_JOBS" = 1 ]; then
  step "Talos jobs"
  if [ "$DRY" = 1 ]; then plan "register the Talos jobs from jobs/ (see scripts/talos-jobs.py list after) in Chronos, and turn on the weekly wiki check and the weekly snapshot (plain commands, no Claude usage); the Claude jobs stay off"
  else
    [ "$FULL_JOBS" = 1 ] && say "   --full-access-jobs: the Claude jobs will run with permission prompts SKIPPED when you enable them."
    _regargs=(register --agent-dir "$AGENT_DIR" --kit-dir "$KIT"); [ "$FULL_JOBS" != 1 ] || _regargs+=(--full-access)
    _regrc=0; _reg="$("$PY" "$KIT/scripts/talos-jobs.py" "${_regargs[@]}" 2>&1)" || _regrc=$?
    printf '%s\n' "$_reg"
    if [ "$_regrc" != 0 ]; then sched_fail jobs "$_regrc" "$_reg"; _reg=""; fi
  fi
  # the zero-cost jobs (plain commands: no Claude, no plan usage) are on from the start, but ONLY when this run registered
  # them: a job that was already there (an owner's, maybe off on purpose, maybe an old Claude version) is never turned on
  JOBS_ON=""
  if [ "$DRY" != 1 ]; then
    for _j in talos-weekly-wiki-lint talos-weekly-snapshot; do
      printf '%s\n' "${_reg:-}" | grep -q "registered $_j (disabled)" || continue
      if _eout="$("$PY" "$KIT/scripts/talos-jobs.py" enable "$_j" 2>&1)"; then JOBS_ON="$JOBS_ON $_j"; say "   $_j: on (a plain command, no Claude usage)"
      else
        _erc=$?
        # a job that could not be turned on is taken out again, so a rerun registers it afresh and turns it on (it would otherwise
        # count as "already there" and stay off); only what this run registered goes
        _only=(); for _r in $(printf '%s\n' "$_reg" | sed -n 's/^ *registered \(talos-[A-Za-z0-9_-]*\) (disabled)$/\1/p'); do _only+=(--only "$_r"); done
        "$PY" "$KIT/scripts/talos-jobs.py" unregister "${_only[@]}" >/dev/null 2>&1 || true
        printf '%s\n' "$_eout" >&2
        sched_fail jobs "$_erc" "$_eout"; break
      fi
    done
    # Talos runs the jobs of the scheduler it has just made itself: there is no other timer to ask the owner about (docs/SCHEDULES.md S3.7)
    if [ "$CHRONOS_NEW" = 1 ] && [ "$CHRONOS_RAN" = 1 ] && [ "$SCHED_FAILED" != 1 ]; then
      . "$KIT/scripts/install-chronos-scope.sh"
      if chronos_make_ours "$CHRONOS_DIR" "$PY" "$CFG" "$_reg"; then say "   Talos runs this scheduler's jobs from the start."
      else say "   (Talos does not run this scheduler's jobs yet: open Schedules in the app to let it)"; fi
    fi
  fi
fi
if [ "$DO_CHRONOS" = 1 ] && [ "$SESSION_HOOK" = 1 ] && [ "$SCHED_SKIP" != 1 ] && [ "$TIMER_ONLY" != 1 ]; then
  step "Chronos session hook"
  if [ "$DRY" = 1 ]; then plan "register $CHRONOS_RUNTIME/hooks/chronos-session-start.py in $AGENT_DIR/.claude/settings.json"
  elif [ -f "$CHRONOS_RUNTIME/hooks/chronos-session-start.py" ]; then
    _hrc=0
    _hout="$("$PY" "$KIT/scripts/talos-jobs.py" hook-add --agent-dir "$AGENT_DIR" --chronos-dir "$CHRONOS_RUNTIME" --replace-from "${PREV_CHRONOS:-/nonexistent}" --replace-from "$PREV_RUNTIME" --replace-from "$OLD_VENDOR" 2>&1)" || _hrc=$?
    printf '%s\n' "$_hout"
    if [ "$_hrc" != 0 ]; then OLDCLONE_SAY=0; sched_fail hook "$_hrc" "$_hout"; fi
  else
    say "   Chronos runtime not found at $CHRONOS_RUNTIME (its installer may not have run); skipped."
  fi
fi

# the owner line for a move that happened: said last, once the session hook is re-pointed. With --no-session-hook, or no hook file in the
# runtime, there is nothing to re-point and it is said too; after a hook that failed (OLDCLONE_SAY=0 above) nothing is said about deleting
if [ "${OLDCLONE_SAY:-0}" = 1 ] && [ "$DRY" != 1 ]; then say "   $(chronos_old_clone_owner_line "$CFG")"; fi

# The scheduler is in place only when its installer finished, the tick is loaded (checked above) and the jobs and the hook went in:
# only then is the marker removed. A --no-load run is a choice, not a failure: it removes a marker it made itself, never an older one.
if [ "$DO_CHRONOS" = 1 ] && [ "$DRY" != 1 ] && [ "$CHRONOS_RAN" = 1 ] && [ "$SCHED_FAILED" != 1 ]; then
  # a finishing run also adds the memory search's own job (the first run, with no scheduler, set the search up with --no-job)
  if [ "$FINISHING" = 1 ] && [ "$DO_JOBS" = 1 ] && [ "$MEMSEARCH" != 1 ] && [ -f "$AGENT_DIR/.index/.wanted" ] && { [ -f "$AGENT_DIR/.index/memory.db" ] || [ -f "$AGENT_DIR/.index/.search-later" ]; }; then
    if "$PY" "$KIT/scripts/talos-jobs.py" enable talos-memory-index >/dev/null 2>&1; then JOBS_ON="$JOBS_ON talos-memory-index"; say "   talos-memory-index: on (the semantic memory search's daily refresh)"
    else say "   could not turn on talos-memory-index; python3 $AGENT_DIR/scripts/talos-jobs.py enable talos-memory-index"; fi
  fi
  if [ "$NOLOAD" != 1 ] || [ "$CLAIM_NEW" = 1 ]; then chronos_marker_clear || true; fi
fi

# ---------------------------------------------------------------- 5b. personal vault (opt-in)
if [ -n "$VAULT" ]; then
  step "Personal vault"
  if [ "$VAULT_EXISTS" = 1 ]; then
    say "   $VAULT was already made by this installer: its files are left exactly as they are."
    # Found by its marker, it may have lost its record (uninstall.sh, a new Mac): the guard hooks read the record, and without it
    # they quietly allow everything. Write it again.
    if [ "$DRY" = 1 ]; then plan "record $VAULT in ${XDG_CONFIG_HOME:-$HOME/.config}/talos/vault-dir"
    else
      mkdir -p "${XDG_CONFIG_HOME:-$HOME/.config}/talos"; chmod 700 "${XDG_CONFIG_HOME:-$HOME/.config}/talos"
      printf '%s\n' "$VAULT" > "${XDG_CONFIG_HOME:-$HOME/.config}/talos/vault-dir"
      say "   recorded it in ${XDG_CONFIG_HOME:-$HOME/.config}/talos/vault-dir (hooks/check-vault.py reads it)"
    fi
  elif [ "$DRY" = 1 ]; then
    plan "create $VAULT from optional/personal/ (mode 700), add an empty _guard-terms.txt, record it in ~/.config/talos/vault-dir"
  else
    mkdir -p "$VAULT" && chmod 700 "$VAULT"
    ( cd "$KIT/optional/personal" && tar --exclude='.DS_Store' --exclude='_guard-terms.txt.example' -cf - . ) | ( cd "$VAULT" && tar -xf - )
    chmod 700 "$VAULT" # again: GNU tar (Linux) sets the folder to the archive's own '.' mode while it extracts
    cp "$KIT/optional/personal/_guard-terms.txt.example" "$VAULT/_guard-terms.txt"
    printf 'Made by the Talos kit installer. Its presence tells a re-run that this folder is the vault, not somebody else'"'"'s.\n' > "$VAULT/.talos-vault"
    mkdir -p "${XDG_CONFIG_HOME:-$HOME/.config}/talos"; chmod 700 "${XDG_CONFIG_HOME:-$HOME/.config}/talos"
    printf '%s\n' "$VAULT" > "${XDG_CONFIG_HOME:-$HOME/.config}/talos/vault-dir"
    say "   created $VAULT"
    say "   Next, in your agent (it asks for a yes before it edits CLAUDE.md):  My personal vault is at $VAULT. Read its CLAUDE.md."
    say "   It will show you this block to add to the END of the agent's CLAUDE.md:"
    say ""
    say "       ## Personal vault"
    say "       - Lives at: $VAULT"
    say "       - May read for context. Never copy contents into any work note, commit, message, or artifact;"
    say "         re-read the vault's own CLAUDE.md before writing there."
    say "       - Health, money, family conflict, anything intimate: surface only when explicitly asked."
    say ""
    say "   Optional tripwire: put terms that only appear in your private life (one per line) in $VAULT/_guard-terms.txt;"
    say "   hooks/check-vault.py then asks before such a term is written outside the vault. You write that file; the kit ships none."
  fi
fi

# ---------------------------------------------------------------- 6. semantic memory search (opt-in)
if [ "$MEMSEARCH" = 1 ]; then
  step "Semantic memory search ($EMBED model)"
  # with or without the scheduler: the bridge starts it (apps/bridge/src/memory/search-later.ts), the scheduler's job is only a second chance
  MODELS_LATER="$SEARCH_LATER"
  [ ! -f "${XDG_DATA_HOME:-$HOME/.local/share}/talos/venv/.talos-memory-ok" ] || SEARCH_LATER=0
  [ "$SEARCH_LATER" != 1 ] || say "   later, by itself, after this agent's first answer; until then search goes by words. Now: bash $AGENT_DIR/scripts/memory/setup.sh"
  if [ "$SEARCH_LATER" = 1 ] && [ "$DRY" != 1 ]; then
    _mrc=0
    mkdir -p "$AGENT_DIR/.index" && : > "$AGENT_DIR/.index/.wanted" && printf '%s\n' "$EMBED" > "$AGENT_DIR/.index/.search-later"
    # the job is the second chance (scripts/memory/refresh-index.sh sets the search up while .search-later is there)
    if [ "$SCHED_FAILED" = 1 ] || [ "$DO_JOBS" != 1 ]; then :
    elif "$PY" "$KIT/scripts/talos-jobs.py" enable talos-memory-index >/dev/null 2>&1; then say "   talos-memory-index: on (the daily refresh)"
    else say "   could not turn on talos-memory-index; python3 $AGENT_DIR/scripts/talos-jobs.py enable talos-memory-index"; fi
  elif [ "$DRY" = 1 ]; then
    bash "$KIT/scripts/memory/setup.sh" --agent-dir "$KIT" --as-agent-dir "$AGENT_DIR" --embed-model "$EMBED" --dry-run $([ "$DO_JOBS" = 1 ] || echo --no-job)
  else
    _mrc=0
    # this agent is meant to have semantic search: talos-app doctor warns until it is set up (apps/bridge/src/doctor-memory.ts)
    mkdir -p "$AGENT_DIR/.index" && : > "$AGENT_DIR/.index/.wanted"
    bash "$AGENT_DIR/scripts/memory/setup.sh" --agent-dir "$AGENT_DIR" --embed-model "$EMBED" $([ "$DO_JOBS" = 1 ] || echo --no-job) || _mrc=$?
    if [ "$_mrc" = 3 ]; then
      say "   Semantic search was NOT enabled: it needs Python 3.10+ and this Mac only has Apple's 3.9. The install itself is fine."
      say "   Run this one command, then add search:"
      say "       brew install uv && bash $AGENT_DIR/scripts/memory/setup.sh"
      say "   (no Homebrew: curl -LsSf https://astral.sh/uv/install.sh | sh, open a new terminal, then the setup.sh line above)"
    elif [ "$_mrc" != 0 ]; then
      say "   Semantic search was NOT enabled (setup.sh exited $_mrc). The install itself is fine; search is grep + links."
      say "   Add it later with:  bash $AGENT_DIR/scripts/memory/setup.sh"
    fi
  fi
fi

# ---------------------------------------------------------------- 6b. global pointer (opt-in)
if [ "$GPOINTER" = 1 ]; then
  step "Global pointer (~/.claude/CLAUDE.md)"
  if [ "$DRY" = 1 ]; then "$PY" "$KIT/scripts/global-pointer.py" add --agent-dir "$HOME" --dry-run | sed 's/^/   /' | sed "s#$HOME#<agent folder>#"
    plan "append the block above (with your agent folder's path) to $HOME/.claude/CLAUDE.md, after a one-time backup"
  else "$PY" "$KIT/scripts/global-pointer.py" add --agent-dir "$AGENT_DIR"; fi
fi

# ---------------------------------------------------------------- 7. Kokoro voice (opt-in)
if [ "$VOICE" = 1 ]; then
  step "Kokoro voice"
  if [ "$DRY" = 1 ]; then
    bash "$KIT/scripts/voice/setup.sh" --kokoro --dry-run
  else
    _vrc=0
    bash "$AGENT_DIR/scripts/voice/setup.sh" --kokoro || _vrc=$?
    [ "$_vrc" = 0 ] || say "   The Kokoro voice was NOT installed (exit $_vrc). tts.sh still works with macOS say. Retry: bash $AGENT_DIR/scripts/voice/setup.sh --kokoro"
  fi
fi

# ---------------------------------------------------------------- 7b. suggested local models (opt-in, each delegates)
voice_extra() {   # $1 = label, $2 = setup.sh flag
  step "$1"
  if [ "$DRY" = 1 ]; then bash "$KIT/scripts/voice/setup.sh" "$2" --dry-run
  else
    _xrc=0
    bash "$AGENT_DIR/scripts/voice/setup.sh" "$2" || _xrc=$?
    [ "$_xrc" = 0 ] || say "   $1 was NOT installed (exit $_xrc). Nothing else is affected; Talos falls back automatically. Retry: bash $AGENT_DIR/scripts/voice/setup.sh $2"
  fi
}
[ "$QWEN" = 1 ] && voice_extra "Qwen3-TTS voice cloning" --qwen
[ "$PARAKEET" = 1 ] && voice_extra "Parakeet speech-to-text" --parakeet
[ "$DIARIZE" = 1 ] && voice_extra "Speaker-labeled transcription" --diarize
if [ "$RERANKER" = auto ] && { [ "$MEMSEARCH" != 1 ] || { [ "$DRY" != 1 ] && [ "${_mrc:-1}" != 0 ]; }; }; then
  # the default reranker only comes with a search that is set up; an explicit --with-reranker is never second-guessed
  step "Reranker model (recall.py --rerank)"
  say "   reranker: skipped (semantic search is not set up). Add it later: bash $AGENT_DIR/scripts/memory/setup.sh --rerank"
elif [ "$RERANKER" = 1 ] || [ "$RERANKER" = auto ]; then
  step "Reranker model (recall.py --rerank)"
  _rr_gate=(); [ "$RERANKER" = auto ] && _rr_gate=(--if-enough-memory)
  _rr_dir="${XDG_DATA_HOME:-$HOME/.local/share}/talos/models/bge-reranker-v2-m3-int8"
  if [ "$RERANKER" = auto ] && { [ "$DO_JOBS" = 1 ] || [ "${MODELS_LATER:-0}" = 1 ]; } && [ ! -s "$_rr_dir/onnx/model_int8.onnx" ]; then
    # nobody waits for 571 MB that a new agent has no use for yet: the daily index job fetches it (scripts/memory/refresh-index.sh).
    # Without that job a setup that waits for nothing (--memory-search-later) leaves it out too. With the model already on this computer it goes on below.
    say "   reranker: later, $([ "$DO_JOBS" = 1 ] && echo "by itself, once this agent has 50 notes" || echo "when this computer has Talos's scheduler") (about 571 MB). Now: bash $AGENT_DIR/scripts/memory/fetch-reranker.sh"
    [ "$DRY" = 1 ] || { mkdir -p "$AGENT_DIR/.index" && : > "$AGENT_DIR/.index/.rerank-later"; }
  elif [ "$DRY" = 1 ]; then bash "$KIT/scripts/memory/fetch-reranker.sh" --dry-run ${_rr_gate[@]+"${_rr_gate[@]}"}
  else
    # the marker tells the doctor a model was meant to be here (it warns, with the retry command, while the files are missing)
    mkdir -p "$AGENT_DIR/.index" && : > "$AGENT_DIR/.index/.rerank-wanted"
    _rrc=0; bash "$AGENT_DIR/scripts/memory/fetch-reranker.sh" ${_rr_gate[@]+"${_rr_gate[@]}"} || _rrc=$?
    if [ "$_rrc" = 0 ] && [ -x "${XDG_DATA_HOME:-$HOME/.local/share}/talos/venv/bin/python" ]; then
      # its speed test takes minutes, so nobody waits for it here: the agent's first session runs it in the background (hooks/session-start.py)
      : > "$AGENT_DIR/.index/.rerank-time-wanted"
    fi
    # the marker means "wanted and not there yet": gone once the model is downloaded (0) or skipped for memory (3)
    if [ "$_rrc" = 0 ] || [ "$_rrc" = 3 ]; then rm -f "$AGENT_DIR/.index/.rerank-wanted"
    elif [ "$_rrc" != 0 ]; then say "   the reranker model was not downloaded; search works without it. Retry: bash $AGENT_DIR/scripts/memory/fetch-reranker.sh"; fi
  fi
fi

# ---------------------------------------------------------------- done
step "Done"
if [ "$DRY" = 1 ]; then say "Dry run: nothing was changed."; exit 0; fi
say "Agent folder: $AGENT_DIR"
if [ "$SCHED_FAILED" = 1 ] || { [ "$DO_CHRONOS" = 1 ] && chronos_marker_present; }; then
  say "Chronos:      NOT added. Your agent is complete and works; the scheduler is not in place. Add it with: bash \"$ROOT_INSTALL\" --agent-dir \"$AGENT_DIR\"   (what stopped it: $(chronos_log_path))"
elif [ "$DO_CHRONOS" = 1 ]; then
  say "Chronos:      $CHRONOS_DIR   (config: $CFG)"
  if [ "$DO_JOBS" = 1 ] && [ "$TIMER_BACK" = 1 ]; then   # the owner's jobs were here before: say what is so for them, not what is so for a new list
    say "Jobs:         $(chronos_jobs_words "$JOBS_BEFORE"). List them: python3 $AGENT_DIR/scripts/talos-jobs.py list"
  elif [ "$DO_JOBS" = 1 ]; then
    _on="${JOBS_ON:-}"; [ "$MEMSEARCH" = 1 ] && [ "${_mrc:-1}" = 0 ] && _on="$_on talos-memory-index"
    say "Jobs:         the Claude jobs are off until setup is finished; on:${_on:- none} (plain commands, no Claude usage). List them: python3 $AGENT_DIR/scripts/talos-jobs.py list"
  fi
else
  if [ "$CHRONOS_FOREIGN" = 1 ]; then say "Chronos:      left alone: it is not Talos's own, so no jobs were added to it (--reinstall-chronos moves it to this clone's copy)."
  else say "Chronos:      skipped (--no-chronos). Your agent works; nothing runs on a schedule."; fi
fi
if [ "$NOLOAD" = 1 ] && [ "$CHRONOS_RAN" = 1 ]; then
  _ag="${CHRONOS_LAUNCHAGENTS_DIR:-$HOME/Library/LaunchAgents}"
  say ""
  say "Chronos is installed but NOT running (--no-load), and nothing serves its web UI yet. To start it by hand:"
  say "  scheduler, every 5 minutes:  launchctl bootstrap gui/\$(id -u) $_ag/io.github.chronos.tick.plist"
  say "  web UI (then open http://127.0.0.1:4747/, or the port you chose):"
  say "                                launchctl bootstrap gui/\$(id -u) $_ag/io.github.chronos.ui.plist"
  say "                   or, in a terminal:  CHRONOS_CONFIG=$CFG python3 $CHRONOS_RUNTIME/ui/server.py"
fi
cat <<EOF

Your agent is ready. Start it:
  cd "$AGENT_DIR" && claude

The setup interview is optional. It makes the agent yours (name, persona, your people, how you work). Run it whenever you want
by telling the agent:  Set up my agent  (it also offers once, after your first finished task).

Check the folder any time with:  bash $AGENT_DIR/scripts/verify-install.sh
(It asks for a day-zero git commit until you make one. That is the only FAIL expected on a fresh install.)
EOF
