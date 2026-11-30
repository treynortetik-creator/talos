#!/usr/bin/env bash
# Tests install.sh's one-run-per-folder lock: the block between "# lock: begin" and "# lock: end" is run on its own, in temp
# folders only. No app is built, installed, quit or opened.
# Usage: install-lock-test.sh [rounds]   (INSTALL_SH=<file> runs another copy of install.sh)
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
INSTALL="${INSTALL_SH:-$HERE/install.sh}"
ROUNDS="${1:-200}"
fail=0
ok() { echo "  ok   $1"; }
bad() { echo "  FAIL $1" >&2; fail=1; }
T="$(mktemp -d)"
PIDS=""
cleanup() { : > "$T/stop"; for p in $PIDS; do kill "$p" 2>/dev/null; done; wait 2>/dev/null; rm -rf "$T"; }
trap cleanup EXIT
sed -n '/^# lock: begin/,/^# lock: end/p' "$INSTALL" > "$T/lock.sh"
grep -q '^take_lock() {' "$T/lock.sh" || { echo "  FAIL no lock block found in $INSTALL" >&2; exit 1; }

# One run: waits for the go file, takes the lock, says "won", then stays alive (as a real install would) until told to stop, so
# the other run can only get in by breaking the lock. A refused run leaves with take_lock's own exit status.
cat > "$T/racer.sh" <<'S'
set -euo pipefail
DEST="$1" OUT="$2" GO="$3" STOP="$4" LOCK="$1/.Talos.app.lock" LOCKED=0 TAKEOVER="$1/.Talos.app.lock.takeover" TAKING=0
. "$5"
[ -z "${HOOK:-}" ] || . "$HOOK"
trap 'rc=$?; [ "$LOCKED" = 1 ] || { [ "$TAKING" = 0 ] || release_takeover; echo "$rc" > "$OUT"; }' EXIT
: > "$OUT.ready"
while [ ! -e "$GO" ]; do :; done
take_lock 2> "$OUT.err"
echo won > "$OUT"
while [ ! -e "$STOP" ]; do /bin/sleep 0.02; done
S
start() {  # start <dir> <name> [hook file]
  HOOK="${3:-}" bash "$T/racer.sh" "$1/dest" "$1/$2" "$1/go" "$1/stop" "$T/lock.sh" &
  PIDS="$PIDS $!"
}
await() {  # await <file>...: up to 20 s
  local f n=0
  for f in "$@"; do while [ ! -s "$f" ] && [ ! -e "$f" ]; do /bin/sleep 0.01; n=$((n + 1)); [ "$n" -lt 2000 ] || return 1; done; done
}
result() { local n=0; while [ ! -s "$1" ]; do /bin/sleep 0.01; n=$((n + 1)); [ "$n" -lt 2000 ] || { echo timeout; return; }; done; cat "$1"; }
finish() { : > "$1/stop"; [ -z "$PIDS" ] || wait $PIDS 2>/dev/null; PIDS=""; }
( exit 0 ) & GONE=$!; wait "$GONE"
fresh() {  # fresh <name>: a new folder holding a lock whose owner is gone
  local d="$T/$1"; mkdir -p "$d/dest/.Talos.app.lock"; echo "$GONE" > "$d/dest/.Talos.app.lock/pid"; echo "$d"
}

echo "two runs start on the same stale lock, $ROUNDS rounds"
# Each run waits up to 30 ms, at random, before it removes the lock: the two then often have both judged it before either removes it.
cat > "$T/jitter" <<'S'
rm() { case "$*" in *.Talos.app.lock) /bin/sleep "0.0$((RANDOM % 3))$((RANDOM % 10))" ;; esac; command rm "$@"; }
S
both=0 neither=0 odd=0
for i in $(seq 1 "$ROUNDS"); do
  d="$(fresh "round$i")"
  start "$d" a "$T/jitter"; start "$d" b "$T/jitter"
  await "$d/a.ready" "$d/b.ready" || { bad "round $i: the runs did not start"; break; }
  : > "$d/go"
  a="$(result "$d/a")" b="$(result "$d/b")"
  finish "$d"
  case "$a,$b" in won,won) both=$((both + 1)) ;; won,7|7,won) ;; 7,7) neither=$((neither + 1)) ;; *) odd=$((odd + 1)) ;; esac
  rm -rf "$d"
done
echo "  rounds=$ROUNDS both-proceeded=$both neither=$neither unexpected=$odd"
[ "$both" = 0 ] && ok "never both" || bad "both runs took the lock in $both of $ROUNDS rounds"
[ "$both" = 0 ] && [ "$neither" = 0 ] && [ "$odd" = 0 ] && ok "one proceeds each round and the other exits 7" || bad "both: $both, neither: $neither, unexpected: $odd"

echo "the slow run: it has judged the lock stale and stops just before removing it, while another run takes over"
d="$(fresh slow)"
cat > "$d/hook" <<S
rm() { case "\$*" in *.Talos.app.lock) : > "$d/paused"; while [ ! -e "$d/resume" ]; do /bin/sleep 0.01; done ;; esac; command rm "\$@"; }
S
start "$d" slow "$d/hook"; : > "$d/go"
if await "$d/paused"; then
  start "$d" quick; q="$(result "$d/quick")"; : > "$d/resume"; s="$(result "$d/slow")"
  case "$q,$s" in won,7|7,won) ok "exactly one proceeds" ;; *) bad "quick: $q, slow: $s" ;; esac
else bad "the slow run never reached the removal"; fi
: > "$d/resume"; finish "$d"

echo "the owner finishes between the read of its pid and the check that it is alive, and a new run claims the folder"
d="$(fresh handover)"
/bin/sleep 300 & NEXT=$!
cat > "$d/hook" <<S
kill() { if [ "\$1 \$2" = "-0 $GONE" ] && [ ! -e "$d/swapped" ]; then : > "$d/swapped"; echo $NEXT > "$d/dest/.Talos.app.lock/pid"; return 1; fi; builtin kill "\$@"; }
S
start "$d" late "$d/hook"; : > "$d/go"; r="$(result "$d/late")"; finish "$d"
[ "$r" = 7 ] && [ "$(cat "$d/dest/.Talos.app.lock/pid" 2>/dev/null)" = "$NEXT" ] && ok "the new owner's lock is left alone: exit 7" || bad "late run: $r"

echo "the lock is released just after this run's first claim failed"
d="$T/vanished"; mkdir -p "$d/dest"
cat > "$d/hook" <<S
mkdir() { if [ ! -e "$d/refused" ]; then : > "$d/refused"; return 1; fi; command mkdir "\$@"; }
S
start "$d" v "$d/hook"; : > "$d/go"; r="$(result "$d/v")"; finish "$d"
[ "$r" = won ] && ok "it claims the free folder, and does not say the folder cannot be written" || bad "vanished lock: $r $(cat "$d/v.err" 2>/dev/null)"

echo "a live pid that is not an installer (a reused pid) counts as busy"
d="$(fresh reused)"; echo "$NEXT" > "$d/dest/.Talos.app.lock/pid"; touch -t 200001010000 "$d/dest/.Talos.app.lock"
start "$d" r; : > "$d/go"; r="$(result "$d/r")"; finish "$d"
[ "$r" = 7 ] && [ "$(cat "$d/dest/.Talos.app.lock/pid" 2>/dev/null)" = "$NEXT" ] && ok "exit 7, even for an old lock" || bad "reused pid: $r"
kill "$NEXT" 2>/dev/null; wait "$NEXT" 2>/dev/null

one() { start "$1" "$2"; : > "$1/go"; r="$(result "$1/$2")"; finish "$1"; rm -f "$1/stop" "$1/go"; }
echo "the takeover folder"
d="$(fresh mutex)"; mkdir "$d/dest/.Talos.app.lock.takeover"
one "$d" young
[ "$r" = 7 ] && [ -d "$d/dest/.Talos.app.lock.takeover" ] && [ "$(cat "$d/dest/.Talos.app.lock/pid")" = "$GONE" ] && ok "a young one is another takeover under way: exit 7, nothing changed" || bad "young takeover folder: $r"
touch -t 200001010000 "$d/dest/.Talos.app.lock.takeover"
one "$d" old
[ "$r" = 7 ] && [ ! -e "$d/dest/.Talos.app.lock.takeover" ] && [ "$(cat "$d/dest/.Talos.app.lock/pid")" = "$GONE" ] && ok "an old one is removed and that run still stops: exit 7" || bad "old takeover folder: $r"
one "$d" next
[ "$r" = won ] && [ ! -e "$d/dest/.Talos.app.lock.takeover" ] && ok "the next run takes over and leaves no takeover folder" || bad "run after the old takeover folder: $r"

[ "$fail" = 0 ] && echo "install-lock-test: passed" || echo "install-lock-test: FAILED" >&2
exit "$fail"
