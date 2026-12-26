# old-clone.sh: the ONE place that decides what Talos does with the Chronos clone an older kit made (kits v2.0.0 through mac-v0.1.9 cloned
# Chronos to ~/.local/share/talos/chronos at a pinned commit and recorded it in ~/.config/talos/chronos-dir). Sourced, never run, by
#   apps/chronos/refresh-live.sh (updates), kit/install.sh (reinstalls), kit/scripts/install-chronos-scope.sh (the root ./install.sh) and
#   kit/uninstall.sh (which deletes the clone only when it is unchanged).
# None of them keeps its own copy of this logic. Needs bash 3.2 and git; nothing else (the settings step also needs python3).
#
# A clone is "unchanged" only when ALL hold: it is a git copy; its HEAD is a commit some kit pinned (so no commit of the owner's sits on
# top); its origin is the Chronos repository the old kits cloned; and git shows nothing but Python cache files (and .DS_Store): no edited
# file, no new file (listed, ignored or hidden with skip-worktree / assume-unchanged). Anything else is "changed": the clone is never
# moved, by any path, and the owner is told once (the card that moves it comes later). A git call that FAILS (git missing, git data that
# will not read) is "unknown", not "changed": nothing is moved, the owner is told each time that it could not be checked, and the
# told-once record is not used up.
#
# Nothing of the owner's lives in the clone: config, jobs, prompts, run history, state and job memory are under ~/.config/chronos and
# ~/.chronos (and the config's memory_dir). Moving means pointing the tick, the agent hook and the record at apps/chronos. A setting that
# names a file inside the clone (config.json's notify, a job's command) is pointed at the identical shipped file when there is one
# (old-clone-repoint.py); any other is left, and the owner is told to keep the old copy for now.
#
# Test seams (CHRONOS_TEST_MODE=1 only): TALOS_OLD_CLONE_PINS (more pinned commits), CHRONOS_OLD_CLONE_SETTLE_S (the pause after a hold).
# CHRONOS_OLD_CLONE_UNSEEN=1 (any mode): the caller's output reaches no person (the Mac auto-update writes it to a log), so nothing is
# recorded as "told".

# v2.0.0 pinned the first, mac-v0.1.0 through mac-v0.1.9 the second (kit/install.sh at those tags, CHRONOS_PINNED_REF)
CHRONOS_OLD_CLONE_PINS="3cf20fc191d39f8247d4a740d6c663dc25136c2a 48846b3e2f3383385f47c46539c17bee5c351e7a"
CHRONOS_OLD_CLONE_ORIGIN="https://github.com/treynortetik-creator/chronos"
CHRONOS_OLD_CLONE_ORIGIN_SSH="git"'@'"github.com:treynortetik-creator/chronos"   # (written in pieces: the personal-data check reads a bare user@host as an email address)

chronos_old_clone_dir() { printf '%s\n' "${TALOS_VENDOR_DIR:-$HOME/.local/share/talos}/chronos"; }

# chronos_old_clone_state DIR: prints "none" (no such folder: nothing to protect), "unchanged", "changed: <what the owner changed>" or
# "unknown: <why git could not tell>".
chronos_old_clone_state() {
  local d="$1" pins p head origin st lv n_edit=0 n_new=0 n_commits parts="" pinned=0 l rel
  [ -d "$d" ] || { echo none; return 0; }
  # a Mac without Apple's developer tools: /usr/bin/git only opens an install window (`xcode-select -p` never does)
  if [ "$(command -v git)" -ef /usr/bin/git ] && [ "$(uname)" = Darwin ] && ! xcode-select -p >/dev/null 2>&1; then echo "unknown: git was not found"; return 0; fi
  command -v git >/dev/null 2>&1 || { echo "unknown: git was not found"; return 0; }
  [ -e "$d/.git" ] || { echo "changed: it is not a git copy of the scheduler"; return 0; }
  head="$(git -C "$d" rev-parse HEAD 2>/dev/null)" || { echo "unknown: its git data could not be read"; return 0; }
  pins="$CHRONOS_OLD_CLONE_PINS"
  if [ "${CHRONOS_TEST_MODE:-}" = 1 ]; then pins="$pins ${TALOS_OLD_CLONE_PINS:-}"; fi
  for p in $pins; do [ "$p" != "$head" ] || pinned=1; done
  # the origin as written in the clone's own config: `git remote get-url` would apply the owner's insteadOf rules and make a pristine clone look changed
  origin="$(git -C "$d" config --get remote.origin.url 2>/dev/null)" || origin=""
  origin="${origin%/}"; origin="${origin%.git}"; origin="${origin%/}"
  st="$(git -C "$d" status --porcelain --ignored -unormal 2>/dev/null)" || { echo "unknown: its git status could not be read"; return 0; }
  lv="$(git -C "$d" ls-files -v 2>/dev/null)" || { echo "unknown: its git file list could not be read"; return 0; }
  while IFS= read -r l; do
    [ -n "$l" ] || continue
    case "$l" in
      "?? "*__pycache__/|"?? "*__pycache__/*|"!! "*__pycache__/|"!! "*__pycache__/*)
        # Python's cache (listed or ignored) only when nothing but .pyc files is in it
        rel="${l#?? }"
        if [ -d "$d/$rel" ] && [ -n "$(find "$d/$rel" -type f ! -name '*.pyc' 2>/dev/null | head -n 1)" ]; then n_new=$((n_new + 1)); fi
        continue ;;
      "?? "*.pyc) continue ;;
      "!! "*.pyc|"!! .DS_Store"|"!! "*/.DS_Store) continue ;;
      "??"*|"!!"*) n_new=$((n_new + 1)) ;;
      *) n_edit=$((n_edit + 1)) ;;
    esac
  done <<EOT
$st
EOT
  # files hidden from `git status` on purpose (skip-worktree, assume-unchanged) count as edits
  while IFS= read -r l; do
    case "$l" in [[:lower:]S]" "*) n_edit=$((n_edit + 1)) ;; esac
  done <<EOT
$lv
EOT
  case "$origin" in "$CHRONOS_OLD_CLONE_ORIGIN"|"$CHRONOS_OLD_CLONE_ORIGIN_SSH") ;; *) parts="points at another repository" ;; esac
  if [ "$pinned" != 1 ]; then
    n_commits="$(git -C "$d" rev-list --count HEAD --not --remotes 2>/dev/null || echo 0)"
    if [ "${n_commits:-0}" -gt 0 ] 2>/dev/null; then
      if [ "$n_commits" = 1 ]; then p="1 commit of your own"; else p="$n_commits commits of your own"; fi
    else p="it is at a different version than the one Talos installed"; fi
    parts="${parts:+$parts, }$p"
  fi
  if [ "$n_edit" = 1 ]; then parts="${parts:+$parts, }1 file edited"; elif [ "$n_edit" -gt 1 ]; then parts="${parts:+$parts, }$n_edit files edited"; fi
  if [ "$n_new" = 1 ]; then parts="${parts:+$parts, }1 new file"; elif [ "$n_new" -gt 1 ]; then parts="${parts:+$parts, }$n_new new files"; fi
  if [ -z "$parts" ]; then echo unchanged; else echo "changed: $parts"; fi
}

# The words for a changed clone (what the owner is told, once) and the one-time record that they were said.
chronos_old_clone_changed_words() {
  printf "This machine runs its own changed copy of the scheduler, so it won't get scheduler fixes until it moves. You changed: %s.\n" "$1"
}
# The words when git could not tell (said every time: it is not news that the owner changed anything, and not recorded).
chronos_old_clone_unknown_words() {
  printf 'Talos could not check the old copy of the scheduler (%s), so it was left as it is; it will check again next time.\n' "$1"
}
chronos_old_clone_told_path() { printf '%s\n' "${XDG_CONFIG_HOME:-$HOME/.config}/talos/chronos-old-clone-told"; }
# chronos_old_clone_told_once SUMMARY: returns 0 when the owner should be told now (and records the summary), 1 when this very summary was
# told already; a different summary is news again. A record that is a folder or cannot be read counts as "not told" (and is said each time
# rather than never). With CHRONOS_OLD_CLONE_UNSEEN=1 (output nobody sees) it returns 0 and records nothing.
chronos_old_clone_told_once() {
  local f prev
  [ "${CHRONOS_OLD_CLONE_UNSEEN:-}" != 1 ] || return 0
  f="$(chronos_old_clone_told_path)"
  if [ -f "$f" ] && prev="$(cat "$f" 2>/dev/null)" && [ "$prev" = "$1" ]; then return 1; fi
  { mkdir -p "$(dirname "$f")" && printf '%s\n' "$1" > "$f"; } 2>/dev/null || true
  return 0
}
# chronos_old_clone_settings_use DIR CFG: 0 when the chronos config or its jobs.json still names a file inside the old clone DIR, spelled
# in full, as ~/... or as $HOME/... (a plain text match: a path that merely CONTAINS the clone's path counts too, which only ever keeps the
# old copy longer)
chronos_old_clone_settings_use() {
  grep -qF -e "$1/" -e "~${1#"$HOME"}/" -e "\$HOME${1#"$HOME"}/" "$2" "$(dirname "$2")/jobs.json" 2>/dev/null
}
# the owner line for a move that happened (and the "said once" record goes: a later change is news again). When a setting still uses a
# file in the old clone (one that could not be pointed at the shipped copy), the old copy must stay and the line says so.
chronos_old_clone_owner_line() {
  local cfg="${1:-${CHRONOS_CONFIG:-$HOME/.config/chronos/config.json}}"
  rm -f "$(chronos_old_clone_told_path)" 2>/dev/null || true
  if chronos_old_clone_settings_use "$(chronos_old_clone_dir)" "$cfg"; then
    echo "Your scheduler now runs from the copy that comes with Talos. Keep the old copy for now: your scheduler settings still use a file in it."
  else
    echo "Your scheduler now runs from the copy that comes with Talos. The old copy is no longer used and can be deleted."
  fi
}
# chronos_old_clone_settings_repoint SRC PY CFG TARGET: part of the guarded move (hold taken, no job running, the installer done, before
# the agent hook and the record): settings that name a file in the old clone are pointed at the identical file (compared with SRC, the
# checkout's apps/chronos) in TARGET, the folder the scheduler now RUNS from (SRC itself, or ~/.local/share/chronos where a Mac keeps a
# copy of a Desktop, Documents or Downloads checkout). old-clone-repoint.py: backup, atomic write.
# Returns 0 (done, or nothing to do) or 1 (could not; every file is back as it was; CHRONOS_OLD_CLONE_REPOINT_ERR says why).
chronos_old_clone_settings_repoint() {
  local src="$1" py="$2" cfg="$3" target="${4:-$1}" msg
  [ -f "$src/old-clone-repoint.py" ] || return 0
  msg="$("$py" "$src/old-clone-repoint.py" "$(chronos_old_clone_dir)" "$src" "$target" "$cfg" "$(dirname "$cfg")/jobs.json" 2>&1)" || { CHRONOS_OLD_CLONE_REPOINT_ERR="$msg"; return 1; }
  return 0
}

# chronos_old_clone_guard SRC PY: the check and the guard for a move, with the NEW Chronos (SRC = its apps/chronos folder, PY = python3).
# Returns 0 = go: the clone is unchanged, new starts are held (CHRONOS_OLD_CLONE_HELD = HELD, made here, or ALREADY, the owner's own
#   pause, which is never lifted) and no job is running. The caller moves, then calls chronos_old_clone_release.
# 10 = changed (CHRONOS_OLD_CLONE_SUMMARY); 11 = a job is running (CHRONOS_OLD_CLONE_BUSY); 12 = could not tell whether a job runs;
# 13 = git could not check the clone (CHRONOS_OLD_CLONE_UNKNOWN = why); 1 = no clone folder.
# Nothing is held on 10, 11, 12, 13 and 1. A caller that returns 0 MUST lift the hold on every way out (an EXIT/INT/TERM trap that calls
# chronos_old_clone_release): the OLD clone's tick has no stale-hold rule, so a hold nobody lifts keeps the scheduler paused. (The new
# Chronos's tick lifts an hour-old hold, and refresh-live.sh lifts a stale one at its start, but neither is a plan.)
chronos_old_clone_guard() {
  local src="$1" py="$2" st h b settle=2
  CHRONOS_OLD_CLONE_HELD=""; CHRONOS_OLD_CLONE_SUMMARY=""; CHRONOS_OLD_CLONE_BUSY=""; CHRONOS_OLD_CLONE_UNKNOWN=""
  st="$(chronos_old_clone_state "$(chronos_old_clone_dir)")"
  case "$st" in
    none) return 1 ;;
    unchanged) ;;
    unknown:*) CHRONOS_OLD_CLONE_UNKNOWN="${st#unknown: }"; return 13 ;;
    *) CHRONOS_OLD_CLONE_SUMMARY="${st#changed: }"; return 10 ;;
  esac
  { [ -n "$py" ] && [ -f "$src/bin/chronos" ] && [ -f "$src/bin/chronos-deadline.sh" ]; } || return 12
  # shellcheck disable=SC1091
  . "$src/bin/chronos-deadline.sh"
  h="$(ch_step 20 hold "$py" "$src/bin/chronos" hold 2>/dev/null)" || return 12
  case "$h" in HELD|ALREADY) CHRONOS_OLD_CLONE_HELD="$h" ;; *) return 12 ;; esac
  if [ "${CHRONOS_TEST_MODE:-}" = 1 ]; then settle="${CHRONOS_OLD_CLONE_SETTLE_S:-2}"; fi
  sleep "$settle"
  if ! b="$(ch_step 20 busy "$py" "$src/bin/chronos" busy 2>/dev/null)"; then chronos_old_clone_release "$src" "$py"; return 12; fi
  if [ -n "$b" ]; then CHRONOS_OLD_CLONE_BUSY="$(printf '%s' "$b" | tr '\n' ' ')"; chronos_old_clone_release "$src" "$py"; return 11; fi
  return 0
}
# lifts the hold this caller made (an owner's own pause, ALREADY, stays)
chronos_old_clone_release() {
  if [ "${CHRONOS_OLD_CLONE_HELD:-}" = HELD ]; then ch_step 20 unhold "$2" "$1/bin/chronos" unhold >/dev/null 2>&1 || true; fi
  CHRONOS_OLD_CLONE_HELD=""
  return 0
}
