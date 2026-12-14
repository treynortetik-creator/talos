#!/usr/bin/env bash
# Publishes apps/nyx to the Nyx mirror repository: a subtree split of apps/nyx, pushed as a fast-forward of the mirror's main.
# apps/nyx in this repository is the only place Nyx code changes; the mirror is publish-only.
# This script is the only way to publish Nyx.
#
# Usage: scripts/nyx-mirror.sh check  [--ref <ref>] [--no-fetch]
#        scripts/nyx-mirror.sh push   [--ref <ref>] [--no-fetch]
#        scripts/nyx-mirror.sh cutover --expect <mirror-sha> [--ok] [--ref <ref>] [--no-fetch]
#
#   check    prints the split sha, the mirror main sha, whether their trees are equal, and one verdict:
#            in-sync (mirror main == split), behind (mirror main is an ancestor of the split, or the mirror is empty: a push
#            is a fast-forward), or diverged (neither: a push is refused).
#   push     check, then pushes <split>:refs/heads/main only when the verdict is behind. Never forces.
#            in-sync does nothing (exit 0). diverged refuses (exit 1).
#   cutover  the one-time history switch. Refuses unless the split's tree equals the mirror main's tree and the mirror main is
#            exactly <mirror-sha>; then force-pushes with a lease on that sha. Without --ok it only says what it would do.
#            The owner's delegate must approve each run of cutover with --ok.
#
# The push runs from a throwaway scratch repo (made with mktemp, removed on exit), never from this checkout: this repository's
# pre-push hook would read the split's paths as paths of this repository. The content is already gated by landing on main.
# Four guards, each a refusal:
#   g1  the commit split must be on origin/main (an ancestor of it, after the fetch). Never a working tree or a side branch.
#   g2  the split's tree must equal apps/nyx at that commit.
#   g3  pushes are fast-forward only; only cutover (explicit --expect and --ok, equal trees, lease on the sha) replaces history.
#   g4  the mirror URL must end in nyx or nyx.git, have no query, fragment, whitespace or control character, and must not be this
#       repository or its origin: local URLs are compared as repositories (resolved git dirs), others as normalised URLs.
#
# Before any network step the script refuses a url.<base>.insteadOf or pushInsteadOf rule that covers the mirror URL, and makes a
# relative local mirror path absolute once. Its refs/nyx-mirror/*-<pid> refs and the scratch repo are removed on exit.
# The mirror is read from NYX_MIRROR_URL, else from `git config talos.nyxMirror`. With neither, exit 2.
# <ref> defaults to origin/main. Unless --no-fetch is given (tests, offline use), `git fetch origin main` runs first, and a
# failed fetch stops the run: a stale split is never judged. A mirror that cannot be reached is an error, not an empty mirror.
# Exit codes: 0 done or nothing to do, 1 refused or failed, 2 usage or no mirror configured.
set -u

die() { printf '%s\n' "$1" >&2; exit "${2:-1}"; }

cmd="${1:-}"
[ $# -gt 0 ] && shift
ref="origin/main"
expect=""
ok=0
fetch=1
while [ $# -gt 0 ]; do
  case "$1" in
    --ref) [ $# -ge 2 ] || die "--ref needs a value" 2; ref="$2"; shift 2 ;;
    --expect) [ $# -ge 2 ] || die "--expect needs a value" 2; expect="$2"; shift 2 ;;
    --ok) ok=1; shift ;;
    --no-fetch) fetch=0; shift ;;
    *) die "unknown argument: $1" 2 ;;
  esac
done
case "$cmd" in check | push | cutover) ;; *) die "usage: nyx-mirror.sh check|push|cutover [--ref <ref>] [--no-fetch] [--expect <mirror-sha> --ok]" 2 ;; esac
case "$ref" in -*) die "refused: the ref \"$ref\" starts with a dash" 2 ;; esac

url="${NYX_MIRROR_URL:-}"
[ -n "$url" ] || url="$(git config talos.nyxMirror 2>/dev/null || true)"
[ -n "$url" ] || die "no mirror configured: set NYX_MIRROR_URL or git config talos.nyxMirror" 2
if [ "$cmd" = cutover ] && [ -z "$expect" ]; then die "cutover needs --expect <mirror-sha>" 2; fi
# R3-3: the last-segment check below reads the whole string, so a query, a fragment or a blank would hide a different path
case "$url" in
  *[[:space:][:cntrl:]]* | *\?* | *\#*) die "refused: the mirror URL must have no query, fragment, whitespace or control character" 1 ;;
esac

# R2-2: a local path is made absolute once, here, against the caller's directory; every step below uses that one string.
# A URL is remote when it has scheme:// or a colon before the first slash (user@host:path); anything else is a local path.
url="${url%/}"
url_raw="$url"
case "$url" in
  *://*) ;;
  *)
    case "${url%%/*}" in
      *:*) ;;
      *)
        url_dir="$(dirname -- "$url")"
        url_base="$(basename -- "$url")"
        [ -e "$url" ] || die "refused: the local mirror path $url does not exist" 1
        url_dir="$(cd "$url_dir" 2>/dev/null && pwd -P)" || die "refused: the local mirror path $url does not exist" 1
        url="${url_dir%/}/$url_base"
        ;;
    esac
    ;;
esac
# the per-run names of the refs made in this checkout, and the scratch repo, are removed by this one trap
split_ref="refs/nyx-mirror/split-$$"
main_ref="refs/nyx-mirror/main-$$"
scratch=""
cleanup() {
  git update-ref -d "$split_ref" 2>/dev/null
  git update-ref -d "$main_ref" 2>/dev/null
  if [ -n "$scratch" ]; then rm -rf -- "$scratch"; fi
}
trap cleanup EXIT
# git subtree wants the top of the work tree
cd "$(git rev-parse --show-toplevel 2>/dev/null)" 2>/dev/null || die "not inside a git work tree" 2

# g4: only the Nyx repository
trimmed="${url%/}"
case "${trimmed##*/}" in
  nyx | nyx.git) ;;
  *) die "refused: the mirror URL must end in nyx or nyx.git" 1 ;;
esac
# R3-1: compare repositories, never path strings: a symlinked temp root spells one repository two ways.
# repo_dirs <url> prints the resolved git dir and common dir of a local repository (a plain path or file://), one per line,
# or nothing when the URL is not local or is not a repository.
repo_dirs() {
  rd_path="$1"
  case "$rd_path" in
    file://*) rd_path="${rd_path#file://}" ;;
    *://*) return 0 ;;
    *) case "${rd_path%%/*}" in *:*) return 0 ;; esac ;;
  esac
  [ -d "$rd_path" ] || return 0
  rd_git="$(git -C "$rd_path" rev-parse --absolute-git-dir 2>/dev/null)" || return 0
  rd_common="$(cd "$rd_git" 2>/dev/null && cd "$(git rev-parse --git-common-dir 2>/dev/null)" 2>/dev/null && pwd -P)" || rd_common=""
  rd_git="$(cd "$rd_git" 2>/dev/null && pwd -P)" || return 0
  printf '%s\n' "$rd_git"
  [ -z "$rd_common" ] || printf '%s\n' "$rd_common"
}
# norm_url <url>: a trailing slash and .git removed, the host lowercased (scheme://[user@]host/path or host:path)
norm_url() {
  nu="${1%/}"
  nu="${nu%.git}"
  nu="${nu%/}"
  case "$nu" in
    *://*) nu_head="${nu%%://*}://"; nu_rest="${nu#*://}"; nu_auth="${nu_rest%%/*}"; nu_tail="${nu_rest#"$nu_auth"}" ;;
    *:*) nu_head=""; nu_auth="${nu%%:*}"; nu_tail="${nu#"$nu_auth"}" ;;
    *) printf '%s\n' "$nu"; return 0 ;;
  esac
  nu_auth="$(printf '%s' "$nu_auth" | tr '[:upper:]' '[:lower:]')"
  printf '%s\n' "$nu_head$nu_auth$nu_tail"
}
own_common="$(cd "$(git rev-parse --git-common-dir)" 2>/dev/null && pwd -P)" || die "not inside a git repository" 2
origin_url="$(git remote get-url origin 2>/dev/null || true)"
mirror_dirs="$(repo_dirs "$trimmed")"
if [ -n "$mirror_dirs" ]; then
  origin_dirs="$(repo_dirs "$origin_url")"
  nl='
'
  while IFS= read -r d; do
    [ -n "$d" ] || continue
    if [ "$d" = "$own_common" ]; then die "refused: the mirror URL resolves to this repository's own git dir" 1; fi
    case "$nl$origin_dirs$nl" in *"$nl$d$nl"*) die "refused: the mirror URL is this repository's origin (the same repository)" 1 ;; esac
  done <<< "$mirror_dirs"
fi
if [ -n "$origin_url" ] && [ "$(norm_url "$origin_url")" = "$(norm_url "$trimmed")" ]; then die "refused: the mirror URL is this repository's origin URL" 1; fi

# R2-1: a url.<base>.insteadOf or pushInsteadOf rule that covers the mirror URL would send a step to a repository g4 did not
# check. Refuse it, as seen from this checkout and as seen from the scratch repo, before any network step.
scratch="$(mktemp -d)" || die "could not make a scratch directory"
git init -q --bare "$scratch" || die "could not make the scratch repository"
# R3-2: the rules are read as NUL-separated records, key newline value, so a space in a base URL cannot shift the value.
# An empty value matches every URL, as git applies it. Both spellings of the mirror URL (as given, as made absolute) are tried.
refuse_rewrite() {
  nl='
'
  while IFS= read -r -d '' rec; do
    key="${rec%%"$nl"*}"
    val=""
    case "$rec" in *"$nl"*) val="${rec#*"$nl"}" ;; esac
    for u in "$url" "$url_raw"; do
      case "$u" in "$val"*) printf '%s\n' "refused: the git config rule $key = $val rewrites the mirror URL" >&2; return 1 ;; esac
    done
  done < <("$@" config -z --get-regexp '^url\..*\.(insteadof|pushinsteadof)$' 2>/dev/null)
  return 0
}
refuse_rewrite git || exit 1
refuse_rewrite git -C "$scratch" || exit 1
[ "$(git ls-remote --get-url "$url")" = "$url" ] || die "refused: git would reach a different URL than $url from this checkout" 1
[ "$(git -C "$scratch" ls-remote --get-url "$url")" = "$url" ] || die "refused: git would reach a different URL than $url from the scratch repository" 1

if [ "$fetch" -eq 1 ]; then
  git fetch --quiet origin main || die "refused: git fetch origin main failed; not judging a stale split (use --no-fetch to skip)"
fi

commit="$(git rev-parse --verify --quiet "$ref^{commit}")" || die "refused: $ref is not a commit" 1
# g1: only what is on origin/main
git rev-parse --verify --quiet "origin/main^{commit}" >/dev/null || die "refused: there is no origin/main to check $ref against" 1
git merge-base --is-ancestor "$commit" origin/main || die "refused: $ref ($commit) is not on origin/main" 1

echo "splitting apps/nyx from $commit (this can be slow on a long history)..."
split="$(git subtree split --prefix=apps/nyx "$commit")" || die "subtree split failed for $ref"
[ -n "$split" ] || die "subtree split gave nothing: does apps/nyx exist at $ref?"
# g2: the split is exactly apps/nyx at that commit
split_tree="$(git rev-parse "$split^{tree}")"
nyx_tree="$(git rev-parse "$commit:apps/nyx")" || die "refused: no apps/nyx at $commit"
[ "$split_tree" = "$nyx_tree" ] || die "refused: the split's tree ($split_tree) is not apps/nyx at $commit ($nyx_tree)" 1

mirror="none"
mirror_tree="none"
heads="$(git ls-remote "$url" refs/heads/main)" || die "mirror unreachable: git ls-remote failed for $url" 1
if [ -n "$heads" ]; then
  git fetch -q "$url" "+refs/heads/main:$main_ref" || die "could not fetch the mirror main"
  mirror="$(git rev-parse "$main_ref")"
  mirror_tree="$(git rev-parse "$mirror^{tree}")"
fi

if [ "$mirror" = none ]; then
  verdict=behind
elif [ "$mirror" = "$split" ]; then
  verdict=in-sync
elif git merge-base --is-ancestor "$mirror" "$split"; then
  verdict=behind
else
  verdict=diverged
fi
if [ "$split_tree" = "$mirror_tree" ]; then trees=equal; else trees=different; fi

echo "split:  $split"
echo "mirror: $mirror"
echo "split tree:  $split_tree"
echo "mirror tree: $mirror_tree"
echo "trees: $trees"
echo "verdict: $verdict"

# Pushes come from the scratch bare repo made above; it holds only the split commit and has no hooks. Only the exact mktemp path is removed.
scratch_push() {
  git update-ref "$split_ref" "$split"
  git -C "$scratch" fetch -q "$own_common" "+$split_ref:refs/heads/split" || die "could not copy the split into the scratch repository"
  git -C "$scratch" -c core.hooksPath=/dev/null push "$@"
}

case "$cmd" in
  check) exit 0 ;;
  push)
    case "$verdict" in
      in-sync) echo "nothing to push"; exit 0 ;;
      diverged) die "refused: the mirror main is not an ancestor of the split. If this is the one-time history switch, see: nyx-mirror.sh cutover" 1 ;;
    esac
    scratch_push "$url" "$split:refs/heads/main" || die "push failed"
    echo "pushed $split"
    ;;
  cutover)
    [ "$mirror" != none ] || die "refused: the mirror has no main to replace; use push" 1
    [ "$split_tree" = "$mirror_tree" ] || die "refused: trees differ (split $split_tree, mirror $mirror_tree)" 1
    [ "$mirror" = "$expect" ] || die "refused: the mirror main is $mirror, not the expected $expect" 1
    if [ "$ok" -ne 1 ]; then
      echo "would run: git push --force-with-lease=refs/heads/main:$expect <mirror> $split:refs/heads/main (add --ok to do it)"
      exit 0
    fi
    scratch_push --force-with-lease="refs/heads/main:$expect" "$url" "$split:refs/heads/main" || die "cutover push failed"
    echo "cut over: mirror main is now $split"
    ;;
esac
