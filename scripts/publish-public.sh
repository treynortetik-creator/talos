#!/usr/bin/env bash
# The fresh public snapshot, up to the push and never past it. Run it on the machine that keeps the private personal-data
# list (scripts/personal-denylist.txt), from a clean checkout of origin/main, or of any older commit of origin/main (a release
# cut while main moves on; origin/green, the five-green commit CI keeps at refs/heads/green, is one): every such HEAD, main's
# tip too, must carry
# five local-ci successes (check mod image desktop mobile, the newest of each "passed on ..." or, but for check,
# "skipped: no <job> inputs changed since <sha>"; check's also says "(release)", or nightly-ci/check is green), read with gh from the CI repo (origin's GitHub name, or
# PUBLISH_CI_REPO=OWNER/NAME). Any other HEAD is refused:
#
#   scripts/publish-public.sh [--parent TAG] PUBLIC_REPO_URL WORKDIR
#
#   1. refuses unless the private list is there (here, in the main checkout, or named in PUBLISH_PRIVATE_LIST): only that
#      machine can check everything the snapshot carries
#   2. runs the privacy check on this checkout (the generic list and the private one): a hit stops it
#      and refuses a provider token shape in any tracked file (check-token-shapes.sh), which GitHub push protection would refuse on the public repository
#   3. writes the export (export-public.sh: the excluded paths left out, the export checked) to WORKDIR/export
#      Steps 2 to 4 always use the NEWEST rules: export-public.sh (its EXCLUDE list), check-no-personal.sh and the generic
#      denylist are read from origin/main's tip, not from the commit being published, so a path or rule added to main later
#      applies to an older commit's tree too. If main's copies cannot be read, it refuses.
#   4. runs the privacy check again on that exported folder, every file read (CHECK_ALL_FILES=1): what would be published
#   5. clones PUBLIC_REPO_URL to WORKDIR/public, checks out the parent release there (--parent TAG, else the newest mac-v* tag
#      by version order among plain mac-v<x>.<y>.<z> tags, else main when there is none: release cuts never move main, so
#      building on main would make siblings of the releases and the app updater refuses a release that does not descend from
#      the one before), refuses a HEAD older than the Talos-Source of the NEWEST release (newest tag and public main, whatever
#      --parent chose), replaces its whole tree with the export (its .git kept) and stages that
#      On a release parent it also checks the kit: the parent's kit/ against the export's, staged by plugin-release.py's own rules
#      (scripts/kit-version-check.py --base-tree), and refuses when they differ and kit/VERSION is the same (#1893)
#   6. prints what the snapshot changes: counts added / changed / removed, the removed files, and every NEW file (public
#      for the first time) grouped by top-level folder with counts, before the push commands
# Then it stops and prints the commands that publish it: a commit with a changelog message, then, on a release parent, a tag
# and the push of that tag (public main does not move), else the push of main. It never commits, tags or pushes; WORKDIR is left for a look.
# The snapshot commit names the private commit it was made from in a trailer, `Talos-Source: <private sha>`: a commit-msg hook in
# the clone adds it to whatever message the commit is given (replacing one already there). A Mac release names the public commit,
# and apps/desktop/scripts/release-publish.sh follows this trailer back to the private commit whose CI must be green.
#
# Exit codes: 0 success, 1 a privacy check or a step failed, 2 bad usage or a refused start, 3 changed export rules.
set -euo pipefail

die() { echo "publish-public: $1" >&2; exit "${2:-2}"; }
# A cut needs the snapshot commit to sign the app while CI runs. Only --check and the ordinary path may clear it for publication.
# --prepare-unlanded is --prepare for a commit that is not on main yet but holds main's tip (release-cut.sh prepare).
# --same-rules only says whether a snapshot prepared earlier was checked by today's rules and private list (exit 3: no). --check asks that too,
# and then runs the private check over the snapshot itself (exit 4: the commit's message, so the release notes, did not pass).
MODE=publish UNLANDED=0
case "${1:-}" in
  --prepare|--check|--same-rules) MODE="$1"; EXPECTED="${2:-}"; shift 2 ;;
  --prepare-unlanded) MODE=--prepare UNLANDED=1; EXPECTED="${2:-}"; shift 2 ;;
esac
PARENT_TAG=""
if [ "${1:-}" = "--parent" ]; then
  [ $# -ge 2 ] && [ -n "$2" ] || die "usage: publish-public.sh [--parent TAG] PUBLIC_REPO_URL WORKDIR"
  PARENT_TAG="$2"
  shift 2
fi
[ $# -eq 2 ] || die "usage: publish-public.sh [--parent TAG] PUBLIC_REPO_URL WORKDIR"
URL="$1"
WORK="$2"
case "$WORK" in /*) ;; *) WORK="$PWD/$WORK" ;; esac

# the public commit's identity is set in the clone; identity variables in this shell would override it
for v in GIT_AUTHOR_NAME GIT_AUTHOR_EMAIL GIT_COMMITTER_NAME GIT_COMMITTER_EMAIL; do
  [ -z "${!v:-}" ] || die "$v is set in this shell and would override the public commit's identity: unset it. Nothing was done."
done

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="$(git -C "$HERE/.." rev-parse --show-toplevel)" || die "this script must run from a checkout of the repository"

# 1. the private list and the private docs
# shellcheck source=scripts/private-list.sh
. "$HERE/private-list.sh"
private_list "$SRC" ||
  die "no private list (scripts/personal-denylist.txt here or in the main checkout, or PUBLISH_PRIVATE_LIST): run this on the machine that keeps it. Nothing was done."
LIST="$PRIVATE_LIST" DOCS="$PRIVATE_DOCS"
COMMON="$(git -C "$SRC" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || COMMON=""

# what the private list and docs say now: a snapshot checked by an older list is not good enough for the public repo
PRIVATE_SUM="$({ cat "$LIST"; printf '\n%s\n' "$DOCS"; for f in personal-denylist.txt private-docs.txt; do [ ! -f "$HERE/$f" ] || cat "$HERE/$f"; done; } | shasum -a 256 | cut -d' ' -f1)"
# only a clean checkout of main as origin has it, or of an older commit of main with five local-ci successes (below)
git -C "$SRC" fetch --quiet origin +refs/heads/main:refs/remotes/origin/main 2>/dev/null || die "could not fetch origin main. Nothing was done."
HEAD_SHA="$(git -C "$SRC" rev-parse HEAD)"
# full ref names: a local tag or branch called "origin/main" must never stand in for the fetched one
# main's tip is not exempt: every HEAD needs the five local-ci successes. Any commit already on main is allowed (origin/green, which
# ci-runner.sh moves to a five-green commit of main, is one; a release cut from main while main moves on is another).
# green itself is not required: it can lag a release cut by hours. (The same rule as apps/desktop/scripts/release-publish.sh.)
if [ "$UNLANDED" = 1 ]; then
  git -C "$SRC" merge-base --is-ancestor refs/remotes/origin/main "$HEAD_SHA" || die "HEAD does not hold origin/main's tip: it cannot land as it is. Nothing was done."
elif [ "$MODE" != --same-rules ]; then
  git -C "$SRC" merge-base --is-ancestor "$HEAD_SHA" refs/remotes/origin/main ||
    die "HEAD is not on origin/main: check out a commit of main first. Nothing was done."
fi
[ "$MODE" = publish ] || [ "$HEAD_SHA" = "$EXPECTED" ] || die "the checkout moved during the cut"
if [ "$MODE" != --prepare ] && [ "$MODE" != --same-rules ]; then
  CIREPO="${PUBLISH_CI_REPO:-$(git -C "$SRC" remote get-url origin 2>/dev/null | sed -nE 's#^(https://github\.com/|git@github\.com:)([^/]+/[^/]+)$#\2#p' | sed 's/\.git$//')}"
  [[ "$CIREPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] ||
    die "the CI repository is unknown (PUBLISH_CI_REPO=OWNER/NAME). Nothing was done."
  command -v gh >/dev/null || die "gh is needed to read its CI statuses. Nothing was done."
  echo "publish-public: reading the CI statuses of ${HEAD_SHA:0:7} on $CIREPO"
  ROWS="$(GH_PROMPT_DISABLED=1 gh api --paginate "repos/$CIREPO/commits/$HEAD_SHA/statuses?per_page=100" --jq '.[] | [.context, .state, .description] | @tsv' </dev/null 2>/dev/null)" ||
    die "could not read the CI statuses of ${HEAD_SHA:0:7} on $CIREPO. Nothing was done."
  # shellcheck source=scripts/release-carry.sh
  . "$HERE/release-carry.sh"
  CARRIED=" $(carry_jobs "$SRC" "$HEAD_SHA" "$CIREPO" check mod image desktop mobile nyx | cut -d' ' -f1 | tr '\n' ' ')" || die "a job in RELEASE_CUT_CARRY does not hold (above). Nothing was done."
  for job in check mod image desktop mobile; do
    case "$CARRIED" in *" $job "*) continue ;; esac
    # a here-string, not a pipe: awk stops at the first match, and a writer still feeding it older rows would die of
    # SIGPIPE, which pipefail and set -e turn into the whole script exiting 141 (Q-PPS)
    row="$(awk -F'\t' -v c="local-ci/$job" '$1 == c { print; exit }' <<<"$ROWS")"
    [ -n "$row" ] || die "${HEAD_SHA:0:7} is not five-green: no local-ci/$job status. Nothing was done."
    state="$(printf '%s' "$row" | cut -f2)" desc="$(printf '%s' "$row" | cut -f3)"
    [ "$state" = success ] || die "${HEAD_SHA:0:7} is not five-green: local-ci/$job is $state. Nothing was done."
    case "$desc" in
      "passed on "*) ;;
      "skipped: no $job inputs changed since "*)
        [ "$job" != check ] && [[ "${desc##* since }" =~ ^[0-9a-f]{7,40}$ ]] || die "${HEAD_SHA:0:7} is not five-green: local-ci/$job was skipped, not passed. Nothing was done." ;;
      "skipped (no desktop changes)" | "skipped (no mobile changes)")
        # the path gates' own wording ("skipped (no desktop changes)"): a release run must never take it (#2068)
        die "${HEAD_SHA:0:7} is not five-green: local-ci/$job was skipped in a release run (\"$desc\"), a path gate the release should not use (#2068): rerun desktop,mobile with release=true. Nothing was done." ;;
      *) die "${HEAD_SHA:0:7} is not five-green: local-ci/$job says \"$desc\", not a pass. Nothing was done." ;;
    esac
  done
  # a plain landing-gate run leaves out the two longest installer tests: check must carry the "(release)" mark of a release=true run,
  # or that night's nightly-ci/check (which runs them) must be green on this commit
  [[ "$CARRIED" == *" check "* ]] || case "$(awk -F'\t' '$1 == "local-ci/check" { print $3; exit }' <<<"$ROWS")" in
    *" (release)"*) ;;
    *) [ "$(awk -F'\t' '$1 == "nightly-ci/check" { print $2; exit }' <<<"$ROWS")" = success ] ||
      die "${HEAD_SHA:0:7} is not release-green: local-ci/check has no \"(release)\" mark and nightly-ci/check is not green on it. Nothing was done." ;;
  esac
fi
[ -z "$(git -C "$SRC" status --porcelain --untracked-files=no)" ] || die "the checkout has uncommitted changes. Nothing was done."
# never the private repository itself
[ "$URL" != "$(git -C "$SRC" remote get-url origin)" ] && [ "$URL" != "$SRC" ] && [ "$URL" != "$COMMON" ] ||
  die "$URL is this private repository, not the public one. Nothing was done."

RULE_FILES=(export-public.sh check-no-personal.sh check-token-shapes.sh denylist.generic.txt kit-version-check.py)
# main's rules would be the older ones here, and --check refuses the snapshot once the commit is on main
[ "$UNLANDED" = 0 ] || git -C "$HERE" diff --quiet refs/remotes/origin/main "$HEAD_SHA" -- "${RULE_FILES[@]}" ||
  die "this version changes the public export rules, so it can only be built once it is on main. Nothing was done."
if [ "$MODE" = --check ] || [ "$MODE" = --same-rules ]; then
  [ "$(sed -n 2p "$WORK/rules")" = "$PRIVATE_SUM" ] || die "the private personal-data list changed since the snapshot was made" 3
  git -C "$HERE" diff --quiet "$(sed -n 1p "$WORK/rules")" refs/remotes/origin/main -- "${RULE_FILES[@]}" || {
    [ "$?" = 1 ] || die "could not compare the public export rules"
    die "the public export rules changed since the snapshot was made" 3
  }
  [ "$MODE" = --check ] || exit 0
fi
[ "$MODE" != --check ] && [ -e "$WORK" ] && [ -n "$(ls -A "$WORK" 2>/dev/null)" ] && die "$WORK is not empty: give a new folder. Nothing was done."
# inside the checkout? walk WORKDIR's existing ancestors and compare files (-ef: real paths, case, symlinks); no ".."
case "/$WORK/" in */../* | */./*) die "$WORK has a . or .. part: give a plain absolute folder. Nothing was done." ;; esac
a="$WORK"
while :; do
  [ -e "$a" ] && [ "$a" -ef "$SRC" ] && die "$WORK is inside this checkout: give a folder outside it. Nothing was done."
  [ "$a" = / ] && break
  a="$(dirname "$a")"
done

# The newest rules, whatever commit is published: the export script (its EXCLUDE list), the privacy check, the generic
# denylist and the kit version check (#1893) are read from origin/main's tip, never from the checked-out commit. A path excluded, or a rule added, after an older
# commit was made then still applies to that commit's tree. Anything unreadable refuses: never publish on older rules.
RULES="$(mktemp -d "${TMPDIR:-/tmp}/publish-rules.XXXXXX")" || die "could not make a folder for main's scripts. Nothing was done."
trap 'rm -rf "$RULES"' EXIT
RULE_SHA="$(git -C "$SRC" rev-parse refs/remotes/origin/main)"
for f in "${RULE_FILES[@]}"; do
  git -C "$SRC" show "$RULE_SHA:scripts/$f" > "$RULES/$f" 2>/dev/null && [ -s "$RULES/$f" ] ||
    die "could not read scripts/$f from origin/main's tip: the newest rules are needed. Nothing was done."
done
# check-no-personal.sh reads exactly three files beside itself: the generic denylist (taken from main above) and the two gitignored
# private files, personal-denylist.txt and private-docs.txt. The checkout's own copies of those two are overlaid here, so the
# check sees what it saw when it ran from the checkout, whatever PUBLISH_PRIVATE_LIST names.
for f in personal-denylist.txt private-docs.txt; do
  [ ! -f "$HERE/$f" ] || cp "$HERE/$f" "$RULES/$f"
done
echo "publish-public: rules (export list, privacy check, denylists) from origin/main's tip $(git -C "$SRC" rev-parse --short refs/remotes/origin/main)"

check() { # $1 = folder; the rest: extra environment for the check
  local root="$1"; shift
  env "$@" CHECK_EXTRA_RULES="$LIST" CHECK_PRIVATE_DOCS="$DOCS" bash "$RULES/check-no-personal.sh" "$root"
}

# --check, right before the first public push: today's private check once more over exactly what goes out, the commit's tree and its
# message, whatever was compared above (a line added to a listed private doc changes neither the list nor the doc's path)
if [ "$MODE" = --check ]; then
  mkdir "$RULES/tree" "$RULES/message" && GIT_INDEX_FILE="$RULES/index" git -C "$WORK/public" read-tree HEAD &&
    GIT_INDEX_FILE="$RULES/index" git -C "$WORK/public" checkout-index -a --prefix="$RULES/tree/" &&
    git -C "$WORK/public" log -1 --format=%B | sed -E '/^Talos-Source: [0-9a-f]{40}$/d' > "$RULES/message/message.txt" ||
    die "could not read the snapshot to check it once more. Nothing was pushed."
  for d in tree message; do # it names the file and line, never the word
    found="$(check "$RULES/$d" CHECK_ALL_FILES=1 CHECK_NO_GIT=1 2>&1)" ||
      die "the privacy check now finds something in the snapshot's $d: $(grep -v 'check-no-personal: FAILED' <<<"$found" | head -1). Nothing was pushed." "$([ $d = tree ] && echo 1 || echo 4)"
  done
  exit 0
fi

echo "== 2/6 the privacy check on this checkout ($(git -C "$SRC" rev-parse --short HEAD))"
check "$SRC" || die "the privacy check found something in this checkout (above): fix it on main first. Nothing was exported." 1
# no provider token shape in any tracked file: GitHub push protection on the public repository refuses one (main's copy of the scanner, like the other rules)
(cd "$SRC" && bash "$RULES/check-token-shapes.sh") ||
  die "a provider token shape sits in this checkout (above): build the value at run time, on main first. Nothing was exported." 1

echo "== 3/6 the export"
mkdir -p "$WORK"
[ "$MODE" != --prepare ] || printf '%s\n%s\n' "$RULE_SHA" "$PRIVATE_SUM" > "$WORK/rules"
EXPORT_SOURCE="$SRC" bash "$RULES/export-public.sh" "$WORK/export" || die "export-public.sh failed (above)." 1
# the export copied the checkout as it is now: it must still be the commit checked above, and clean
[ "$(git -C "$SRC" rev-parse HEAD)" = "$HEAD_SHA" ] && [ -z "$(git -C "$SRC" status --porcelain --untracked-files=no)" ] ||
  die "the checkout moved or changed while the export ran: run it again. Nothing was staged." 1

echo "== 4/6 the privacy check on the exported folder, every file"
check "$WORK/export" CHECK_ALL_FILES=1 CHECK_NO_GIT=1 ||
  die "the privacy check found something in the export (above). Nothing was staged." 1

echo "== 5/6 the public repository, its tree replaced by the export"
git clone --quiet -- "$URL" "$WORK/public" || die "could not clone $URL." 1
# whatever the URL's spelling: a clone that holds this checkout's commit is the private repository, not the public one
if git -C "$WORK/public" cat-file -e "${HEAD_SHA}^{commit}" 2>/dev/null; then
  die "$URL holds this checkout's commit: it is the private repository, not the public one. Nothing was staged." 2
fi
# the newest release: plain mac-v<major>.<minor>.<patch> tags only (a release candidate or a stray tag is never one), by version
NEWEST_TAG="$(git -C "$WORK/public" tag -l 'mac-v*' | grep -E '^mac-v[0-9]+\.[0-9]+\.[0-9]+$' | sort -V | tail -n 1 || true)"
# the snapshot's parent is the previous release, not main: --parent names its tag, else the newest mac-v* tag by version
# (sort -V, not by date), else main when the public repository has no such tag. A named tag that is missing is an error.
if [ -n "$PARENT_TAG" ]; then
  git -C "$WORK/public" rev-parse --verify --quiet "refs/tags/$PARENT_TAG^{commit}" >/dev/null ||
    die "the public repository has no tag $PARENT_TAG (--parent). Nothing was staged." 2
else
  PARENT_TAG="$NEWEST_TAG"
fi
if [ -n "$PARENT_TAG" ]; then
  git -C "$WORK/public" checkout --quiet --detach "refs/tags/$PARENT_TAG^{commit}" ||
    die "could not check out the parent release $PARENT_TAG. Nothing was staged." 1
  echo "publish-public: the snapshot's parent is $PARENT_TAG ($(git -C "$WORK/public" rev-parse --short HEAD))"
else
  echo "publish-public: no mac-v* tag in the public repository: the snapshot's parent is main"
fi
# never backwards: a public snapshot names the private commit it was made from (Talos-Source); a HEAD older than that commit
# would roll the public code back to what it already moved past. It is compared with the NEWEST release (the newest tag, and
# public main's head), whatever --parent chose, so an older parent cannot ship older code. The same commit again, or one the
# private repository does not hold (an older layout, a rewritten history), is let through.
for ref in ${NEWEST_TAG:+"refs/tags/$NEWEST_TAG^{commit}"} refs/remotes/origin/main; do
  # an empty public repository has no head; a ref that is missing reads as nothing
  PREV_SOURCE="$({ git -C "$WORK/public" log -1 --format='%(trailers:key=Talos-Source,valueonly,separator=%x20)' "$ref" -- 2>/dev/null || true; } | tr -d '[:space:]')"
  if [[ "$PREV_SOURCE" =~ ^[0-9a-f]{40}$ ]] && [ "$PREV_SOURCE" != "$HEAD_SHA" ] &&
    git -C "$SRC" cat-file -e "${PREV_SOURCE}^{commit}" 2>/dev/null &&
    git -C "$SRC" merge-base --is-ancestor "$HEAD_SHA" "$PREV_SOURCE"; then
    die "${HEAD_SHA:0:7} is older than the public snapshot's source (${PREV_SOURCE:0:7}): publishing it would move the public code backwards. Nothing was staged." 2
  fi
done
# the kit must not change under the kit version of the release it follows (#1893): the parent release's kit (the tree that really shipped, still checked
# out in the public clone) against the export's, staged by the export's own plugin-release.py (what ships). An existing install keeps the sealed release of
# a version for good, so a changed kit with the same kit/VERSION never reaches it. The check itself is main's copy in $RULES, like the other rules: the
# published commit may be an older five-green ancestor of main whose copy is missing or old. A parent with no kit/ (the first release, or a public
# repository from before the kit) has nothing to compare with, and says so. Nothing is staged on drift.
if [ -n "$PARENT_TAG" ] && [ -d "$WORK/public/kit" ]; then
  echo "publish-public: kit check against $PARENT_TAG"
  env PYTHONDONTWRITEBYTECODE=1 python3 -B -I "$RULES/kit-version-check.py" --base-tree "$WORK/public" --tree "$WORK/export" ||
    die "the kit differs from $PARENT_TAG with the same kit/VERSION, or could not be checked (above): raise kit/VERSION, or fix the check. Nothing was staged." 2
elif [ -n "$PARENT_TAG" ]; then
  echo "publish-public: kit check skipped: $PARENT_TAG has no kit/"
fi
find "$WORK/public" -mindepth 1 -maxdepth 1 ! -name .git -exec rm -rf {} +
cp -R "$WORK/export/." "$WORK/public/"
git -C "$WORK/public" add -A --force # the export holds tracked files only: none of them may be dropped by an ignore rule
# the commit's identity: the one the last public snapshot used (or PUBLISH_AUTHOR="Name <email>"), never this machine's
AUTHOR="${PUBLISH_AUTHOR:-$(git -C "$WORK/public" log -1 --format='%an <%ae>' 2>/dev/null || true)}"
case "$AUTHOR" in
  ?*' <'?*'@'?*'>') ;;
  *) die "no identity for the public commit (an empty public repository, or a last commit without a usable author): set PUBLISH_AUTHOR=\"Name <email>\". Staged in $WORK/public." 2 ;;
esac
AN="${AUTHOR% <*}"
AE="${AUTHOR##* <}"
AE="${AE%>}"
git -C "$WORK/public" config user.name "$AN"
git -C "$WORK/public" config user.email "$AE"
# the private commit this snapshot is made from, as a trailer on the snapshot commit, however the commit is written
SOURCE_SHA="$HEAD_SHA"
HOOKS="$(git -C "$WORK/public" rev-parse --absolute-git-dir)/hooks"
mkdir -p "$HOOKS"
printf '#!/bin/sh
exec git interpret-trailers --in-place --if-exists replace --trailer "Talos-Source: %s" "$1"
' "$SOURCE_SHA" > "$HOOKS/commit-msg"
chmod +x "$HOOKS/commit-msg"
[ "$MODE" != --prepare ] || exit 0

echo "== 6/6 what this snapshot changes (the commit will be by: $AUTHOR)"
NS="$(git -C "$WORK/public" -c core.quotePath=false diff --cached --name-status --no-renames)"
count() { printf '%s\n' "$NS" | grep -c "^$1	" || true; }
echo "   added $(count A), changed $(count M), removed $(count D) (from $(git -C "$WORK/public" rev-parse --short HEAD 2>/dev/null || echo 'an empty repository'))"
if [ "$(count D)" != 0 ]; then
  echo "   removed:"
  printf '%s\n' "$NS" | sed -n 's/^D	/     /p'
fi
if [ "$(count A)" != 0 ]; then
  # every file that becomes public for the first time, by top-level folder: read these before the push
  echo "   NEW since the last public snapshot, by top-level folder ($(count A) files):"
  printf '%s\n' "$NS" | sed -n 's/^A	//p' | LC_ALL=C sort | awk -F/ '
    { top = (NF > 1 ? $1 "/" : "(top level)"); n[top]++; list[top] = list[top] "       " $0 "\n"; if (!(top in seen)) { seen[top] = 1; order[++k] = top } }
    END { for (i = 1; i <= k; i++) { t = order[i]; printf "     %s  %d new\n%s", t, n[t], list[t] } }'
fi
[ -n "$NS" ] || echo "   nothing: the public repository already holds exactly this tree"

if [ -n "$PARENT_TAG" ]; then
  cat <<EOF

Staged in $WORK/public, NOT committed, NOT pushed. The commit gets the trailer Talos-Source: $SOURCE_SHA (a hook in the clone).
The snapshot is built on $PARENT_TAG (a detached checkout), so public main does NOT move: only the new release tag is pushed.
To publish (after a look at the summary above; <version> is the new release's):
  git -C $(printf '%q' "$WORK/public") commit -F <changelog message file>
  git -C $(printf '%q' "$WORK/public") tag mac-v<version>
  git -C $(printf '%q' "$WORK/public") push origin refs/tags/mac-v<version>
EOF
else
  cat <<EOF

Staged in $WORK/public, NOT committed, NOT pushed. The commit gets the trailer Talos-Source: $SOURCE_SHA (a hook in the clone).
To publish (after a look at the summary above):
  git -C $(printf '%q' "$WORK/public") commit -F <changelog message file>
  git -C $(printf '%q' "$WORK/public") push origin HEAD
EOF
fi
