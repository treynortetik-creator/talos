#!/usr/bin/env bash
# Run before every release cut (scripts/release-cut.sh calls it). Two questions, both about the checkout this script lives in:
#   scripts/leftover-check.sh <candidate sha> [since YYYY-MM-DD]
#       Lists the commits on origin/handoff/* branches, newer than the date (default: 7 days ago), whose subject is nowhere in the
#       candidate's history: work that was reviewed on a fleet branch and never landed. One line each, "<branch> | <sha> <subject>".
#       Exit 0 and no output: nothing left over. Exit 1: it listed something (a release refuses). Exit 2: it could not look.
#   scripts/leftover-check.sh --main <sha>
#       Is the sha on origin/main? Fetches origin's main first, then asks git merge-base --is-ancestor against the fetched ref (a full
#       ref name: a local branch called origin/main never stands in). Prints one line. Exit 0 yes, 1 no, 2 it could not look.
# It reads only this checkout's git objects (the branch listing is what the last fetch left); it writes nothing outside a temp file
# that it removes on exit.
set -uo pipefail
die() { echo "leftover-check: $1" >&2; exit 2; }
ROOT="$(git -C "$(dirname "$0")" rev-parse --show-toplevel 2>/dev/null)" || die "this script must run from a git checkout"
export GIT_TERMINAL_PROMPT=0
git() { command git -C "$ROOT" "$@"; }
resolve() { # <sha>: the full commit id, else exit 2
  case "$1" in '' | *[!0-9a-f]*) die "'$1' is not a commit sha" ;; esac
  git rev-parse --verify -q "$1^{commit}" || die "$1 is not a commit in this checkout"
}

if [ "${1:-}" = "--main" ]; then
  [ $# -eq 2 ] || die "usage: leftover-check.sh --main <sha>"
  git fetch --quiet origin +refs/heads/main:refs/remotes/origin/main </dev/null 2>/dev/null || die "could not fetch origin's main"
  sha="$(resolve "$2")" || exit 2
  if git merge-base --is-ancestor "$sha" refs/remotes/origin/main; then echo "${sha:0:7} is on origin/main"; exit 0; fi
  echo "${sha:0:7} is not on origin/main"
  exit 1
fi

[ $# -ge 1 ] && [ $# -le 2 ] || die "usage: leftover-check.sh <candidate sha> [since YYYY-MM-DD] | --main <sha>"
cand="$(resolve "$1")" || exit 2
since="${2:-$(date -v-7d +%F 2>/dev/null || date -d '7 days ago' +%F 2>/dev/null)}"
[[ "$since" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || die "since must be YYYY-MM-DD, not '$since'"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/leftover-check.XXXXXX")" || die "could not make a temp folder"
trap 'rm -rf "$tmp"' EXIT
git log --format=%s "$cand" | sort -u > "$tmp/subjects" || die "could not read the history of $1"
git rev-parse --verify -q refs/remotes/origin/main >/dev/null || die "no refs/remotes/origin/main: fetch first"
found=0
while IFS= read -r r; do
  [ -n "$r" ] || continue
  d="$(git log -1 --format=%cs "$r")"
  [[ "$d" < "$since" ]] && break # newest first: the rest are older
  mb="$(git merge-base "$r" refs/remotes/origin/main 2>/dev/null)" || continue
  while IFS= read -r line; do
    h="${line%% *}" s="${line#* }"
    grep -qxF -- "$s" "$tmp/subjects" && continue
    echo "${r#refs/remotes/origin/handoff/} | $h $s"
    found=1
  done < <(git log --format='%h %s' "$mb..$r")
done < <(git for-each-ref --sort=-committerdate --format='%(refname)' refs/remotes/origin/handoff)
exit "$found"
