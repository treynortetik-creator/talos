#!/usr/bin/env bash
# Did a move (a rebase, a cherry-pick onto another base) change anything in a piece? Compares commit by commit, patch by patch, so that
# a reviewer's LAND can follow the change to its new sha. Changes nothing, needs no network.
#   scripts/same-change.sh <old> <new>     each a tip, or <base>..<tip>. For a tip alone the base is its merge base with origin/main;
#                                          give <base>..<tip> for a piece that sits on something not on main yet, or that has landed.
# Two commits are the same when their patches are: every added and removed line, the lines around them, file modes and binary files,
# spaces included, and the function git names above them (the same lines moved into another function are a change); and the old one put
# onto the new base gives the new files (in a file of equal blocks the same patch can land in another block). Only line numbers may
# differ. Left out, because the lander sets them or git joins them: both changelogs, kit/VERSION
# and the test-line limit; when they do differ it says so. A merge commit never counts as the same.
# Last line: "SAME <n> of <n>" (exit 0), or "DIFFERENT: ..." (exit 1): the commits named go back to the reviewer, the rest keep their
# LAND. It is also DIFFERENT when main changed a file on docs/protected-paths.txt that this piece touches. Exit 2: it could not compare.
# It says nothing about private data: that scan is made on every final sha.
set -uo pipefail
die() { echo "same-change: $*" >&2; exit 2; }
[ $# = 2 ] || die "usage: scripts/same-change.sh <old> <new> (each a tip, or <base>..<tip>)"
cd "$(git rev-parse --show-toplevel 2>/dev/null)" || die "not in a git checkout"
W="$(mktemp -d "${TMPDIR:-/tmp}/same-change-XXXXXX")" || die "no temp folder"
trap 'rm -rf "$W"' EXIT
OURS=(CHANGELOG.md kit/CHANGELOG.md kit/VERSION scripts/test-lines.txt)
SKIP=()
for f in "${OURS[@]}"; do SKIP+=(":(top,exclude)$f"); done

sha_of() { git rev-parse -q --verify "$1^{commit}" 2>/dev/null; }
# ends <tip or base..tip>: sets BASE and TIP
ends() {
  case "$1" in
    *...*) die "$1: give <base>..<tip>, with two dots" ;;
    *..*) BASE="$(sha_of "${1%%..*}")" && TIP="$(sha_of "${1##*..}")" || die "$1: not two commits known here (fetch it first)" ;;
    *)
      TIP="$(sha_of "$1")" || die "$1: no such commit here (fetch it first)"
      BASE="$(git merge-base "$TIP" origin/main 2>/dev/null)" || die "$1: no merge base with origin/main; give <base>..<tip>"
      ;;
  esac
  git merge-base --is-ancestor "$BASE" "$TIP" || die "$1: the base is not behind the tip"
  [ "$BASE" != "$TIP" ] || die "$1: no commits between the base and the tip (already on main?); give <base>..<tip>"
}
# patch <commit> <pathspec...>: its patch without blob ids and line numbers
patch() {
  local c="$1"
  shift
  git diff-tree -r -p --root --no-commit-id --binary --full-index --no-renames --no-ext-diff --no-textconv --no-color -U3 \
    --diff-algorithm=myers "$c" -- "$@" | LC_ALL=C sed -e '/^index /d' -e 's/^@@ -[0-9,]* +[0-9,]* @@/@@/'
}
# list <base> <tip> <file>: one line a commit: sha, patch, the left-out files' patch, message, subject
list() {
  local c key ours msg
  git rev-list --reverse --topo-order "$1..$2" >"$W/revs" || die "git could not list $1..$2"
  : >"$3"
  while read -r c; do
    if [ "$(git rev-list --parents -n 1 "$c" | wc -w)" -gt 2 ]; then key="merge-$c"
    else
      patch "$c" . "${SKIP[@]}" >"$W/patch" || die "git could not show ${c:0:9}"
      if [ -s "$W/patch" ]; then key="$(git hash-object --no-filters "$W/patch")" || die "no hash for ${c:0:9}"; else key=none; fi
    fi
    patch "$c" "${OURS[@]}" >"$W/patch" || die "git could not show ${c:0:9}"
    ours="$(git hash-object --no-filters "$W/patch")" && msg="$(git log -1 --format=%B "$c" | git hash-object --stdin)" || die "no hash for ${c:0:9}"
    printf '%s\t%s\t%s\t%s\t%s\n' "${c:0:9}" "$key" "$ours" "$msg" "$(git log -1 --format=%s "$c" | tr '\t' ' ')" >>"$3"
  done <"$W/revs"
}

ends "$1"; OB="$BASE" OT="$TIP"
ends "$2"; NB="$BASE" NT="$TIP"
list "$OB" "$OT" "$W/old"
list "$NB" "$NT" "$W/new"
echo "old ${OT:0:9} on ${OB:0:9}, new ${NT:0:9} on ${NB:0:9}"

awk -F '\t' '
  FNR == NR { n++; osha[n] = $1; okey[n] = $2; oours[n] = $3; omsg[n] = $4; osub[n] = $5; next }
  { m++; sha[m] = $1; key[m] = $2; ours[m] = $3; msg[m] = $4; sub_[m] = $5 }
  END {
    last = 0
    # the same patch first; of two alike, the one with the same title
    for (pass = 1; pass <= 2; pass++) for (i = 1; i <= m; i++) if (key[i] != "none" && !hit[i])
      for (j = 1; j <= n; j++) if (!used[j] && okey[j] == key[i] && (pass == 2 || osub[j] == sub_[i])) { hit[i] = j; used[j] = 1; break }
    for (i = 1; i <= m; i++) {
      if (key[i] == "none") { numbers++; continue }
      total++
      if ((j = hit[i])) {
        same++
        if (oours[j] != ours[i]) printf "note: %s \"%s\": same change, but its changelog, kit number or test-line limit differs\n", sha[i], sub_[i]
        if (omsg[j] != msg[i]) printf "note: %s \"%s\": same change, but the commit message differs\n", sha[i], sub_[i]
        print osha[j], sha[i], sub_[i] > "'"$W"'/pairs"
        if (j < last) order = 1
        last = j
        continue
      }
      was = ""
      for (j = 1; j <= n; j++) if (!used[j] && osub[j] == sub_[i]) { used[j] = 1; was = osha[j]; break }
      printf "DIFFERS: %s \"%s\" (%s)\n", sha[i], sub_[i], (was != "" ? "was " was : "not in the old piece")
      bad = bad " " sha[i]
    }
    for (j = 1; j <= n; j++) if (!used[j] && okey[j] != "none") { printf "GONE: %s \"%s\"\n", osha[j], osub[j]; bad = bad " " osha[j] "(gone)" }
    if (numbers) printf "note: %d commit(s) of the new piece hold only changelog, kit number or test-line limit\n", numbers
    if (order) print "note: the order of the commits differs"
    printf "%d %d%s\n", same, total, bad > "'"$W"'/sum"
  }' "$W/old" "$W/new" || die "could not compare"
read -r same total bad <"$W/sum" || die "could not compare"

# the same patch at another place: the old commit is put onto the new one's base, in git's object store only
[ ! -s "$W/pairs" ] || while read -r o n title; do
  # a clash (exit 1) in a left-out file is fine: only the others count
  git merge-tree --write-tree --name-only --no-messages --merge-base="$o^" "$n^" "$o" >"$W/replay" 2>"$W/err"
  [ $? -le 1 ] && tree="$(head -1 "$W/replay")" && [ -n "$tree" ] || die "could not replay $o (git 2.40 or newer?): $(head -1 "$W/err")"
  if git diff --quiet "$tree" "$n" -- . "${SKIP[@]}" && ! sed 1d "$W/replay" | grep -vxF "$(printf '%s\n' "${OURS[@]}")" | grep -q .; then continue; fi
  printf 'DIFFERS: %s "%s" (was %s): the same lines, but at another place in the file\n' "$n" "$title" "$o"
  same=$((same - 1)) bad="$bad $n"
done <"$W/pairs"

# a file that decides who is trusted, changed by this piece and by main since the old base: the two were never read together
prot=""
if [ "$OB" != "$NB" ]; then
  git show "$NB:docs/protected-paths.txt" >"$W/prot" 2>/dev/null && [ -s "$W/prot" ] || die "no docs/protected-paths.txt at ${NB:0:9}"
  git diff --name-only --no-renames "$NB" "$NT" | LC_ALL=C sort >"$W/mine" || die "git diff failed"
  git diff --name-only --no-renames "$OB" "$NB" | LC_ALL=C sort >"$W/theirs" || die "git diff failed"
  prot="$(LC_ALL=C comm -12 "$W/mine" "$W/theirs" | awk 'FNR == NR { sub(/\r$/, ""); sub(/\/*$/, ""); if ($0 != "" && $0 !~ /^#/) p[tolower($0)]; next }
    { f = tolower($0); for (x in p) if (f == x || index(f, x "/") == 1) { print; break } }' "$W/prot" -)"
fi
[ -z "$prot" ] || printf '%s\n' "$prot" | sed 's/^/READ AGAIN (protected, and the base changed it too): /'
if [ -n "$bad" ]; then echo "DIFFERENT: $same of $total the same, $(wc -w <<<"$bad" | tr -d ' ') back to the reviewer (above)"; exit 1; fi
if [ -n "$prot" ]; then echo "DIFFERENT: $same of $total the same, but a protected file changed underneath: read it again"; exit 1; fi
[ "$total" -gt 0 ] || die "nothing to compare but changelog, kit number and test-line limit"
echo "SAME $same of $total"
