#!/usr/bin/env bash
# The total of test lines may only go down (specs: the owner, 2026-12-23). scripts/test-lines.txt holds the most there may be; whoever
# lands lowers it to today's count. Counted: *.test.ts, *.test.tsx and Swift files under a Tests/ folder, tracked or new.
#   scripts/test-lines.sh             the count
#   scripts/test-lines.sh --check [<base>]   exit 3 when the count is over the number, 1 when the number is over the base's or unreadable
set -uo pipefail
cd "$(git rev-parse --show-toplevel)" || exit 2
F=scripts/test-lines.txt
list="$(mktemp)" || exit 2
trap 'rm -f "$list"' EXIT
git ls-files -z --cached --others --exclude-standard -- '*.test.ts' '*.test.tsx' ':(glob)**/Tests/**/*.swift' > "$list" || exit 2
n="$(LC_ALL=C sort -zu "$list" | perl -0ne 'chomp; next if -l $_ || !-f $_; open my $h, "<", $_ or die "$_: $!\n"; { local $/ = "\n"; $n++ while <$h>; } END { print $n + 0 }')" || exit 2
[ "${1:-}" = --check ] || { echo "$n"; exit 0; }
num() { case "$1" in '' | *[!0-9]*) return 1 ;; esac; }
base=""
[ -z "${2:-}" ] || base="$(git show "$2:$F" 2>/dev/null)" || base="" # the first landing of this check has none
max="$(cat "$F" 2>/dev/null)" || max=""
num "$max" || { echo "test lines: $F is missing or holds no number; put $n in it" >&2; exit 1; }
if num "$base" && [ "$max" -gt "$base" ]; then
  echo "test lines: $F was raised from $base to $max. It may only go down: put $base back and delete weaker tests to make room." >&2
  exit 1
fi
if [ "$n" -gt "$max" ]; then
  echo "test lines: this change makes $n lines of tests, $((n - max)) more than the $max allowed ($F). Delete a weaker test to make room, or leave the new one out." >&2
  exit 3
fi
[ "$n" -eq "$max" ] || echo "test lines: $n, $((max - n)) under the limit; lower $F to $n when this lands"
