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

# Only paths git actually reports a change in: `git add -- <an existing but empty folder>` fails with "pathspec did not match",
# and a commit naming an unchanged path is pointless. (An empty memory/ next to a dirty wiki/ must not stop the snapshot.)
CH=""
for p in $PATHS; do [ -n "$(git status --porcelain -- "$p")" ] && CH="$CH $p"; done
[ -n "$CH" ] || { echo "snapshot: nothing to commit"; exit 0; }
PATHS="$CH"

# refuse BEFORE staging: a .env file or anything under a personal/ folder among the changes. `-z` gives NUL-separated,
# UNQUOTED paths (plain porcelain output wraps a name with a space or a non-ASCII character in quotes, which would hide it
# from this check). A record is "XY path" (a rename is followed by its original path), so the patterns allow a space before the
# name. The `.env.example` exemption belongs to the .env pattern ONLY: memory/personal/x.env.example is still refused.
# shellcheck disable=SC2086
ST="$(git status --porcelain -z --untracked-files=all -- $PATHS | tr '\0' '\n')"
BAD="$( { printf '%s\n' "$ST" | grep -E '(^|[/ ])personal/'
          printf '%s\n' "$ST" | grep -E '(^|[/ ])\.env($|\.)' | grep -v '\.env\.example$'; } | head -5)"
if [ -n "$BAD" ]; then echo "snapshot: REFUSED, these changed paths must never be committed:"; echo "$BAD"; exit 1; fi

# shellcheck disable=SC2086
git add -- $PATHS || { echo "snapshot: git add failed"; exit 1; }
# shellcheck disable=SC2086
N="$(git diff --cached --name-only -- $PATHS | wc -l | tr -d ' ')"
# a box with no git identity (a fresh Linux user, the PC's distro user) still commits: Talos's neutral one, as the installers use, and
# only for what the repository does not already say (an owner's own name and email are never replaced)
GIT_ID=()
[ -n "$(git config user.name 2>/dev/null)" ] || GIT_ID+=(-c user.name=Talos)
[ -n "$(git config user.email 2>/dev/null)" ] || GIT_ID+=(-c user.email=talos@example.com)
# commit ONLY those paths, so anything else already staged in this repository is left alone
# shellcheck disable=SC2086
git ${GIT_ID[@]+"${GIT_ID[@]}"} commit -q -m "weekly snapshot $(date +%Y-%m-%d)" -- $PATHS >/dev/null ||{ echo "snapshot: git commit failed"; exit 1; }
echo "snapshot: committed $N file(s) as $(git rev-parse --short HEAD)"
