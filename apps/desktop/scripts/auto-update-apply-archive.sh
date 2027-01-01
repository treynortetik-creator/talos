# The archive route of auto-update-apply.sh (no git anywhere in it), in a file of its own to keep both under the size limit. Sourced by that
# script, never run: it uses its variables, tools, result() and say(). The app copies both files side by side. docs/auto-update-apply.md.

# ---- the archive checkout: no git on any of this ----
NEXT="$CHECKOUT.next" PREV="$CHECKOUT.previous" FAILED="$CHECKOUT.failed.$$"
# The packages whose own install scripts may run in an archive checkout: package.json's pnpm.onlyBuiltDependencies (a test keeps them equal).
ARCHIVE_BUILD_ALLOW="better-sqlite3 esbuild"
# pnpm must not run a .pnpmfile.cjs of the tree (it is code, and runs even with --ignore-scripts), fetch another pnpm for a packageManager pin, or
# read ~/.npmrc (agent-writable: store-dir, script settings) or the global npmrc (userconfig and globalconfig are /dev/null).
PNPM_SAFE=(--config.ignore-pnpmfile=true --config.manage-package-manager-versions=false --config.userconfig=/dev/null --config.globalconfig=/dev/null)
# Caps on what an archive may unpack to (the environment may only LOWER them: a test does).
MAX_BYTES=2147483648 MAX_ENTRIES=200000
[[ "${TALOS_APPLY_MAX_BYTES:-}" =~ ^[0-9]{1,18}$ ]] && [ "$TALOS_APPLY_MAX_BYTES" -lt "$MAX_BYTES" ] && MAX_BYTES="$TALOS_APPLY_MAX_BYTES"
[[ "${TALOS_APPLY_MAX_ENTRIES:-}" =~ ^[0-9]{1,18}$ ]] && [ "$TALOS_APPLY_MAX_ENTRIES" -lt "$MAX_ENTRIES" ] && MAX_ENTRIES="$TALOS_APPLY_MAX_ENTRIES"
# The hash tool is chosen the same way every time: shasum -a 256 when the system folders have a shasum (macOS: /usr/bin/shasum; macOS 14+ also has a
# /sbin/sha256sum, which is not preferred), else sha256sum. Both print "<hex>  <name>" ("<hex> *<name>" in binary mode); only the hex is used.
set_sha256() { if [ -x "$SHASUM" ]; then SHA256=("$SHASUM" -a 256); else SHA256=("$SHA256SUM"); fi; }
sha256_of() { set_sha256; "${SHA256[@]}" "$1" | "$AWK" '{print $1}'; }
sha256_stdin() { set_sha256; "${SHA256[@]}" | "$AWK" '{print $1}'; }
# Remove a folder, never through a link (a link is not removed, nor followed: the caller refuses it first); read-only folders first made writable.
rm_tree() {
  [ -L "$1" ] && return 1
  [ -e "$1" ] || return 0
  [ -d "$1" ] && "$CHMOD" -R u+rwX "$1" 2>/dev/null
  "$RM" -rf -- "$1"
}
# The digest of a tree: sha256 over the sorted lines "d <path>" (a folder), "f <path> <sha256>" (a file), "m <path> <mode>" (the mode of
# each file and folder) and "o <path> <type> <target>" (anything else: a symlink "l" with its target, a fifo "p", a socket "s", a device
# "c" or "b"), for EVERY entry, node_modules included (prepare takes it after the packages are installed; the swap takes it again). The
# stamp is IN it. find does not follow links (no -L). A path with a line break in it makes the digest fail (no forged lines).
# Prepare prints it (tree_sha256) and the swap recomputes it on DIR.next before any rename: a tree changed in between does not go in.
tree_digest() {
  ( cd "$1" || exit 1
    export LC_ALL=C
    set_sha256
    unset QUOTING_STYLE   # (GNU stat's %N follows it)
    bad="$("$FIND" . \( -name $'*\n*' -o -lname $'*\n*' \) -print -quit)" && [ -z "$bad" ] || exit 1
    {
      "$FIND" . -type d -print | "$SED" 's/^/d /' || exit 1
      "$FIND" . -type f -exec "${SHA256[@]}" {} + | "$SED" -E 's/^([0-9a-f]{64}) [ *](.*)$/f \2 \1/' || exit 1
      if "$STAT" -c %a . >/dev/null 2>&1; then
        "$FIND" . \( -type f -o -type d \) -exec "$STAT" -c 'm %n %a' {} + || exit 1
        "$FIND" . -type l -exec "$STAT" -c 'o %n l %N' {} +
      else
        "$FIND" . \( -type f -o -type d \) -exec "$STAT" -f 'm %N %Lp' {} + || exit 1
        "$FIND" . -type l -exec "$STAT" -f 'o %N l %Y' {} +
      fi || exit 1
      "$FIND" . \( -type p -exec "$PRINTF" 'o %s p\n' {} + \) -o \( -type s -exec "$PRINTF" 'o %s s\n' {} + \) \
        -o \( -type c -exec "$PRINTF" 'o %s c\n' {} + \) -o \( -type b -exec "$PRINTF" 'o %s b\n' {} + \)
    } | "$SORT" | sha256_stdin )
}
# A hint for the press only. mtree walks physically, escaping names and link targets. Even a hit still needs the full byte digest
# in archive_move_in, before any rename. No mtree or unsupported fields: use the full digest both times.
tree_stamp() {
  LC_ALL=C /usr/sbin/mtree -c -n -k type,mode,uid,gid,nlink,flags,size,time,ctime,inode,link -p "$1" | sha256_stdin
}
prepared_tree_matches() {
  local seen
  if [[ "$TREE_STAMP" =~ ^[0-9a-f]{64}$ ]] && seen="$(tree_stamp "$NEXT")" && [ "$seen" = "$TREE_STAMP" ]; then return 0; fi
  seen="$(tree_digest "$NEXT")" && [ "$seen" = "$TREE" ]
}
# Says why (and returns 0) when the tarball must not be unpacked: judged from its listing, before anything is written. The names come from
# `tar -tzf` (one per line) and the entry types from `tar -tzvf` (only each line's first letter is read); the two lists must have as
# many lines (a name with a line break would not). The repo has no link of any kind, so EVERY symlink and hard link is refused, which
# also leaves nothing for a clever link target (chains, ./ or case variants) to get past.
archive_unsafe() {
  local names verbose why count
  names="$("$MKTEMP" "${TMPDIR:-/tmp}/apply-names.XXXXXX")" || { echo "no temporary file"; return 0; }
  verbose="$names.v"
  if ! "$TAR" -tzf "$1" >"$names" 2>/dev/null || ! "$TAR" -tzvf "$1" >"$verbose" 2>/dev/null; then
    "$RM" -f "$names" "$verbose"; echo "not a readable gzip tar"; return 0
  fi
  count="$("$WC" -l <"$names" | "$TR" -d ' ')"
  if [ "$count" = 0 ] || [ "$count" != "$("$WC" -l <"$verbose" | "$TR" -d ' ')" ]; then
    "$RM" -f "$names" "$verbose"; echo "an empty archive, or a name with a line break in it"; return 0
  fi
  if [ "$count" -gt "$MAX_ENTRIES" ]; then "$RM" -f "$names" "$verbose"; echo "more than $MAX_ENTRIES entries"; return 0; fi
  if why="$("$AWK" '
    function bad(msg) { print msg; exit 1 }
    NR == FNR { nm[NR] = $0; next }
    {
      name = nm[FNR]; t = substr($0, 1, 1)
      if (name == "") bad("an empty name")
      if (substr(name, 1, 1) == "/") bad("an absolute path: " name)
      m = split(name, p, "/")
      for (k = 1; k <= m; k++) {
        if (p[k] == ".." || p[k] == ".") bad("a . or .. component: " name)
        if (p[k] == "" && k < m) bad("an empty component: " name)
      }
      plain = name; gsub(/\\[23][0-7][0-7]/, "", plain)
      if (index(plain, "\\") > 0) bad("a backslash in a name (tar escapes odd names that way): " name)
      if (p[1] == "") bad("outside the single top folder: " name)
      if (top == "") top = p[1]
      if (p[1] != top) bad("outside the single top folder: " name)
      if (m < 2 && t != "d") bad("a file outside the top folder: " name)
      if (t == "l" || t == "h") bad("a link: " name)
      if (t !~ /^[-d]$/) bad("an entry that is not a file or a folder: " name)
    }' "$names" "$verbose")"; then "$RM" -f "$names" "$verbose"; return 1; fi
  "$RM" -f "$names" "$verbose"; echo "$why"; return 0
}
# After unpacking, the same judged from the files themselves (a second look, in case a listing was read wrongly): nothing but files and
# folders, no file with more than one name. 0 (and a reason) when unsafe.
tree_unsafe() {
  local odd
  odd="$("$FIND" "$1" ! -type f ! -type d -print 2>/dev/null | "$HEAD" -n 1)"
  [ -z "$odd" ] || { echo "not a plain file or folder: $odd"; return 0; }
  odd="$("$FIND" "$1" -type f -links +1 -print 2>/dev/null | "$HEAD" -n 1)"
  [ -z "$odd" ] || { echo "a file with more than one name: $odd"; return 0; }
  return 1
}
# The packages of an archive checkout, locked down: the lockfile must match (frozen), no install script runs but the allowlist's, no
# .pnpmfile.cjs loads and no other pnpm is fetched. pnpm: --ignore-scripts for the install (the root `prepare` would run git), then
# `pnpm -r rebuild` of exactly the allowlist (the packages are dependencies of workspace members, not of the root, and -r runs only
# those packages' own scripts, never the root's or a member's). bun: --frozen-lockfile --ignore-scripts, which runs no script of any package,
# and only the bridge's packages (BUN_ONLY in auto-update-apply.sh). For those the release's own lock file comes first, as at the first setup
# (scripts/install-bridge.mjs, frozen and scriptless too): from pnpm-lock.yaml a bun with an empty cache fetches every package's version list
# (63 MB). That is a script of the release, whose sha256 was checked before it was unpacked. The way back needs none: DIR.previous keeps its own node_modules.
archive_deps() {
  ( cd "$NEXT" || exit 1
    umask 022
    export NODE_USE_SYSTEM_CA=1   # as in deps()
    if [ "${TALOS_JS_RUNTIME:-}" = bun ] || [ -z "$PNPM_BIN" ]; then
      [ -n "$BUN_BIN" ] || exit 1   # neither given (or bun wanted and not given): no fallback to a PATH
      if [ -n "$BUN_ONLY" ] && [ -f scripts/install-bridge.mjs ]; then
        "$MKDIR" -p "$SNAPDIR/bridge-home" && HOME="$SNAPDIR/bridge-home" TALOS_NO_HOOKS=1 "$BUN_BIN" --no-env-file scripts/install-bridge.mjs </dev/null && exit 0
        "$RM" -rf -- .talos-packages-*   # what it leaves only when it was killed: the next update would take it for a person's own
      fi
      "$MKDIR" -p "$SNAPDIR/bun-home" && HOME="$SNAPDIR/bun-home" TALOS_NO_HOOKS=1 "$BUN_BIN" install --frozen-lockfile --ignore-scripts $BUN_ONLY </dev/null
    else
      # pnpm is a node script: node is looked for after the system folders, then beside pnpm itself
      PATH="$TOOL_PATH:${PNPM_BIN%/*}"; export PATH
      # pnpm's own global rc (~/.config/pnpm/rc, ~/Library/Preferences/pnpm/rc) is not read: pnpm looks at XDG_CONFIG_HOME first on every
      # platform (its getConfigDir), and here that is an empty folder inside the private one
      "$MKDIR" -p "$SNAPDIR/xdg-config" && XDG_CONFIG_HOME="$SNAPDIR/xdg-config" && export XDG_CONFIG_HOME || exit 1
      TALOS_NO_HOOKS=1 "$PNPM_BIN" install --frozen-lockfile --ignore-scripts "${PNPM_SAFE[@]}" </dev/null || exit 1
      # shellcheck disable=SC2086
      TALOS_NO_HOOKS=1 "$PNPM_BIN" -r rebuild "${PNPM_SAFE[@]}" $ARCHIVE_BUILD_ALLOW </dev/null
    fi )
}
# 0 when DIR holds a valid stamp (a regular file, never a link, in the shape the bridge reads: source-stamp.ts), and says the version
# and commit given (when they are).
stamp_ok() {
  local f="$1/.talos-source.json" line re
  re='^\{"v":1,"tag":"([^"]+)","version":"([^"]+)","gitSha":"([0-9a-f]{40})"\}$'
  [ -f "$f" ] && [ ! -L "$f" ] || return 1
  [ "$("$WC" -c <"$f" | "$TR" -d ' ')" -le 4096 ] || return 1
  line="$("$HEAD" -n 1 "$f")"
  [[ "$line" =~ $re ]] || return 1
  local tag="${BASH_REMATCH[1]}" ver="${BASH_REMATCH[2]}" sha="${BASH_REMATCH[3]}"
  [[ "$ver" =~ $SEMVER_RE ]] || return 1
  [ "$tag" = "$ver" ] || [ "$tag" = "v$ver" ] || [ "$tag" = "mac-v$ver" ] || return 1
  [ -z "$NEWV" ] || [ "$NEWV" = "$ver" ] || return 1
  [ -z "$COMMIT" ] || [ "$COMMIT" = "$sha" ] || return 1
  return 0
}

# Where this update's own notes are (the app's auto-update folder, beside --result): the list of each installed release's files, which
# .previous folder the updater itself made, and the lock that keeps a second run out.
STATE_DIR="$("$DIRNAME" "$RESULT")"
LISTS="$STATE_DIR/code-files" PREV_RECORD="$STATE_DIR/previous-folder" LOCKFILE="$STATE_DIR/apply.lock" MADE="$STATE_DIR/made-folders" NEXT_RECORD="$STATE_DIR/next-folder"
SYNC="$(tool sync)" CMP="$(tool cmp)"
# False only while another run of this script holds the lock. A holder that died (crash, power loss) is taken over; a disk too full to
# write the lock does not stop a run that only renames.
take_lock() {
  local p
  ( set -C; echo "$$" > "$LOCKFILE" ) 2>/dev/null && return 0
  p="$("$HEAD" -n 1 "$LOCKFILE" 2>/dev/null)"
  [ "$p" = "$$" ] && return 0
  if [[ "$p" =~ ^[0-9]+$ ]]; then case "$("$PS" -ww -p "$p" -o command= 2>/dev/null)" in *auto-update-apply.sh*) return 1 ;; esac; fi
  "$RM" -f "$LOCKFILE"
  ( set -C; echo "$$" > "$LOCKFILE" ) 2>/dev/null || [ ! -e "$LOCKFILE" ]
}
inode_of() { "$STAT" -c %i "$1" 2>/dev/null || "$STAT" -f %i "$1" 2>/dev/null; }
# DIR.next is the updater's own only when it is the very folder (by inode) the last prepare made; the app reads the same record (nextIsOurs).
# Anything else of that name is somebody's, whatever is in it: never deleted.
next_ours() {
  local ino
  [ -d "$NEXT" ] && [ ! -L "$NEXT" ] && [ -f "$NEXT_RECORD" ] && [ ! -L "$NEXT_RECORD" ] || return 1
  ino="$("$HEAD" -n 1 "$NEXT_RECORD")"
  [[ "$ino" =~ ^[0-9]+$ ]] && [ "$ino" = "$(inode_of "$NEXT")" ]
}
# The record goes after the folder, so what a cut leaves of it can still be removed.
drop_next() {
  if [ -e "$NEXT" ] || [ -L "$NEXT" ]; then next_ours && rm_tree "$NEXT" || return 1; fi
  "$RM" -f "$NEXT_RECORD"
}
# The release commit a folder says it holds: the stamp of an unpacked release, else the marker a first setup without git leaves.
folder_commit() {
  local f="$1/.talos-source.json" line
  if [ -f "$f" ] && [ ! -L "$f" ]; then
    line="$("$HEAD" -n 1 "$f")"
    [[ "$line" =~ \"gitSha\":\"([0-9a-f]{40})\" ]] && { printf '%s' "${BASH_REMATCH[1]}"; return 0; }
  fi
  f="$1/.talos-commit"
  [ -f "$f" ] && [ ! -L "$f" ] || return 1
  line="$("$HEAD" -n 1 "$f" | "$TR" -d ' \t\r')"
  [[ "$line" =~ ^[0-9a-f]{40}$ ]] && printf '%s' "$line"
}
# Every file of a folder with its sha256, and anything that is neither file nor folder; node_modules is not looked into.
list_files() (
  cd "$1" || exit 1
  export LC_ALL=C
  set_sha256
  {
    "$FIND" . -name node_modules -prune -o -type f -exec "${SHA256[@]}" {} + | "$SED" -E 's/^([0-9a-f]{64}) [ *]\.\/(.*)$/\1 \2/' || exit 1
    "$FIND" . -name node_modules -prune -o ! -type f ! -type d -print | "$SED" 's/^\.\//other /'
  } | "$SORT"
)
# Changes of its own, as the git route means it: a released file edited or gone, or a file that was added and is not one of the things
# Talos, its builds or macOS write themselves (the repo's ignore rules, as far as they reach an installed folder). The list to compare with
# was written when the release was unpacked. 0 unchanged, 1 changed (CLEAN_WHAT names the first few), 2 there is no list for this folder.
local_changes() {
  local sha list now bad
  CLEAN_WHAT=""
  sha="$(folder_commit "$1")" || return 2
  list="$LISTS/$sha"
  [ -f "$list" ] && [ ! -L "$list" ] || return 2
  now="$(list_files "$1")" || { CLEAN_WHAT=unreadable; return 1; }
  bad="$(printf '%s\n' "$now" | LC_ALL=C "$AWK" -v list="$list" '
    function generated(p,   n, c, i, b) {
      n = split(p, c, "/"); b = c[n]
      for (i = 1; i < n; i++) if (c[i] ~ /^(dist|dist-fake|coverage|playwright-report|test-results|\.vite|\.wrangler|__pycache__|\.dev|\.build)$/) return 1
      if (p == ".talos-commit" || p == ".talos-source.json") return 1
      if (p ~ /(^|\/)\.claude-plugin\/types\//) return 1
      if (p ~ /^apps\/chronos\/((state|logs|history|paused-jobs)\/|(config\.json|PAUSED|chronos\.beat|ui-token)$)/) return 1
      return b == ".DS_Store" || b ~ /\.(pyc|tsbuildinfo|sqlite|p8|p12|mobileprovision|env)$/ || b ~ /\.sqlite-/ || b ~ /^\.env(\.|$)/
    }
    BEGIN { while ((getline l < list) > 0) { at = index(l, " "); want[substr(l, at + 1)] = substr(l, 1, at - 1) } }
    { at = index($0, " "); p = substr($0, at + 1)
      if (p in want) { seen[p] = 1; if (want[p] != substr($0, 1, at - 1)) print p }
      else if (!generated(p)) print p }
    END { for (p in want) if (!(p in seen)) print p }
  ')" || { CLEAN_WHAT=unreadable; return 1; }
  [ -n "$bad" ] || return 0
  CLEAN_WHAT="$(printf '%s\n' "$bad" | "$AWK" '{ n++; gsub(/[^ -~]/, "?"); if (n <= 3) w = w (n > 1 ? ", " : "") $0 } END { if (n > 3) w = w " and " n - 3 " more"; print w }')"
  return 1
}
# What a person or a local build keeps in the folder and the git route leaves in place across versions: settings, keys, databases, a local
# relay's built pages. Copied from the old folder into the new one, never over a released file. Safe to run again.
kept_files() {
  ( cd "$1" && "$FIND" . -name node_modules -prune -o -type f -print ) | "$SED" 's/^\.\///' | "$AWK" '
    /^apps\/(web|relay)\/dist\// || /^apps\/chronos\/(config\.json$|state\/)/ { print; next }
    /(^|\/)\.env\.example$/ { next }
    /(^|\/)\.env(\.[^\/]*)?$/ || /\.(env|sqlite|p8|p12|mobileprovision)$/ || /\.sqlite-[^\/]*$/ { print }
  '
}
carry_over() {
  local from="$1" to="$2" rel
  [ -d "$from" ] && [ -d "$to" ] || return 0
  kept_files "$from" | while IFS= read -r rel; do
    [ ! -e "$to/$rel" ] && [ ! -L "$to/$rel" ] || continue
    "$MKDIR" -p "$("$DIRNAME" "$to/$rel")" && "$CP" -p "$from/$rel" "$to/$rel" || exit 1
  done
}
# DIR.previous is the updater's own only when it is the very folder (by inode) a swap recorded before it renamed it. The record's second
# word says what happens to it once the new release is healthy: drop, or keep (there was no list, so changes in it could not be ruled out).
previous_ours() {
  local ino _
  [ -d "$PREV" ] && [ ! -L "$PREV" ] && [ -f "$PREV_RECORD" ] && ! record_broken || return 1
  read -r ino _ < "$PREV_RECORD" && [ "$ino" = "$(inode_of "$PREV")" ]
}
# The record is whole and on the disk before the folder it names moves: written beside, forced out, renamed, forced out again.
write_record() {
  ( umask 077; printf '%s %s\n' "$1" "$2" > "$PREV_RECORD.tmp" ) && "$SYNC" && "$MV" -f "$PREV_RECORD.tmp" "$PREV_RECORD" && "$SYNC"
}
# There, but not a record: a disk that lost what was written. Nothing is then removed, and it is said.
record_broken() {
  [ -e "$PREV_RECORD" ] || [ -L "$PREV_RECORD" ] || return 1
  ! [[ "$("$HEAD" -n 1 "$PREV_RECORD" 2>/dev/null)" =~ ^[0-9]+\ (drop|keep)$ ]]
}
say_broken() {
  { record_broken && [ -d "$PREV" ]; } || return 0
  say "the note of which folder was set aside ($PREV_RECORD) is empty or unreadable; $PREV is there and is not removed" >&2
}
# DIR.previous may go back as DIR: the recorded one; or, with a broken record and no DIR at all, the release that lies there (a rename,
# nothing is removed, and a Mac without a code folder has no other way).
previous_back_ok() {
  previous_ours && return 0
  say_broken
  record_broken && [ ! -e "$CHECKOUT" ] && [ ! -L "$CHECKOUT" ] && [ -d "$PREV" ] && [ ! -L "$PREV" ] && folder_commit "$PREV" >/dev/null
}
# Folders this updater made on the way (DIR.trash.*, .discard.*, .failed.*), by inode. "drop": it may go. "check": only if nothing in it
# is a person's own. A folder that is not noted is never removed, whatever its name.
note_made() { ( umask 077; printf '%s %s\n' "$(inode_of "$1")" "$2" >> "$MADE" ) 2>/dev/null && "$SYNC"; }
made_verdict() {
  "$AWK" -v i="$(inode_of "$1")" '$1 == i { v = $2 } END { if (v == "") exit 1; print v }' "$MADE" 2>/dev/null
}
aside_clean() {
  local rel
  local_changes "$1" && [ -d "$CHECKOUT" ] || return 1
  while IFS= read -r rel; do
    "$CMP" -s "$1/$rel" "$CHECKOUT/$rel" || return 1
  done < <(kept_files "$1")
}
# The newer folder after a way back: gone, unless something in it is a person's own. Then it stays whole beside DIR, and that is said
# (the git route copies such files to changed-files-<time>).
drop_newer() {
  if aside_clean "$1"; then note_made "$1" drop; rm_tree "$1"
  else say "$1 is kept: something in it is not from the release" >&2; fi
}
remove_made() {
  local t
  for t in "$CHECKOUT".trash.* "$CHECKOUT".discard.* "$CHECKOUT".failed.*; do
    [ -d "$t" ] && [ ! -L "$t" ] || continue
    case "$(made_verdict "$t")" in
      drop) rm_tree "$t" || true ;;
      check) drop_newer "$t" || true ;;
    esac
  done
}
previous_disposal() { local _ d; read -r _ d < "$PREV_RECORD" && printf '%s' "$d"; }
# keep_aside <folder> <word>: renamed to DIR.<word>-<time>, never deleted.
keep_aside() {
  local to n=0 stamp
  stamp="$("$DATE" +%Y%m%d-%H%M%S)"
  to="$CHECKOUT.$2-$stamp"
  while [ -e "$to" ] || [ -L "$to" ]; do n=$((n + 1)); to="$CHECKOUT.$2-$stamp-$n"; done
  "$MV" "$1" "$to" && say "$1 is kept as $to"
}
# Once the new release is healthy, never before. Renamed first, so a delete cut short can never be taken for a folder to go back to.
drop_previous() {
  say_broken
  if previous_ours; then
    if [ "$(previous_disposal)" = keep ]; then keep_aside "$PREV" before-update || return 1
    elif note_made "$PREV" drop; "$MV" "$PREV" "$CHECKOUT.trash.$$"; then :
    else return 1; fi
    "$RM" -f "$PREV_RECORD"
  fi
  remove_made
  return 0
}
# The way back, whatever a swap or an earlier way back got to: DIR.previous is DIR again. A release tree in the way is removed; a folder
# that is something else is set aside. 1: nothing to put back, or a rename failed.
code_back() {
  local aside=""
  previous_back_ok && { folder_commit "$PREV" >/dev/null || { [ -d "$PREV/.git" ] && [ ! -L "$PREV/.git" ]; }; } || return 1
  [ ! -L "$CHECKOUT" ] || return 1
  if [ -e "$CHECKOUT" ]; then
    if folder_commit "$CHECKOUT" >/dev/null; then aside="$CHECKOUT.discard.$$"; note_made "$CHECKOUT" check; "$MV" "$CHECKOUT" "$aside" || return 1
    else keep_aside "$CHECKOUT" kept || return 1; fi
  fi
  if ! "$MV" "$PREV" "$CHECKOUT" || ! put_back_landed; then
    [ -z "$aside" ] || [ -e "$CHECKOUT" ] || "$MV" "$aside" "$CHECKOUT"
    return 1
  fi
  "$RM" -f "$PREV_RECORD"
  [ -z "$aside" ] || drop_newer "$aside" || true
  return 0
}
# For the guard only: the new app is in place and there is no DIR, so the prepared DIR.next is it. DIR.previous stays as it is.
code_forward() {
  [ ! -e "$CHECKOUT" ] && [ ! -L "$CHECKOUT" ] && [ ! -L "$NEXT" ] && stamp_ok "$NEXT" && [ "$(tree_digest "$NEXT")" = "$TREE" ] || return 1
  "$MV" "$NEXT" "$CHECKOUT" || return 1
  "$RM" -f "$NEXT_RECORD"
  ! previous_ours || carry_over "$PREV" "$CHECKOUT"
}
low_space() { local k; k="$("$DF" -Pk "$("$DIRNAME" "$CHECKOUT")" 2>/dev/null | "$AWK" 'NR == 2 { print $4 }')"; [[ "$k" =~ ^[0-9]+$ ]] && [ "$k" -lt 1048576 ]; }

archive_preflight() {
  if [ -L "$CHECKOUT" ] || [ ! -d "$CHECKOUT" ] || [ -e "$CHECKOUT/.git" ] || [ -L "$CHECKOUT/.git" ] || ! folder_commit "$CHECKOUT" >/dev/null; then
    result false checkout; say "$CHECKOUT is not a downloaded copy of a release; nothing was changed" >&2; exit 20
  fi
  local_changes "$CHECKOUT"
  if [ "$?" = 1 ]; then result false dirty; say "the checkout $CHECKOUT has changes of its own: ${CLEAN_WHAT}; nothing was changed" >&2; exit 20; fi
  result true; say "$CHECKOUT has no changes of its own"; exit 0
}
archive_restore() {
  # only a release tree or a git clone that this updater itself moved aside is put back as DIR
  if ! previous_back_ok || [ -L "$CHECKOUT" ] || { ! folder_commit "$PREV" >/dev/null && { [ -L "$PREV/.git" ] || [ ! -d "$PREV/.git" ]; }; }; then
    result false checkout; say "there is no $PREV (of this updater's own, with a release stamp or a .git) to put back, or a link is in the way; nothing was changed" >&2; exit 20
  fi
  kit_prev_load; kit_current_back
  if code_back; then result true; say "$PREV is $CHECKOUT again"; exit 0; fi
  result false checkout false
  say "could not put $PREV back; look at $CHECKOUT and $PREV" >&2; exit 21
}
# STAGE says how far the swap got, and the way back follows it: 0 nothing moved, 1 DIR is DIR.previous (HAD_OLD: there was a DIR), 2 DIR.next
# is DIR as well.
STAGE=0 HAD_OLD=0
# 0 moved in; 1 refused with nothing moved (why checkout); 3 refused, the tree is not the one prepare digested (why archive); 4 refused, DIR
# has changes of its own (why dirty); 2 a rename failed or did not leave what it should (archive_put_back undoes it by STAGE).
archive_move_in() {
  local p digest checking changes=0 disposal=drop
  for p in "$CHECKOUT" "$NEXT" "$PREV" "$FAILED"; do [ ! -L "$p" ] || return 1; done
  [ -d "$NEXT" ] && stamp_ok "$NEXT" || return 1
  [ ! -e "$CHECKOUT" ] || [ -d "$CHECKOUT" ] || return 1
  [ ! -e "$PREV" ] || [ -d "$PREV" ] || return 1
  [ ! -e "$CHECKOUT/.git" ] && [ ! -L "$CHECKOUT/.git" ] || return 1   # a git checkout is the git route's, always
  { [ ! -e "$FAILED" ] && [ ! -L "$FAILED" ]; } || return 1
  # no DIR while the updater's own .previous is there: a swap was cut here, and moving on would delete the only way back
  [ -e "$CHECKOUT" ] || ! previous_ours || return 1
  # Independent reads of two folders. Both have to finish before anything can move.
  ( digest="$(timed new_folder tree_digest "$NEXT")" && [ "$digest" = "$TREE" ] ) &
  checking=$!
  if [ -e "$CHECKOUT" ]; then timed old_folder local_changes "$CHECKOUT" || changes=$?; fi
  wait "$checking" || return 3
  case "$changes" in 1) return 4 ;; 2) disposal=keep ;; esac
  if [ -e "$PREV" ]; then
    if previous_ours && [ "$(previous_disposal)" = drop ]; then note_made "$PREV" drop; "$MV" "$PREV" "$CHECKOUT.trash.$$" || return 1
    else keep_aside "$PREV" kept || return 1; fi
  fi
  # written before the rename (which keeps the inode): after a crash the record already names the folder
  [ ! -e "$CHECKOUT" ] || write_record "$(inode_of "$CHECKOUT")" "$disposal" || return 1
  if [ -e "$CHECKOUT" ]; then
    "$MV" "$CHECKOUT" "$PREV" || return 2
    HAD_OLD=1
    [ ! -e "$CHECKOUT" ] && [ -d "$PREV" ] || { STAGE=1; return 2; }
  fi
  STAGE=1
  "$MV" "$NEXT" "$CHECKOUT" || return 2
  STAGE=2
  "$RM" -f "$NEXT_RECORD"   # that inode is DIR now, and must never be taken for a DIR.next again
  [ ! -e "$NEXT" ] && stamp_ok "$CHECKOUT" && [ ! -e "$CHECKOUT/${NEXT##*/}" ] || return 2
  [ "$HAD_OLD" = 0 ] || carry_over "$PREV" "$CHECKOUT" || return 2
  return 0
}
# After a rename of DIR.previous to DIR: it is gone from where it was, DIR is a real folder, and it did not land INSIDE a DIR that was
# recreated meanwhile.
put_back_landed() { [ ! -e "$PREV" ] && [ ! -L "$PREV" ] && [ -d "$CHECKOUT" ] && [ ! -L "$CHECKOUT" ] && [ ! -e "$CHECKOUT/${PREV##*/}" ]; }
# Every way out of a swap that began, by STAGE: the new tree is moved aside, DIR.previous is DIR again, and only then is the new tree
# deleted. 0 when DIR is back (or there was none).
archive_put_back() {
  [ "$STAGE" != 0 ] || return 0
  if [ "$STAGE" = 2 ]; then
    [ ! -L "$FAILED" ] && [ ! -e "$FAILED" ] || return 1
    note_made "$CHECKOUT" check; "$MV" "$CHECKOUT" "$FAILED" || return 1
    [ ! -e "$CHECKOUT" ] && [ ! -L "$CHECKOUT" ] && [ -d "$FAILED" ] && [ ! -L "$FAILED" ] || return 1
    STAGE=1
  fi
  if [ "$HAD_OLD" = 1 ]; then
    "$MV" "$PREV" "$CHECKOUT" || return 1
    put_back_landed || return 1
    "$RM" -f "$PREV_RECORD"
  fi
  STAGE=0
  [ ! -e "$FAILED" ] || drop_newer "$FAILED" || true
  return 0
}

if [ "$MODE" = prepare-archive ]; then
  SNAPDIR="" DONE=0
  prep_exit() {
    [ -z "$SNAPDIR" ] || "$RM" -rf -- "$SNAPDIR"
    [ "$DONE" = 1 ] && return 0
    drop_next; result false stopped; exit 21
  }
  # refuse <why> <text>: DIR is never touched; DIR.next is removed again when this came after it was made
  refuse() { DONE=1; drop_next; result false "$1"; say "$2; nothing was changed" >&2; exit 20; }
  early() { DONE=1; result false "$1"; say "$2; nothing was changed" >&2; exit 20; }
  trap prep_exit EXIT
  trap 'exit 143' TERM
  trap 'exit 129' HUP
  trap 'exit 130' INT
  [ ! -L "$NEXT" ] || early checkout "$NEXT is a link"
  [ ! -e "$CHECKOUT/.git" ] && [ ! -L "$CHECKOUT/.git" ] || early checkout "$CHECKOUT is a git checkout; it updates through git"
  take_lock || early stopped "another update is at work"
  # leftovers of a prepare that was killed: real folders of ours with that name, never through a link
  for leftover in "$("$DIRNAME" "$CHECKOUT")"/.apply-tar.*; do
    if [ -d "$leftover" ] && [ ! -L "$leftover" ] && [ -O "$leftover" ]; then rm_tree "$leftover" || true; fi
  done
  # Built before, with the same metadata (or full digest), release stamp and list of files. The swap always takes the full digest.
  # Anything else is built from the tarball below, as if nothing were there. Not with a built
  # relay in DIR: it may have come since, and wants packages the tree has not (BUN_ONLY).
  if [ -n "$TREE" ] && [ -n "$BUN_ONLY" ] && next_ours && stamp_ok "$NEXT" && [ -f "$LISTS/$COMMIT" ] && [ ! -L "$LISTS/$COMMIT" ] \
    && [ -n "$LIST_SHA" ] && [ "$(sha256_of "$LISTS/$COMMIT")" = "$LIST_SHA" ] && prepared_tree_matches; then
    DONE=1
    RESULT_EXTRA=",\"tree_sha256\":\"$TREE\",\"list_sha256\":\"$LIST_SHA\",\"reused\":true"
    result true; say "$NEXT is the prepared release already"; exit 0
  fi
  # A private copy, in a 0700 folder beside the checkout (nobody else can write there): hashed, listed and unpacked from THAT file only,
  # so the file the app downloaded can not be swapped between the check and the unpacking.
  SNAPDIR="$("$MKTEMP" -d "$("$DIRNAME" "$CHECKOUT")/.apply-tar.XXXXXX")" || early checkout "could not make a private folder beside $CHECKOUT"
  SNAP="$SNAPDIR/t.tgz"
  { [ -f "$TARBALL" ] && "$CP" "$TARBALL" "$SNAP" 2>/dev/null && "$CHMOD" 600 "$SNAP"; } || early tarball "could not read $TARBALL"
  [ "$(sha256_of "$SNAP")" = "$PIN" ] || early sha256 "$TARBALL is not the file with sha256 $PIN; nothing was unpacked"
  # what it unpacks to (the size of the uncompressed stream, read no further than the cap) and how many entries it has
  USIZE="$("$GZIP" -dc <"$SNAP" 2>/dev/null | "$HEAD" -c "$((MAX_BYTES + 1))" | "$WC" -c | "$TR" -d ' ')"
  [ "${USIZE:-0}" -le "$MAX_BYTES" ] || early archive "the archive unpacks to more than $MAX_BYTES bytes"
  if why="$(archive_unsafe "$SNAP")"; then early archive "the archive is refused: $why"; fi
  [ "$(sha256_of "$SNAP")" = "$PIN" ] || early sha256 "the private copy of $TARBALL changed; nothing was unpacked"
  if [ -e "$NEXT" ] && ! next_ours; then keep_aside "$NEXT" kept || early checkout "$NEXT is not the updater's, and could not be set aside"; fi
  drop_next || early checkout "could not clear $NEXT"
  "$MKDIR" -m 700 "$NEXT" || early checkout "could not make $NEXT"
  if ! ( umask 077; inode_of "$NEXT" > "$NEXT_RECORD" ) 2>/dev/null || ! next_ours; then
    rm_tree "$NEXT"; low_space && early no_space "there is not enough free space"; early checkout "could not note $NEXT as the updater's"
  fi
  ( umask 022; "$TAR" -xzf "$SNAP" -C "$NEXT" --strip-components 1 --no-same-owner </dev/null ) >/dev/null 2>&1 || { low_space && refuse no_space "there is not enough free space"; refuse archive "the archive could not be unpacked"; }
  "$CHMOD" -R u+rwX,go-w,u-s,g-s "$NEXT" 2>/dev/null
  "$CHMOD" 755 "$NEXT"
  if why="$(tree_unsafe "$NEXT")"; then refuse archive "the unpacked archive is refused: $why"; fi
  # the released files, listed before anything else writes into the tree: the next update compares the folder with this
  "$MKDIR" -p "$LISTS" && list_files "$NEXT" > "$LISTS/$COMMIT.tmp" && "$MV" -f "$LISTS/$COMMIT.tmp" "$LISTS/$COMMIT" \
    || { low_space && refuse no_space "there is not enough free space"; refuse archive "could not write the list of the release's files"; }
  "$RM" -rf -- "$NEXT/.talos-source.json"
  stamp_tmp="$NEXT/.talos-source.json.$$.tmp"
  ( umask 022; printf '{"v":1,"tag":"%s","version":"%s","gitSha":"%s"}\n' "$TAG" "$NEWV" "$COMMIT" >"$stamp_tmp" ) \
    && "$CHMOD" 644 "$stamp_tmp" && "$MV" -f "$stamp_tmp" "$NEXT/.talos-source.json" || refuse archive "could not write the stamp"
  say "unpacked $TAG into $NEXT"
  net archive_deps || { low_space && refuse no_space "there is not enough free space"; refuse deps "the packages could not be installed"; }
  STAMP_NOW=""
  if [ "$TREE_STAMP" = save ]; then STAMP_NOW="$(tree_stamp "$NEXT" 2>/dev/null)" || STAMP_NOW=""; fi
  TREE_NOW="$(tree_digest "$NEXT")" && [[ "$TREE_NOW" =~ ^[0-9a-f]{64}$ ]] || refuse archive "could not digest the tree"
  LIST_NOW="$(sha256_of "$LISTS/$COMMIT")" && [[ "$LIST_NOW" =~ ^[0-9a-f]{64}$ ]] || refuse archive "could not digest the list of the release's files"
  DONE=1
  RESULT_EXTRA=",\"tree_sha256\":\"$TREE_NOW\",\"list_sha256\":\"$LIST_NOW\""
  if [[ "$STAMP_NOW" =~ ^[0-9a-f]{64}$ ]]; then RESULT_EXTRA+=",\"tree_stamp\":\"$STAMP_NOW\""; fi
  result true
  exit 0
fi
