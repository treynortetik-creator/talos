#!/usr/bin/env bash
# The Windows-folder part of talos-wsl.sh (protect-add, folder-add, folder-remove, folder-list and what they share), kept in
# its own file so talos-wsl.sh stays under the size budget. It is sourced, never run: talos-wsl.sh loads it from its own
# folder (/opt/talos-wsl on a distro) and supplies die, lower, owner_ids, mounted_at and the R, MOUNT and UMOUNT settings.
# install.ps1 puts it next to talos-wsl.sh.

# ---- Windows folders -------------------------------------------------------------------------------------------------

# 'C:\Users\x\' -> 'C:\Users\x' (backslashes, the drive upper case, no trailing backslash or stray quote); refuses what is
# not a plain drive path: relative, UNC, device paths, `.` and `..`, a doubled separator.
normalize() {
  local p="${1//\//\\}"
  # a quoted argument that ended in a backslash ("C:\x\") arrives as C:\x" from Windows: the quote is not a name
  while [[ "$p" == *'"' ]]; do p="${p%?}"; done
  case "$p" in
  \\\\*) die "not shared: a network or device path ($1); use a folder on a local drive" ;;
  esac
  [[ "$p" =~ ^[A-Za-z]:(\\|$) ]] || die "not shared: not a full Windows path with a drive letter ($1)"
  case "\\$p\\" in
  *\\..\\* | *\\.\\*) die "not shared: the path climbs with . or .. ($1)" ;;
  esac
  while [ "${#p}" -gt 3 ] && [ "${p: -1}" = '\' ]; do p="${p%\\}"; done
  case "${p:2}" in
  *\\\\*) die "not shared: a doubled separator in the path ($1)" ;;
  esac
  # the drive letter upper case with tr: GNU sed's \U is not in BSD sed (macOS wrote "UC:/...")
  printf '%s%s' "$(printf '%s' "${p:0:1}" | tr '[:lower:]' '[:upper:]')" "${p:1}"
}

# The folders no thread gets, whatever the case or the way they are written. add-folder.ps1 resolves the real, long path
# first (no 8.3 name, no link in any part); these hold for what reaches the distro anyway.
refuse_system() {
  local low comp dos_name='^[^.[:space:]]{1,8}(\.[^.[:space:]]{1,3})?$'
  low="$(lower "$1")"
  [[ "$low" =~ ^[a-z]:\\?$ ]] && die "not shared: a whole drive ($1)"
  IFS='\' read -r -a parts <<<"${low:3}"
  for comp in "${parts[@]}"; do
    [[ "$comp" =~ $dos_name && "$comp" =~ ~[0-9] ]] && die "not shared: a short 8.3 name ($comp); give the folder's full name ($1)"
    [[ "$comp" =~ [.\ ]$ ]] && die "not shared: a name that ends in a dot or a space ($comp), which Windows ignores ($1)"
    case "$comp" in
    appdata | 'application data' | 'local settings' | 'all users' | .ssh | .aws | .gnupg | .azure | .kube | .docker | .config)
      die "not shared: $comp holds programs' own data, keys or secrets ($1)" ;;
    esac
  done
  [[ "$low" =~ ^[a-z]:\\(windows|windows\.old|programdata|program\ files|program\ files\ \(x86\)|\$recycle\.bin|system\ volume\ information|recovery|boot|documents\ and\ settings)(\\|$) ]] &&
    die "not shared: a system folder ($1)"
  [[ "$low" =~ ^[a-z]:\\users$ ]] && die "not shared: every user's profile ($1)"
  [[ "$low" =~ ^[a-z]:\\users\\[^\\]+$ ]] && die "not shared: a whole profile; pick a folder inside it ($1)"
  return 0
}

protected_file() { printf '%s' "$R/etc/talos-wsl/protected"; }

# Talos's own files on the Windows side (the clone, %LOCALAPPDATA%\Talos): a share must not be one, hold one, or sit inside
# one, or the agent could rewrite what Windows runs as the owner.
# overlaps <a> <b>: two folded Windows paths where one is the other or holds it
overlaps() { [ "$1" = "$2" ] || [[ "$1" == "$2\\"* ]] || [[ "$2" == "$1\\"* ]]; }

refuse_protected() {
  local low p f
  low="$(lower "$1")"
  f="$(protected_file)"
  [ -f "$f" ] || return 0
  while IFS= read -r p; do
    [ -n "$p" ] || continue
    overlaps "$low" "$p" && die "not shared: it is, holds or sits inside Talos's own files ($p)"
  done <"$f"
  return 0
}

# A protected folder is also taken out of any share already there (R2-5): an install over an older one, where the clone
# was shared before protection existed, leaves no share of it behind. A share in use cannot be unmounted (R3-1): its fstab
# line goes all the same, so it is not mounted again, it is said to be still mounted, and the exit is 3, "restart the
# distro": install.ps1 restarts it next, and until then `isolation` refuses (a protected share still mounted).
protect_add() {
  [ $# -eq 1 ] || die "usage: protect-add 'C:\\Folder'"
  local win low f at src rc=0
  win="$(normalize "$1")"
  low="$(lower "$win")"
  f="$(protected_file)"
  mkdir -p "$(dirname "$f")"
  touch "$f"
  if grep -qxF "$low" "$f"; then
    echo "already protected: $win"
  else
    printf '%s\n' "$low" >>"$f"
    echo "protected: $win"
  fi
  while IFS=$'\t' read -r at src; do
    overlaps "$low" "$(lower "$src")" || continue
    if unshare_at "$at"; then
      drop_line "$at"
      echo "it was shared at $at; no longer"
    else
      drop_line "$at"
      echo "it was shared at $at and is in use, so it stays mounted until the distro restarts; it is not shared again after"
      rc=3
    fi
  done < <(folder_list)
  return "$rc"
}

# the fstab source: forward slashes, spaces and tabs escaped as fstab wants
fstab_source() {
  local s="${1//\\//}"
  s="${s// /\\040}"
  printf '%s' "${s//$'\t'/\\011}"
}
# the other way, for folder-list
windows_path() {
  local s="${1//\\040/ }"
  s="${s//\\011/$'\t'}"
  printf '%s' "${s//\//\\}"
}

folder_name() {
  local base="${1##*\\}" n
  n="$(lower "$base" | sed -E 's/[^a-z0-9]+/-/g; s/^-+//; s/-+$//')"
  n="${n:-folder}"
  # a file name is at most 255 bytes; the name is ASCII here, so that is 255 characters
  printf '%s' "${n:0:255}"
}

fstab_file() { printf '%s' "$R/etc/fstab"; }
mode_word() { if [ "$1" = ro ]; then echo read-only; else echo read-write; fi; }

# A share that holds, or sits inside, one already shared in the other mode is refused, naming it (R3-4): a read-write share
# of a parent makes a read-only child writable through it, and a read-only share inside a read-write one is writable anyway.
refuse_mixed_overlap() {
  local low mode="$2" at src opts
  low="$(lower "$1")"
  while IFS=$'\t' read -r at src opts; do
    [ "${opts%%,*}" = "$mode" ] && continue
    # the share itself, when it is the one changing mode, is not in its own way
    [ "$(lower "$src")" = "$low" ] && continue
    overlaps "$low" "$(lower "$src")" || continue
    if [ "$mode" = rw ]; then
      die "not shared: $src is shared read-only at $at, and a read-write share here would make it writable; share this read-only too, or remove that one first"
    else
      die "not shared read-only: $src is shared read-write at $at, so this would be writable through it anyway; share it read-write, or make that one read-only first"
    fi
  done < <(awk '$3 == "drvfs" && $2 ~ /^\/mnt\/win\// { print $2 "\t" $1 "\t" $4 }' "$(fstab_file)" | while IFS=$'\t' read -r at src opts; do
    printf '%s\t%s\t%s\n' "$at" "$(windows_path "$src")" "$opts"
  done)
}

# Unmounted (not lazily: a share in use is not left writable behind its own removal), or already not mounted. A share whose
# folder was deleted on Windows fails to mount at boot (nofail), so "not mounted" is not an error.
unshare_at() {
  "$UMOUNT" "$R$1" 2>/dev/null && return 0
  [ -f "$R/proc/mounts" ] && ! mounted_at "$1"
}
drop_line() {
  local f
  f="$(fstab_file)"
  awk -v m="$1" '!($3 == "drvfs" && $2 == m)' "$f" >"$f.talos-tmp"
  mv "$f.talos-tmp" "$f"
  rmdir "$R$1" 2>/dev/null || true
}

# change_mode <win> <at> <old opts> <new mode>: a share already there, mounted again read-only or read-write, and its fstab
# line to match. The unmount is not lazy: a folder the thread has a file open in is refused, not left writable behind a
# read-only mount point. Nothing changes unless the new mount is up.
change_mode() {
  local win="$1" at="$2" old="$3" mode="$4" new f
  new="$mode,${old#*,}"
  f="$(fstab_file)"
  "$UMOUNT" "$R$at" ||
    die "could not unmount $win (a file in it may be open in the distro), so it stays $(mode_word "${old%%,*}"); close what uses it and try again"
  if ! "$MOUNT" -t drvfs -o "$new" "$win" "$R$at"; then
    # the old mode back; if that fails too, say so (R3-6): it is not mounted now, and fstab still has the old line
    "$MOUNT" -t drvfs -o "$old" "$win" "$R$at" ||
      die "could not mount $win $(mode_word "$mode"), nor $(mode_word "${old%%,*}") again: it is not mounted now; fstab still shares it $(mode_word "${old%%,*}"), so it comes back so when the distro restarts"
    die "could not mount $win $(mode_word "$mode"); it is mounted $(mode_word "${old%%,*}") again, as before"
  fi
  TALOS_AT="$at" TALOS_NEW="$new" awk 'BEGIN { OFS = " " } $3 == "drvfs" && $2 == ENVIRON["TALOS_AT"] { $4 = ENVIRON["TALOS_NEW"] } { print }' "$f" >"$f.talos-tmp"
  mv "$f.talos-tmp" "$f"
  echo "shared $win ($(mode_word "$mode")), was $(mode_word "${old%%,*}")"
  echo "$at"
}

# One share change at a time (#1195): folder-add, folder-remove and protect-add read fstab, choose a mount point, mount and
# write the fstab line, and two at once could pick the same /mnt/win/<name> for different folders. mkdir is atomic, so the
# folder $R/run/talos-wsl/folders.lock is the lock and its pid file says who holds it. It is under /run, a tmpfs cleared at
# every distro start, so a pid left by an earlier boot never keeps it held. There is no waiting: a second change while one
# is running is refused, saying so, and the owner tries again. A lock whose holder is gone is taken over, and so is one with
# no pid once it is a few seconds old (its holder was killed between the mkdir and the pid write). A takeover renames the
# lock aside first, so only one taker gets it, and removes only what it renamed. The lock is released when the script ends,
# whatever the way, and only while its pid file still holds this script's pid.
FOLDER_LOCK_HELD=
release_folder_lock() {
  [ -n "$FOLDER_LOCK_HELD" ] || return 0
  if [ "$(cat "$FOLDER_LOCK_HELD/pid" 2>/dev/null || true)" = "$$" ]; then
    rm -f "$FOLDER_LOCK_HELD/pid"
    rmdir "$FOLDER_LOCK_HELD" 2>/dev/null || true
  fi
  FOLDER_LOCK_HELD=
}
with_folder_lock() {
  local dir="$R/run/talos-wsl" lock holder tries stale made now
  lock="$dir/folders.lock"
  mkdir -p "$dir"
  for tries in 1 2; do
    if mkdir "$lock" 2>/dev/null; then
      FOLDER_LOCK_HELD="$lock"
      trap release_folder_lock EXIT
      printf '%s\n' "$$" >"$lock/pid"
      "$@"
      return
    fi
    holder="$(cat "$lock/pid" 2>/dev/null || true)"
    case "$holder" in
    '' | *[!0-9]*)
      # no pid yet, or not a pid: a holder in the middle of starting is younger than a few seconds; a lock gone meanwhile is retried
      made="$(mtime "$lock" 2>/dev/null || true)"
      [ -n "$made" ] || continue
      now="$(date +%s)"
      [ $((now - made)) -ge 5 ] || die "another folder change is in progress; try again in a moment"
      ;;
    *)
      if kill -0 "$holder" 2>/dev/null; then
        die "another folder change is in progress; try again in a moment"
      fi
      ;;
    esac
    stale="$lock.stale.$$"
    mv "$lock" "$stale" 2>/dev/null || continue
    if [ "$(cat "$stale/pid" 2>/dev/null || true)" != "$holder" ]; then
      # a new holder got in between the look and the rename: give its lock back
      mv "$stale" "$lock" 2>/dev/null || true
      die "another folder change is in progress; try again in a moment"
    fi
    rm -f "$stale/pid"
    rmdir "$stale" 2>/dev/null || true
  done
  die "another folder change is in progress; try again in a moment"
}

folder_add() {
  local mode=rw
  if [ "${1:-}" = --read-only ]; then
    mode=ro
    shift
  fi
  [ $# -eq 1 ] || die "usage: folder-add [--read-only] 'C:\\Some\\Folder'"
  owner_ids
  local win src f name base i=2 existing opts at last suffix
  win="$(normalize "$1")"
  refuse_system "$win"
  refuse_protected "$win"
  src="$(fstab_source "$win")"
  f="$(fstab_file)"
  touch "$f"
  # Pass the source through ENVIRON because awk -v interprets the fstab escapes.
  existing="$(TALOS_SRC="$src" awk '$3 == "drvfs" && $2 ~ /^\/mnt\/win\/[a-z0-9-]+$/ &&
    tolower($1) == tolower(ENVIRON["TALOS_SRC"]) { print $2 " " $4; exit }' "$f")"
  if [ -n "$existing" ]; then
    at="${existing%% *}"
    opts="${existing#* }"
    if [ "${opts%%,*}" = "$mode" ]; then
      # recorded in fstab but not in the live mount table (a failed boot mount, a manual unmount): mount it again, with the
      # saved options, and never say "shared" if that fails (#826)
      if [ -f "$R/proc/mounts" ] && ! mounted_at "$at"; then
        mkdir -p "$R$at"
        "$MOUNT" -t drvfs -o "$opts" "$win" "$R$at" ||
          die "could not mount $win again at $at (is it there, and a folder?); it is still recorded but not mounted"
        printf 'mounted %s again (%s)\n%s\n' "$win" "$(mode_word "$mode")" "$at"
        return
      fi
      echo "already shared ($(mode_word "$mode"))"
      echo "$at"
      return
    fi
    # a mode change is a share in the new mode: the same overlap rule first (R4-3)
    refuse_mixed_overlap "$win" "$mode"
    change_mode "$win" "$at" "$opts" "$mode"
    return
  fi
  refuse_mixed_overlap "$win" "$mode"
  base="$(folder_name "$win")"
  name="$base"
  while awk -v m="/mnt/win/$name" '$2 == m { found = 1 } END { exit !found }' "$f"; do
    # the base is cut to leave room for the number, so the name stays within 255 bytes and the same folders always get the
    # same names (a second 254-character name is its first 253 characters and -2)
    suffix="-$i"
    name="${base:0:$((255 - ${#suffix}))}$suffix"
    i=$((i + 1))
  done
  at="/mnt/win/$name"
  # nofail: a folder deleted on Windows must not stop WSL from starting the supervisor's user session.
  opts="$mode,metadata,nofail,uid=$OWN_UID,gid=$OWN_GID,umask=022,fmask=011"
  # mounted first: fstab gets the line only for a folder that mounts, so a bad one is never left for every start to trip on
  mkdir -p "$R$at"
  if ! "$MOUNT" -t drvfs -o "$opts" "$win" "$R$at"; then
    rmdir "$R$at" 2>/dev/null || true
    die "could not mount $win (is it there, and a folder?); nothing was changed"
  fi
  # Command substitution removes a final newline. Add a separator only if fstab ends in another byte.
  if ! { cp -p "$f" "$f.talos-tmp" && last="$(tail -c 1 "$f.talos-tmp")" &&
    printf '%s%s\n' "${last:+$'\n'}" "$src $at drvfs $opts 0 0" >>"$f.talos-tmp" && mv "$f.talos-tmp" "$f"; }; then
    rm -f "$f.talos-tmp" || true
    "$UMOUNT" "$R$at" 2>/dev/null ||
      die "could not record the share in fstab or unmount $at; it may still be mounted"
    rmdir "$R$at" 2>/dev/null || true
    die "could not record the share in fstab; it was unmounted again"
  fi
  printf 'shared %s (%s)\n%s\n' "$win" "$(mode_word "$mode")" "$at"
}

folder_remove() {
  [ $# -eq 1 ] || die "usage: folder-remove /mnt/win/<name>"
  local at="$1" f
  [[ "$at" =~ ^/mnt/win/[a-z0-9-]+$ ]] || die "not a shared Windows folder: $at"
  f="$(fstab_file)"
  [ -f "$f" ] && awk -v m="$at" '$3 == "drvfs" && $2 == m { found = 1 } END { exit !found }' "$f" ||
    die "no Windows folder is shared at $at"
  # a share that cannot be unmounted stays shared, fstab line and all, and says so (R3-1): never "no longer shared" while it
  # is still live and writable
  unshare_at "$at" ||
    die "$at is in use in the distro (a file in it may be open), so it stays shared; close what uses it and try again, or restart the distro"
  drop_line "$at"
  echo "no longer shared: $at"
}

folder_list() {
  local f
  f="$(fstab_file)"
  [ -f "$f" ] || return 0
  awk '$3 == "drvfs" && $2 ~ /^\/mnt\/win\// { print $2 "\t" $1 }' "$f" | while IFS=$'\t' read -r at src; do
    printf '%s\t%s\n' "$at" "$(windows_path "$src")"
  done
}
