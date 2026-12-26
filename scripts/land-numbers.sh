#!/usr/bin/env bash
# The two numbers whoever lands sets, once, on the finished pile (builders leave them alone): the setup kit's version and the test-line limit.
#   scripts/land-numbers.sh          writes them; the lander commits
#   scripts/land-numbers.sh --dry    only says what it would write
# Kit: scripts/kit-version-check.py says whether the kit changed since the last release under the same number. If so, the last figure of
# kit/VERSION goes up by one and kit/CHANGELOG.md gets a line for it. Raised once, later kit changes ride along until the next release.
# Limit (scripts/test-lines.txt): it only goes down. It never stays over main's number, and never more than 2,000 lines above the count,
# so that small pieces still fit. A pile over the limit is refused: cut tests, or take a piece out.
# Exit: 0 done (or nothing to do); 1 over the limit; 2 it could not tell.
set -uo pipefail
die() { echo "land-numbers: $*" >&2; exit 2; }
DRY=0
case "${1:-}" in '') ;; --dry) DRY=1 ;; *) die "usage: scripts/land-numbers.sh [--dry]" ;; esac
cd "$(git rev-parse --show-toplevel 2>/dev/null)" || die "not in a git checkout"
FREE=2000
num() { case "$1" in '' | *[!0-9]*) return 1 ;; esac; }

# both are worked out before anything is written
n="$(bash scripts/test-lines.sh)" && num "$n" || die "could not count the test lines"
limit="$(cat scripts/test-lines.txt 2>/dev/null)" && num "$limit" || die "scripts/test-lines.txt holds no number"
main="$(git show origin/main:scripts/test-lines.txt 2>/dev/null)" && num "$main" || die "no test-line limit on origin/main (fetch first)"
new="$limit"
[ "$new" -le "$main" ] || new="$main"
[ "$new" -le $((n + FREE)) ] || new=$((n + FREE))
if [ "$n" -gt "$new" ]; then echo "land-numbers: $n lines of tests, $((n - new)) over the limit of $new: cut tests, or take a piece out" >&2; exit 1; fi

why="$(CI_RELEASE=1 PYTHONDONTWRITEBYTECODE=1 python3 scripts/kit-version-check.py 2>&1)"
rc=$?
kit="$(tr -d ' \r\n' <kit/VERSION)" next=""
case "$rc" in
  0) ;;
  1)
    [[ "$kit" =~ ^([0-9]+\.[0-9]+\.)([0-9]+)(-cli)?$ ]] || die "kit/VERSION is \"$kit\", not <number>.<number>.<number>-cli"
    next="${BASH_REMATCH[1]}$((10#${BASH_REMATCH[2]} + 1))${BASH_REMATCH[3]:-}"
    grep -q '^## Unreleased$' kit/CHANGELOG.md || die "kit/CHANGELOG.md has no \"## Unreleased\""
    ;;
  *) die "the kit check could not look: $why" ;;
esac

if [ "$DRY" = 0 ]; then
  [ "$new" = "$limit" ] || printf '%s\n' "$new" >scripts/test-lines.txt || die "could not write scripts/test-lines.txt"
  if [ -n "$next" ]; then
    line="- $next: the version is raised so an install that sealed $kit takes the kit changes made since."
    awk -v line="$line" '{ print } !done && /^## Unreleased$/ { print line; done = 1 }' kit/CHANGELOG.md >kit/CHANGELOG.md.new &&
      cat kit/CHANGELOG.md.new >kit/CHANGELOG.md && rm -f kit/CHANGELOG.md.new && printf '%s\n' "$next" >kit/VERSION || die "could not write the kit's version"
  fi
fi
echo "kit: ${next:+$kit -> }${next:-$kit, no raise needed}"
echo "test lines: $n, limit $limit$([ "$new" = "$limit" ] || echo " -> $new"), $((new - n)) free"
