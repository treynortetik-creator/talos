#!/usr/bin/env bash
# The checks-only stamp: the one place that says what it looks like, who writes it and who reads it (docs/CI-MACHINES.md,
# "The land broker"). A stamp says: scripts/gate.sh --checks-only passed on a clean tree at this exact commit, with this version of
# the gate. It is NOT a pass: the land broker still runs its own gate. It only stops a branch that never ran checks-only from using a
# lander pass in its place.
#   checks-stamp.sh version [<rev>]          the gate's version: 16 hex of a hash of scripts/gate.sh and scripts/gate-inputs.txt, from the
#                                            files next to this script, or from <rev>'s tree (run inside a repository)
#   checks-stamp.sh write <tip> <version>    in this repository: an annotated tag on <tip>, kept at refs/checks-ok/<tip> (the tag's time is
#                                            the commit's own, so the same tip and gate always make the same tag); prints the tag's id
#   checks-stamp.sh form <tag> <tip>         0 and the stamp's gate version when <tag> is exactly a stamp tag of <tip> (a tag on that
#                                            commit, six lines, nothing else in it): the pre-push hook lets such a ref through unscanned
#                                            because it holds no free text; the broker reads the version from it
# Runs on macOS's bash 3.2 and BSD tools.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -n "${GATE_GIT:-}" ]; then git() { "$GATE_GIT" "$@"; }; fi

hex40() { printf '%s\n' "$1" | grep -Eqx '[0-9a-f]{40}'; }

version() {
  local a b
  if [ -n "${1:-}" ]; then
    a="$(git show "$1:scripts/gate.sh" 2>/dev/null)" && b="$(git show "$1:scripts/gate-inputs.txt" 2>/dev/null)" || return 1
  else
    a="$(cat "$HERE/../gate.sh" 2>/dev/null)" && b="$(cat "$HERE/../gate-inputs.txt" 2>/dev/null)" || return 1
  fi
  [ -n "$a" ] && [ -n "$b" ] || return 1
  { printf 'gate.sh\n%s\n' "$a"; printf 'gate-inputs.txt\n%s\n' "$b"; } |
    perl -MDigest::SHA=sha256_hex -e 'local $/; print substr(sha256_hex(scalar(<STDIN>)), 0, 16), "\n"'
}

write() {
  local tip="${1:-}" v="${2:-}" when tag
  hex40 "$tip" || { echo "checks-stamp: need a full 40-hex commit sha" >&2; return 2; }
  printf '%s\n' "$v" | grep -Eqx '[0-9a-f]{16}' || { echo "checks-stamp: need the 16-hex gate version" >&2; return 2; }
  when="$(git log -1 --format=%ct "$tip" 2>/dev/null)" && printf '%s\n' "$when" | grep -Eqx '[0-9]{1,12}' || { echo "checks-stamp: $tip is not a commit here" >&2; return 1; }
  tag="$(printf 'object %s\ntype commit\ntag checks-ok-%s\ntagger Talos Gate <gate@example.com> %s +0000\n\nchecks-only PASS gate=%s\n' \
    "$tip" "${tip:0:12}" "$when" "$v" | git mktag)" || return 1
  git update-ref "refs/checks-ok/$tip" "$tag" || return 1
  printf '%s\n' "$tag"
}

form() {
  local o="${1:-}" tip="${2:-}" body v
  hex40 "$tip" || return 1
  [ "$(git cat-file -t "$tip" 2>/dev/null)" = commit ] || return 1 # a blob, a tree or another tag is never a stamp's target
  [ "$(git cat-file -t "$o" 2>/dev/null)" = tag ] || return 1
  body="$(git cat-file tag "$o" 2>/dev/null)" || return 1
  [ "$(printf '%s\n' "$body" | wc -l | tr -d ' ')" = 6 ] || return 1
  [ "$(printf '%s\n' "$body" | sed -n 1,3p)" = "object $tip
type commit
tag checks-ok-${tip:0:12}" ] || return 1
  printf '%s\n' "$body" | sed -n 4p | grep -Eqx 'tagger Talos Gate <gate@example\.com> [0-9]{1,12} \+0000' || return 1
  [ -z "$(printf '%s\n' "$body" | sed -n 5p)" ] || return 1
  v="$(printf '%s\n' "$body" | sed -n 6p | sed -En 's/^checks-only PASS gate=([0-9a-f]{16})$/\1/p')"
  [ -n "$v" ] || return 1
  printf '%s\n' "$v"
}

cmd="${1:-}"
[ $# -eq 0 ] || shift
case "$cmd" in
  version) version "$@" ;;
  write) write "$@" ;;
  form) form "$@" ;;
  *) echo "usage: checks-stamp.sh version [<rev>] | write <tip> <version> | form <tag> <tip>" >&2; exit 2 ;;
esac
