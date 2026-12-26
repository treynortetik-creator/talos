#!/usr/bin/env bash
# Waits for one thing and ends: start it in the background instead of looking again and again. Prints one line at the end.
#   scripts/wait-for.sh [--max <minutes>] [--every <seconds>] <what>
#     file <path>              the file is there, not empty, and its size stayed the same for three looks
#     main <sha>               that commit is on origin/main (fetches)
#     status <sha> <context>   GitHub's status of that commit under that name is decided (needs gh)
# Exit: 0 it is there (or the status is success); 1 the status is failure or error; 3 the time is over (120 minutes unless --max says
# otherwise); 2 it cannot wait for that.
set -uo pipefail
die() { echo "wait-for: $*" >&2; exit 2; }
MAX=120 EVERY=""
num() { case "$1" in '' | *[!0-9]* | 0*) return 1 ;; esac; }
while :; do
  case "${1:-}" in
    --max) num "${2:-}" || die "--max needs whole minutes"; MAX="$2"; shift 2 ;;
    --every) num "${2:-}" || die "--every needs whole seconds"; EVERY="$2"; shift 2 ;;
    *) break ;;
  esac
done
what="${1:-}" arg="${2:-}" ctx="${3:-}"
[ -n "$arg" ] || die "usage: scripts/wait-for.sh [--max <minutes>] [--every <seconds>] file <path> | main <sha> | status <sha> <context>"
case "$what" in main | status) case "$arg" in *[!0-9a-f]*) die "$arg is not a sha" ;; esac; [ "${#arg}" -ge 7 ] || die "$arg is too short for a sha" ;; esac
case "$what" in
  file) : "${EVERY:=5}" ;;
  main)
    : "${EVERY:=30}"
    git rev-parse --git-dir >/dev/null 2>&1 || die "not in a git checkout"
    ;;
  status)
    : "${EVERY:=30}"
    [ -n "$ctx" ] || die "status needs the name of the status too"
    [ "${#arg}" = 40 ] || die "status needs the full sha"
    command -v gh >/dev/null 2>&1 || die "no gh on PATH"
    slug="$(git remote get-url origin 2>/dev/null | sed -E 's#\.git$##; s#^.*[:/]([^/:]+/[^/]+)$#\1#')"
    [ -n "$slug" ] || die "no origin here"
    ;;
  *) die "cannot wait for \"$what\": file, main or status" ;;
esac

size="" same=0 trouble="" STATE=""
# a stalled connection or a sign-in question must not outlast --max
limited() { { GIT_TERMINAL_PROMPT=0 GH_PROMPT_DISABLED=1 perl -e 'alarm shift; exec @ARGV or exit 127' 60 "$@" </dev/null; } 2>/dev/null; }
there() {
  local now
  case "$what" in
    file)
      [ -f "$arg" ] || { size="" same=0; return 1; }
      now="$(wc -c <"$arg" 2>/dev/null | tr -d ' ')"
      if [ "${now:-0}" -gt 0 ] && [ "$now" = "$size" ]; then same=$((same + 1)); else same=1 size="$now"; fi
      [ "$same" -ge 3 ]
      ;;
    main)
      limited git fetch -q origin main || { trouble="the last fetch failed"; return 1; }
      trouble=""
      git merge-base --is-ancestor "$arg" FETCH_HEAD 2>/dev/null
      ;;
    status)
      now="$(limited gh api "repos/$slug/commits/$arg/status?per_page=100" --jq '.statuses[] | [.state, .context] | @tsv')" || { trouble="GitHub did not answer the last time"; return 1; }
      trouble=""
      STATE="$(printf '%s\n' "$now" | awk -F '\t' -v c="$ctx" '$2 == c { print $1; exit }')"
      case "$STATE" in success | failure | error) return 0 ;; esac
      return 1
      ;;
  esac
}
end=$((SECONDS + MAX * 60))
until there; do
  [ "$SECONDS" -lt "$end" ] || { echo "wait-for: TIME OVER after $MAX minutes: $what $arg${ctx:+ $ctx}${trouble:+ ($trouble)}"; exit 3; }
  sleep "$EVERY"
done
echo "wait-for: $what $arg${ctx:+ $ctx}: ${STATE:-there}"
case "$STATE" in failure | error) exit 1 ;; esac
exit 0
