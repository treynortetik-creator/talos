# shellcheck shell=bash
# Reads scripts/test-groups.txt (its head says what the groups are). Sourced by gate.sh, ci-affected.sh and ci-local/jobs-check.sh.
# Definitions only. TG_FILE: the list; the caller may set it first (the gate reads its own, beside gate.sh).
TG_FILE="${TG_FILE:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/test-groups.txt}"
tg() { sed -n "s/^$1 //p" "$TG_FILE"; } # tg <group>: its patterns, one a line
tg_in() { # tg_in <group> <path>: does a pattern of the group match it (the last one that matches decides; "!" says no)
  local p rc=1
  while IFS= read -r p; do
    # shellcheck disable=SC2254 # unquoted on purpose: they are patterns
    case "$p" in '!'*) case "$2" in ${p#!}) rc=1 ;; esac ;; *) case "$2" in $p) rc=0 ;; esac ;; esac
  done <<< "$(tg "$1")"
  return "$rc"
}
tg_files() { # tg_files <group> [<group to leave out>]: the group's test files in this tree, from the top
  local f
  find scripts \( -name node_modules -prune \) -o -name '*.test.ts' -type f -print | LC_ALL=C sort | while IFS= read -r f; do
    tg_in "$1" "${f#scripts/}" || continue
    [ -z "${2:-}" ] || ! tg_in "$2" "${f#scripts/}" || continue
    printf '%s\n' "$f"
  done
}
tg_skip() { # tg_skip <group> [<group to keep>]: globs for TALOS_VITEST_SKIP (vitest.config.ts), comma-separated: the patterns, or with
  # a group to keep each file by name (a glob list cannot say "but not")
  if [ -z "${2:-}" ]; then tg "$1"; else tg_files "$@" | sed 's#^scripts/##'; fi | sed 's#^#**/#' | paste -sd, -
}
