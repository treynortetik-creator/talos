#!/usr/bin/env bash
# The shake test: runs the test files a range adds or changes about 10 times each under a release run's conditions, before the push, so
# one odd test does not stop a release (docs/CI-MACHINES.md, "The shake test").
#
#   scripts/test-shake.sh [--runs N] [--minutes N] [--mac-runner] [--list] <base>..<sha>
#
# <sha> must be what is checked out (the files on disk are what runs), with node_modules installed. Vitest files run under Vitest,
# the bridge's under bun; each run of a file is a process of its own and stops at its first failed test.
#   --runs N       runs of each file (default 10): one with each condition by itself, the rest with all of them together
#   --minutes N    the limit for everything (default 6, at most 60); what it did not get to is named
#   --mac-runner   also the tests that install, uninstall, update, guard or schedule for real (LEFT_OUT below): on a CI Mac only
#   --list         print what would run and what is left out, and run nothing
# No run ever has a session's CLAUDE_* or TALOS_* variables, nor a session among its parents. On top of that: a temp folder inside a hidden folder (as CI's is), git's own
# folder first on PATH (as in a push hook), CPU load beside it (scripts/cpu-burn.sh, half the cores, inside the heavy lock).
# A range with no such file is "nothing to shake", never every test.
# Exit: 0 every run passed (or nothing to shake); 1 a red run; 2 no red, but not everything was run; 64 usage; 65, 67 the live-install fence.
set -uo pipefail
GS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SELF="$GS/$(basename "${BASH_SOURCE[0]}")"
# file names (not folders) of tests that touch the real Mac; and the bridge's folder that runs the real scheduler
LEFT_OUT='install|updat|guard|schedul|chronos|launchd|launchctl|keychain|supervise|sandbox|release|^kit-'
die() { echo "test-shake: $*" >&2; exit 64; }

# <seconds> <work> <command>: a process group of its own; when the seconds are up, or this is stopped, all of it goes. 142: the time was up.
# (<work> only stands on its command line, so a stop of the whole run finds it)
LIMIT='$t=shift; $work=shift; $p=fork; if(!$p){setpgrp(0,0); exec @ARGV; exit 127} $k=sub{kill "TERM",-$p; sleep 2; kill "KILL",-$p; exit $_[0]};
  $SIG{ALRM}=sub{$k->(142)}; $SIG{TERM}=$SIG{INT}=$SIG{HUP}=sub{$k->(143)}; alarm $t; waitpid($p,0); exit($? & 127 ? 128+($? & 127) : $? >> 8)'

# ---- one run of one file (started by xargs below): test-shake.sh --one <work> <hidden> <deadline> <condition>:<run>:<file number> ----
if [ "${1:-}" = --one ]; then
  work="$2" hidden="$3" deadline="$4" cond="${5%%:*}" n="${5##*:}"
  out="$work/runs/$5"
  file="$(sed -n "${n}p" "$work/files")"
  left=$((deadline - $(date +%s)))
  [ -n "$file" ] && [ "$left" -gt 0 ] || exit 0 # no result file: not got to
  base="$work/tmp"
  case "$cond" in hidden | all | noload) base="$hidden" ;; esac
  case "$cond" in path | all | noload) PATH="$(git --exec-path):$PATH" ;; esac
  TMPDIR="$(mktemp -d "$base/r.XXXXXX")" || exit 0
  export PATH TMPDIR CI=true
  case "$file" in
    # as apps/bridge/scripts/test-parallel.ts starts a file (20 s a test), but its output comes as it goes, so a run cut short still says what failed
    apps/bridge/test/*) cd apps/bridge && set -- bun test --timeout=$((20000 * TALOS_TEST_TIME_FACTOR)) --bail=1 "./${file#apps/bridge/}" ;;
    *) set -- node_modules/.bin/vitest run --bail=1 "$file" ;;
  esac
  perl -e "$LIMIT" "$left" "$work" "$@" > "$out.log" 2>&1 < /dev/null
  rc=$?
  case "$rc" in 0) r=ok ;; 142 | 143) r="cut" ;; *) r=red ;; esac
  [ "$r" != cut ] || ! grep -qE '^\(fail\)|^ *FAIL ' "$out.log" || r=red # the time was up, but a test had failed by then
  { chmod -R u+rwx "$TMPDIR"; rm -rf "$TMPDIR"; } 2>/dev/null
  echo "$r" > "$out.result"
  exit 0
fi

RUNS=10 MINUTES=6 MAC=0 LIST=0 RANGE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --runs | --minutes)
      case "${2:-}" in '' | *[!0-9]* | 0* | ???*) die "$1 needs a whole number from 1 to 99" ;; esac
      if [ "$1" = --runs ]; then RUNS="$2"; else MINUTES="$2"; fi
      shift
      ;;
    --mac-runner) MAC=1 ;;
    --list) LIST=1 ;;
    -h | --help) sed -n '2,18p' "$0"; exit 0 ;;
    -*) die "unknown option $1" ;;
    *) [ -z "$RANGE" ] || die "one range, <base>..<sha>"; RANGE="$1" ;;
  esac
  shift
done
[ "$MINUTES" -le 60 ] || die "--minutes is at most 60"
case "$RANGE" in *...* | ..* | *..) die "the range is <base>..<sha>" ;; *..*) ;; *) die "name the range: scripts/test-shake.sh <base>..<sha>" ;; esac

# A hook's git variables would point every test's git at this repository (as in gate.sh). A session's variables go, all of them;
# only what the heavy lock needs to find its place is handed to the burner.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_PREFIX GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
LOCK_ENV=(HEAVY_LOCK_TIMEOUT=60)
for v in TALOS_CI_CACHE TALOS_HEAVY_SLOTS TALOS_HELD_LOCKS; do [ -z "${!v:-}" ] || LOCK_ENV+=("$v=${!v}"); done
for v in $(compgen -e); do case "$v" in CLAUDE* | TALOS_*) unset "$v" ;; esac; done

cd "$(git rev-parse --show-toplevel)" || exit 64
SHA="$(git rev-parse --verify -q "${RANGE##*..}^{commit}")" || die "no such commit: ${RANGE##*..}"
BASE="$(git merge-base "${RANGE%%..*}" "$SHA" 2>/dev/null)" || die "no common commit of ${RANGE%%..*} and ${RANGE##*..}"
[ "$(git rev-parse HEAD)" = "$SHA" ] || die "check out ${RANGE##*..} first: the files on disk are what runs"

WORK="$(mktemp -d /tmp/shake.XXXXXX)" && WORK="$(cd "$WORK" && pwd -P)" || exit 64
HIDDEN="" BURN=""
finish() {
  [ -z "$BURN" ] || { kill -TERM "$BURN" 2>/dev/null; wait "$BURN" 2>/dev/null; }
  BURN=""
  for d in "$WORK" ${HIDDEN:+"$HIDDEN"}; do chmod -R u+rwx "$d" 2>/dev/null; rm -rf "$d"; done
}
trap finish EXIT
trap 'pkill -TERM -f "$WORK" 2>/dev/null; sleep 3; exit 130' INT TERM HUP

# ---- which files ----
git diff -z --name-only --no-renames --diff-filter=AM "$BASE" "$SHA" > "$WORK/changed" || die "git could not list the changed files: nothing was run"
git diff --quiet HEAD -- || die "there are changes that are not committed: commit them or put them aside first"
: > "$WORK/files"
KEPT_OUT=() OTHER=()
while IFS= read -r -d '' f; do
  case "$f" in *$'\n'*) die "a changed file name holds a line break" ;; *.test.ts | *.test.tsx | *.vitest.ts | *.spec.ts) ;; *) continue ;; esac
  case "$f" in
    apps/bridge/test/*.test.ts | apps/relay/test/*.test.ts | apps/web/test/*.test.ts | apps/web/test/*.test.tsx | apps/mobile/test/*.test.ts) ;;
    packages/protocol/test/*.test.ts | packages/testkit/test/*.test.ts | packages/integrations/test/*.test.ts | scripts/*.test.ts) ;;
    *) OTHER+=("$f"); continue ;;
  esac
  if [ "$MAC" = 0 ] && { [[ "$f" == apps/bridge/test/schedules/* ]] || basename "$f" | grep -qiE "$LEFT_OUT"; }; then KEPT_OUT+=("$f"); continue; fi
  printf '%s\n' "$f" >> "$WORK/files"
done < "$WORK/changed"
N="$(grep -c . "$WORK/files")"
[ "${#KEPT_OUT[@]}" = 0 ] || { echo "test-shake: left out, they may touch the real Mac (--mac-runner runs them, on a CI Mac):"; printf '  %s\n' "${KEPT_OUT[@]}"; }
[ "${#OTHER[@]}" = 0 ] || { echo "test-shake: left out, another runner's tests:"; printf '  %s\n' "${OTHER[@]}"; }
[ "$N" -gt 0 ] || { echo "test-shake: nothing to shake"; exit 0; }
echo "test-shake: $N file(s), $RUNS runs each, at most $MINUTES min:"
sed 's/^/  /' "$WORK/files"
[ "$LIST" = 0 ] || exit 0
[ -x node_modules/.bin/vitest ] || die "no node_modules here: pnpm install first"

# ---- the runs ----
# shellcheck source=scripts/talos-machine.sh
. "$GS/talos-machine.sh"
# shellcheck source=scripts/live-fence.sh
. "$GS/live-fence.sh"
mkdir -p "$WORK/runs" "$WORK/tmp" "${HOME:?}/.cache"
HIDDEN="$(mktemp -d "$HOME/.cache/shake.XXXXXX")" || exit 64
CORES="$(cores_here)"
case "$CORES" in '' | *[!0-9]* | 0) CORES=2 ;; esac
talos_time_factor "$CORES" # how long a test may take: the gate's and CI's rule, read before our own load
export TALOS_TEST_TIME_FACTOR
SIDE=$(((CORES + 2) / 3)) HALF=$(((CORES + 1) / 2)) # files side by side; burners
START="$(date +%s)" DEADLINE=$(($(date +%s) + MINUTES * 60))

plan() { # plan <condition> <first run> <last run>: every file once, then every file again
  local r i
  for ((r = $2; r <= $3; r++)); do for ((i = 1; i <= N; i++)); do printf '%s:%s:%s\0' "$1" "$r" "$i"; done; done
}
# go: runs $WORK/plan with launchd as the parent, not us. A test can look at its parents' variables too (the bridge does, with ps),
# and ours may be a session's: a test that was green only under a session stayed green here until the runs were cut loose.
go() {
  rm -f "$WORK/done"
  (bash -c 'xargs -0 -n 1 -P "$1" bash "$2" --one "$3" "$4" "$5" < "$3/plan"; : > "$3/done"' shake "$SIDE" "$SELF" "$WORK" "$HIDDEN" "$DEADLINE" > /dev/null 2>&1 &)
  while [ ! -e "$WORK/done" ] && [ "$(date +%s)" -lt $((DEADLINE + 30)) ]; do sleep 0.3; done
}
burn() { # the sanctioned burner, inside the heavy lock; false when the lock was not had
  local s=$((DEADLINE - $(date +%s)))
  [ "$s" -gt 0 ] || return 1
  [ "$s" -le 600 ] || s=600
  env "${LOCK_ENV[@]}" "$GS/cpu-burn.sh" --cores "$HALF" --seconds "$s" -- sleep "$s" > /dev/null 2> "$WORK/burn" < /dev/null &
  BURN=$!
  while ! grep -q 'burners (group ' "$WORK/burn"; do kill -0 "$BURN" 2>/dev/null || { BURN=""; return 1; }; sleep 0.2; done
}
LOAD=1
shake() {
  { plan session 1 1; [ "$RUNS" -lt 2 ] || plan hidden 2 2; [ "$RUNS" -lt 3 ] || plan path 3 3; } > "$WORK/plan"
  go
  [ "$RUNS" -ge 4 ] || return 0
  if burn; then { plan load 4 4; plan all 5 "$RUNS"; } > "$WORK/plan"
  else LOAD=0; plan noload 5 "$RUNS" > "$WORK/plan"; fi
  go
}
TALOS_LIVE_FENCE_NO_LOCK=1 live_fence_run shake
fence=$?
case "$fence" in 65 | 67) exit "$fence" ;; esac
echo "test-shake: done in $(($(date +%s) - START)) s, limits x$TALOS_TEST_TIME_FACTOR"

# ---- the answer ----
says() {
  case "$1" in
    session) echo "no session variables, nothing else" ;;
    hidden) echo "temp folder inside a hidden folder" ;;
    path) echo "git's folder first on PATH, as in a push" ;;
    load) echo "CPU load beside it" ;;
    all) echo "all of them together" ;;
    noload) echo "all of them together, but no load" ;;
  esac
}
count() { # count <result> <condition or *> <file number>
  local f c=0
  for f in "$WORK/runs/"$2:*:"$3".result; do [ ! -f "$f" ] || [ "$(cat "$f")" != "$1" ] || c=$((c + 1)); done
  echo "$c"
}
RED=0 SHORT=0 i=0
while IFS= read -r f; do
  i=$((i + 1))
  red="$(count red '*' "$i")" ok="$(count ok '*' "$i")" cut="$(count cut '*' "$i")"
  if [ "$red" -gt 0 ]; then
    RED=$((RED + 1))
    echo "RED  $f: $red of $((red + ok)) runs"
    for c in session hidden path load all noload; do
      r="$(count red "$c" "$i")" o="$(count ok "$c" "$i")"
      [ $((r + o)) = 0 ] || echo "       $r of $((r + o)) red: $(says "$c")"
    done
    log="$(grep -lx red "$WORK/runs/"*:*:"$i".result | head -1)"
    grep -E '\(fail\)|FAIL|[Ee]rror:|killed,' "${log%.result}.log" | awk '!seen[$0]++' | head -6 | cut -c1-220 | sed 's/^/       | /'
  fi
  [ $((red + ok)) -ge "$RUNS" ] || {
    SHORT=$((SHORT + 1))
    echo "NOT FINISHED  $f: $((red + ok)) of $RUNS runs$([ "$cut" = 0 ] || echo ", $cut still going when the time was up")"
  }
done < "$WORK/files"
[ "$LOAD" = 1 ] || echo "test-shake: no load was made: $(grep -m1 'cpu-burn' "$WORK/burn" 2>/dev/null || echo 'the time was up, or the burner did not start')"
if [ "$RED" -gt 0 ]; then echo "test-shake: RED, $RED of $N file(s)"; exit 1; fi
if [ "$SHORT" -gt 0 ]; then echo "test-shake: no red, but $SHORT of $N file(s) did not get all their runs"; exit 2; fi
echo "test-shake: green, $N file(s), $RUNS runs each"
