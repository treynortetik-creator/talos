#!/bin/bash
# weekly-snapshot.sh: one local git commit of memory/, wiki/ and .learnings/ in THIS agent folder. Run by the
# talos-weekly-snapshot Chronos job; you can run it by hand too.
#
#   bash scripts/weekly-snapshot.sh
#
# WHY A SCRIPT: the job used to hand Claude the git commands. Under a restricted tool list (Chronos 0.2.2) the
# only shell command that job may run is THIS file, so the whole job is exactly what is written below and
# nothing else: it stages three named folders, refuses a .env or a personal/ folder, makes ONE commit, and never
# touches a remote, history or the rest of the repository. A prefix rule like `git commit -m:*` cannot say that
# (it would also allow `--amend`); a script can.
#
# Exit 0: committed, or nothing to commit, or not a git repository (all reported on stdout). Exit 1: refused
# or failed (the message says why).
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
_tp="$HERE/_talos_py.sh"; [ ! -f "$_tp" ] || { . "$_tp"; talos_use_python; talos_use_git; }   # python3 and git by path, never the Apple stubs (scripts/_talos_py.sh)
AGENT_DIR="$(python3 "$HERE/_agent_root.py" "$0" 2>/dev/null)" || AGENT_DIR="$(cd "$HERE/.." && pwd)"   # the agent folder, not the plugin release
cd "$AGENT_DIR" || { echo "snapshot: cannot enter $AGENT_DIR"; exit 1; }
# where the wiki is: wiki/ unless .talos-version has a layout line (a layout-1 agent needs no resolver, and so no python3, for this);
# with one, the one resolver answers (layout 2: memory/wiki/) and a refusal stops this script with its message
WIKI_REL=wiki
if grep -qi '^[[:space:]]*layout' "$PWD/.talos-version" 2>/dev/null; then
  [ -f "$HERE/_talos_layout.py" ] || { echo "$PWD/.talos-version has a layout line but $HERE/_talos_layout.py is missing: refusing to guess where the wiki is"; exit 1; }
  _w="$(python3 "$HERE/_talos_layout.py" "$PWD" wiki)" || exit 1
  WIKI_REL="${_w#"$PWD"/}"
fi
WIKI_TOP="${WIKI_REL%%/*}"      # the folder git sees: "wiki", or "memory" (which holds it) on layout 2

if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  git --version >/dev/null 2>&1 || { echo "snapshot: there is no git on this computer; nothing done (the first commit is made here once git exists)"; exit 0; }
  # a repository that is there but that git cannot read (a damaged HEAD or config) is not "no repository": git init would start a new
  # history beside the old one. One with nothing in it yet (an init that was cut off) is finished below.
  if [ -f .git ] || [ -n "$(find .git/objects .git/refs .git/packed-refs .git/index -type f 2>/dev/null | head -1)" ]; then
    echo "snapshot: git cannot read this folder's repository, so nothing was committed ($(LC_ALL=C git rev-parse --is-inside-work-tree 2>&1 | grep -m1 '^fatal:' || echo 'git gave no reason')). Your notes are still in their files."
    exit 1
  fi
  # an agent folder that setup left without a repository (no git then): the first one is made now, and only here, never in a folder that is not an agent folder
  [ -f "$PWD/.talos-version" ] || { echo "snapshot: this folder is not a git repository; nothing done (no git init here)"; exit 0; }
  git init -q || { echo "snapshot: git init failed"; exit 1; }
  FIRST=1   # the first commit holds what day zero would have: memory, the wiki, .claude and CLAUDE.md
  echo "snapshot: made this agent folder's git repository (setup had no git to make it)"
fi
# the repository must BE this folder: a parent repository would be committing someone else's files
[ "$(cd "$(git rev-parse --show-toplevel)" && pwd -P)" = "$(pwd -P)" ] || { echo "snapshot: the git repository is not this agent folder ($(git rev-parse --show-toplevel)); refusing"; exit 1; }

PATHS=""
for p in memory $([ "$WIKI_TOP" = memory ] || echo "$WIKI_TOP") .learnings; do
  if [ -d "$p" ] && [ ! -L "$p" ]; then PATHS="$PATHS $p"
  # a folder deleted from disk but still tracked by git: its deletion is a change to snapshot too
  elif [ ! -e "$p" ] && [ ! -L "$p" ] && [ -n "$(git ls-files -- "$p" | head -1)" ]; then PATHS="$PATHS $p"; fi
done
if [ "${FIRST:-0}" = 1 ]; then for p in .claude CLAUDE.md; do [ -e "$p" ] && [ ! -L "$p" ] && PATHS="$PATHS $p"; done; fi
[ -n "$PATHS" ] || { echo "snapshot: none of memory, wiki, .learnings exists; nothing to do"; exit 0; }

# A git status that FAILS (a damaged index after a power cut) also prints nothing: it is a failure with git's reason, never "no changes".
# The reason is kept from the run that failed: on some damage git fails once and passes when asked again.
# git status may lock the index just to refresh it; a git that crashes on a damaged one leaves that lock, which blocks the repair. So: no lock.
export GIT_OPTIONAL_LOCKS=0
ERRF="$(mktemp)" || { echo "snapshot: cannot make a temporary file"; exit 1; }
trap 'rm -rf "$ERRF" "$ERRF.d"' EXIT
git_failed() {   # the git command that failed; what it said is in $ERRF
  local why; why="$(LC_ALL=C grep -av '^warning:' "$ERRF")"; cat "$ERRF" >&2
  why="$(LC_ALL=C grep -am1 '^fatal:' <<<"$why" || head -1 <<<"$why")"   # git's detail lines come first, its verdict is the `fatal:` one (-a: a damaged name in them is not text)
  echo "snapshot: git $1 failed, so nothing was committed (${why:-git gave no reason}). Your notes are still in their files."
  [ "$1" = commit ] || index_hint "$@"   # the hint runs the command again: never a commit
  exit 1
}
# Is the index what is wrong? Git's wording differs for every kind of damage and need not say "index", so it is tested: the same
# command works without that index. (An index.lock, left over or another git's, is not damage: git's own message names it.)
index_hint() {
  if [ -z "$IDX" ] || { [ ! -f "$IDX" ] && [ ! -d "$IDX" ] && [ ! -L "$IDX" ]; }; then return 0; fi
  ! grep -q 'index\.lock' "$ERRF" || return 0
  mkdir "$ERRF.d" && GIT_INDEX_FILE="$ERRF.d/index" git "$@" >/dev/null 2>&1 || return 0
  echo "snapshot: git works here without its index file, so that file is probably damaged; $(repair_steps)"
}
# A git that crashed, whoever ran it, leaves index.lock behind and git reset refuses to run beside it, so the steps move that away too.
repair_steps() {
  local lock="" note=""
  if [ -e "$IDX.lock" ]; then lock=" && mv $(printf %q "$IDX.lock") $(printf %q "$IDX.lock.old")"; note="make sure no other git is running in this folder, then "; fi
  echo "${note}rebuild it in $PWD: mv $(printf %q "$IDX") $(printf %q "$IDX.damaged")$lock && git reset, then run this again"
}
IDX="$(git rev-parse --git-path index 2>/dev/null)" || IDX=""

# The WHOLE index is checked before anything is asked about the notes or written. It also holds .claude/ and CLAUDE.md: damage there passes
# a git status of the notes and then crashes git add, which leaves an index.lock. Only the index: a broken repository nested elsewhere in this folder must not stop the notes.
git status --porcelain -uno --ignore-submodules=all >/dev/null 2>"$ERRF" || git_failed status --porcelain -uno --ignore-submodules=all
# Some damage git reads without a word (one flipped bit makes it ignore a note's edits), so the index is held to its own checksum: its last
# 20 bytes (32 in a SHA-256 repository), all zeros when git was told to write none (index.skipHash). No python3: git's own checks are all there is.
if [ -f "$IDX" ]; then
  python3 -I - "$IDX" >/dev/null 2>&1 <<'PY'
import hashlib, sys
b = open(sys.argv[1], "rb").read()
good = any(b[-n:] in (h(b[:-n]).digest(), bytes(n)) for h, n in ((hashlib.sha1, 20), (hashlib.sha256, 32)))
sys.exit(0 if good else 3)
PY
  if [ $? = 3 ]; then
    echo "snapshot: git's index file does not match its own checksum, so it is damaged and nothing was committed. Your notes are still in their files."
    echo "snapshot: $(repair_steps)"
    exit 1
  fi
fi

# Only paths git actually reports a change in: `git add -- <an existing but empty folder>` fails with "pathspec did not match",
# and a commit naming an unchanged path is pointless. (An empty memory/ next to a dirty wiki/ must not stop the snapshot.)
CH=""
for p in $PATHS; do
  ST="$(git status --porcelain -- "$p" 2>"$ERRF")" || git_failed status --porcelain -- "$p"
  cat "$ERRF" >&2   # a warning (a folder git could not open) is still shown
  [ -z "$ST" ] || CH="$CH $p"
done
[ -n "$CH" ] || { echo "snapshot: nothing to commit"; exit 0; }
PATHS="$CH"

# refuse BEFORE staging: a .env file or anything under a personal/ folder among the changes. `-z` gives NUL-separated,
# UNQUOTED paths (plain porcelain output wraps a name with a space or a non-ASCII character in quotes, which would hide it
# from this check). A record is "XY path" (a rename is followed by its original path), so the patterns allow a space before the
# name. The `.env.example` exemption belongs to the .env pattern ONLY: memory/personal/x.env.example is still refused.
# shellcheck disable=SC2086
ST="$(set -o pipefail; git status --porcelain -z --untracked-files=all -- $PATHS 2>"$ERRF" | tr '\0' '\n')" || git_failed status --porcelain -z --untracked-files=all -- $PATHS
cat "$ERRF" >&2
BAD="$( { printf '%s\n' "$ST" | grep -E '(^|[/ ])personal/'
          printf '%s\n' "$ST" | grep -E '(^|[/ ])\.env($|\.)' | grep -v '\.env\.example$'; } | head -5)"
if [ -n "$BAD" ]; then echo "snapshot: REFUSED, these changed paths must never be committed:"; echo "$BAD"; exit 1; fi

# shellcheck disable=SC2086
git add -- $PATHS 2>"$ERRF" || git_failed add -- $PATHS
cat "$ERRF" >&2
# shellcheck disable=SC2086
N="$(git diff --cached --name-only -- $PATHS | wc -l | tr -d ' ')"
# a box with no git identity (a fresh Linux user, the PC's distro user) still commits: Talos's neutral one, as the installers use, and
# only for what the repository does not already say (an owner's own name and email are never replaced)
GIT_ID=()
[ -n "$(git config user.name 2>/dev/null)" ] || GIT_ID+=(-c user.name=Talos)
[ -n "$(git config user.email 2>/dev/null)" ] || GIT_ID+=(-c user.email=talos@example.com)
# commit ONLY those paths, so anything else already staged in this repository is left alone
# shellcheck disable=SC2086
git ${GIT_ID[@]+"${GIT_ID[@]}"} commit -q -m "weekly snapshot $(date +%Y-%m-%d)" -- $PATHS >/dev/null 2>"$ERRF" || git_failed commit
cat "$ERRF" >&2
echo "snapshot: committed $N file(s) as $(git rev-parse --short HEAD)"
