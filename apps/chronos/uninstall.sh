#!/bin/bash
# Chronos uninstaller. Unloads and removes the two launchd agents.
# Leaves your data alone unless --purge.
#   ./uninstall.sh [--purge] [--yes]
#   --purge  also delete ~/.chronos (state, logs, history, UI token), ~/.config/chronos (config, jobs)
#            and the copied runtime in ~/.local/share/chronos. Asks first unless --yes.
# Only touches the labels io.github.chronos.tick and io.github.chronos.ui.
# On a Mac it leaves the empty file ~/.chronos/timer-removed while a config is kept (after --purge only when there are jobs beside it): Talos's ./install.sh then never puts the timer back on
# its own (./install.sh --reinstall-chronos does, and so does Chronos's own install.sh).
set -u
PURGE=0; YES=0
for a in "$@"; do
  case "$a" in --purge) PURGE=1 ;; --yes) YES=1 ;; -h|--help) sed -n '2,7p' "$0"; exit 0 ;; *) echo "unknown option: $a" >&2; exit 2 ;; esac
done
AGENTS="${CHRONOS_LAUNCHAGENTS_DIR:-$HOME/Library/LaunchAgents}"
UIDN="$(id -u)"
# a pretend HOME's plists are not this user's: the system launchctl is never asked to unload them (launchd-guard.sh)
SRC="$(cd "$(dirname "$0")" && pwd)"
if [ -z "${CHRONOS_NO_LAUNCHCTL:-}" ] && [ -f "$SRC/launchd-guard.sh" ]; then
  . "$SRC/launchd-guard.sh"
  if chronos_launchd_refused; then
    CHRONOS_NO_LAUNCHCTL=1
    echo "not unloaded: this HOME ($HOME) is not your own home folder, so launchctl was not asked to unload the Chronos agents. Run it as yourself with your own HOME to unload them."
  fi
fi
for label in io.github.chronos.tick io.github.chronos.ui; do
  if [ -z "${CHRONOS_NO_LAUNCHCTL:-}" ]; then launchctl bootout "gui/$UIDN/$label" 2>/dev/null && echo "unloaded $label"; fi
  rm -f "$AGENTS/$label.plist.new"   # one an installer that was killed left half written
  [ -f "$AGENTS/$label.plist" ] && rm -f "$AGENTS/$label.plist" && echo "removed $AGENTS/$label.plist"
done
# the small file both start through (install.sh); one that is not ours stays
grep -q 'written by the Chronos installer' "$AGENTS/Talos" 2>/dev/null && rm -f "$AGENTS/Talos"
if [ "$PURGE" = 1 ]; then
  CONFIG="${CHRONOS_CONFIG:-$HOME/.config/chronos/config.json}"
  CONFIG_DIR="$(dirname "$CONFIG")"
  # Only delete the config folder when it is a folder of its own named "chronos". A CHRONOS_CONFIG that sits
  # directly in $HOME (or anywhere shared) must never turn --purge into "delete that whole folder".
  if [ "$(basename "$CONFIG_DIR")" = chronos ]; then TARGETS=("$HOME/.chronos" "$CONFIG_DIR" "$HOME/.local/share/chronos")
  else TARGETS=("$HOME/.chronos" "$HOME/.local/share/chronos"); echo "note: $CONFIG_DIR is not a chronos folder, so it is kept; delete your config and jobs there by hand."; fi
  echo "--purge will delete: ${TARGETS[*]}"
  if [ "$YES" != 1 ]; then read -r -p "Type 'purge' to continue: " ans; [ "$ans" = purge ] || { echo "aborted; data kept."; exit 1; }; fi
  for t in "${TARGETS[@]}"; do
    # a git checkout is someone's clone (Chronos cloned straight into ~/.local/share/chronos), not a copy install.sh made: keep it
    if [ -e "$t/.git" ]; then echo "kept $t: it is a git checkout, not a copy install.sh made; delete it by hand if you mean to."; continue; fi
    # the runtime folder goes only when it is provably the copy install.sh made (runtime-copy.sh, the rule install.sh asks too)
    if [ "$t" = "$HOME/.local/share/chronos" ]; then
      if [ ! -f "$SRC/runtime-copy.sh" ]; then echo "kept $t: $SRC/runtime-copy.sh is missing, so it cannot be told whether install.sh made it; delete it by hand if you mean to."; continue; fi
      . "$SRC/runtime-copy.sh"
      if ! why="$(chronos_runtime_ours "$t")"; then echo "kept $t: it $why; delete it by hand if you mean to."; continue; fi
      # only what install.sh put there goes (the mark last: a purge that was cut short can then be run again); anything else beside it stays
      for d in $CHRONOS_COPY_DIRS .DS_Store .talos-pin "$CHRONOS_COPY_MARK"; do rm -rf "${t:?}/$d"; done
      if [ -d "$t" ] && ! rmdir "$t" 2>/dev/null; then echo "kept $t: it still holds files install.sh did not put there; delete it by hand if you mean to."; fi
      continue
    fi
    rm -rf "$t"
  done
  echo "purged."
else
  echo "Data kept (~/.chronos, ~/.config/chronos). Use --purge to delete it."
fi
rm -f "$HOME/.chronos/timer-restoring"   # Talos's note of a timer it had not finished putting back: the timer is out now
# a purge leaves no ~/.chronos behind, unless it kept the owner's jobs (a git checkout, a shared folder): those must not start again by themselves
KEPT="${CHRONOS_CONFIG:-$HOME/.config/chronos/config.json}"
if [ "$(uname -s)" = Darwin ] && [ -f "$KEPT" ] && { [ "$PURGE" != 1 ] || [ -f "$(dirname "$KEPT")/jobs.json" ]; }; then
  if ! { ( umask 077; mkdir -p "$HOME/.chronos" ) && : > "$HOME/.chronos/timer-removed"; } 2>/dev/null; then
    echo "could not write $HOME/.chronos/timer-removed, so the next ./install.sh of Talos may put the timer back." >&2
  fi
fi
