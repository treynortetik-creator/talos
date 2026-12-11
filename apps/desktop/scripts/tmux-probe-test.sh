#!/usr/bin/env bash
# Tests tmux-probe.sh with stub scripts for tmux: no real tmux runs, and nothing near the owner's socket.
set -uo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
fail=0
ok() { echo "  ok   $1"; }
bad() { echo "  FAIL $1" >&2; fail=1; }
T="$(mktemp -d "${TMPDIR:-/tmp}/talos-tp-test-XXXXXX")"
mkdir -p "$T/p"; export TALOS_PROBE_DIR="$T/p"
trap 'rm -rf "$T"' EXIT
stub() { printf '#!/bin/sh\n%s\n' "$2" > "$T/$1"; chmod 755 "$T/$1"; }
run() { bash "$HERE/scripts/tmux-probe.sh" "$@" >"$T/log" 2>&1; echo $?; }

# a working tmux: the socket is the one asked for, and each of the three commands runs
stub good 'echo "$@" >> "'"$T"'/calls"; case " $* " in *" -L "*) exit 9 ;; esac; case "$*" in *new-session*) : > "$2" ;; esac; exit 0'
[ "$(run "$T/good")" = 0 ] && ok "a tmux that starts passes" || bad "good tmux failed: $(cat "$T/log")"
c="$(cat "$T/calls" 2>/dev/null)"
case "$c" in *start-server*new-session*kill-server*) ok "it runs start-server, new-session, kill-server in that order" ;; *) bad "calls were: $c" ;; esac
case "$c" in *"-S $T/p/talos-tp."*) ok "every call is on a private socket under a folder of its own" ;; *) bad "no private socket: $c" ;; esac
case "$c" in *" -L "*|*"-L talos"*) bad "it named a -L socket: $c" ;; *) ok "it never names -L talos" ;; esac
[ -n "$(ls "$T/p")" ] && bad "a probe folder was left behind" || ok "the probe folder is removed"

# crash on the very first command, as the bundled 3.8 did (SEGV: status 139)
stub segv 'kill -SEGV $$'
rc="$(run "$T/segv")"; [ "$rc" = 2 ] && ok "a tmux that dies of SEGV fails the probe (exit 2)" || bad "segv exit $rc"
grep -q "signal 11" "$T/log" && ok "and the log names the signal" || bad "no signal in log: $(cat "$T/log")"

# answers -V, dies on a real command
stub vonly 'case "$1" in -V) echo "tmux 3.8" ;; *) kill -SEGV $$ ;; esac'
[ "$(run "$T/vonly")" = 2 ] && ok "answering -V is not enough" || bad "-V-only tmux passed"

# dies only at the second step
stub late 'case "$*" in *new-session*) kill -SEGV $$ ;; *) exit 0 ;; esac'
[ "$(run "$T/late")" = 2 ] && ok "a crash in new-session fails too" || bad "late crash passed"

# a plain non-zero status
stub one 'exit 1'
[ "$(run "$T/one")" = 1 ] && ok "a non-zero exit fails (exit 1)" || bad "exit-1 tmux passed"

# a hang is bounded
stub hang 'sleep 30'
rc="$(run "$T/hang" --seconds 1)"; [ "$rc" = 3 ] && ok "a tmux that hangs fails in time (exit 3)" || bad "hang exit $rc"

# a server whose kill-server never answers (the cleanup must not hang, must end the server by its pid, and must remove the folder)
stub stuck 'case "$*" in
  *new-session*) perl -MIO::Socket::UNIX -e '"'"'IO::Socket::UNIX->new(Local=>$ARGV[0],Listen=>1) or die; exit 0'"'"' "$2"; sleep 300 >/dev/null 2>&1 & echo $! > "'"$T"'/server.pid" ;;
  *display-message*) cat "'"$T"'/server.pid" ;;
  *kill-server*) sleep 60 ;;
  *) exit 0 ;;
esac'
start=$(date +%s)
rc="$(run "$T/stuck" --seconds 2)"; took=$(( $(date +%s) - start ))
[ "$rc" = 3 ] && [ "$took" -lt 25 ] && ok "a stuck kill-server fails the probe within the budget (exit 3, ${took}s)" || bad "stuck exit $rc after ${took}s: $(cat "$T/log")"
[ -z "$(ls "$T/p")" ] && ok "and no probe folder is left" || bad "folder left: $(ls "$T/p")"
if [ -s "$T/server.pid" ] && kill -0 "$(cat "$T/server.pid")" 2>/dev/null; then bad "the stuck server was not ended by its pid"; kill "$(cat "$T/server.pid")" 2>/dev/null; else ok "the stuck server was ended by its pid"; fi

# the weak-import gate bundle-tools runs: a fake nm -m that lists "weak external" must refuse, a clean listing must pass
printf '#!/bin/sh\necho "                 (undefined) weak external _pipe2 (from libSystem)"\n' > "$T/nm-weak"
printf '#!/bin/sh\necho "0000000100000000 (__TEXT,__text) external _main"\n' > "$T/nm-clean"
chmod 755 "$T/nm-weak" "$T/nm-clean"
weak="$(TALOS_NM="$T/nm-weak" bash "$HERE/scripts/weak-imports-check.sh" "$T/good" 2>&1)"; wrc=$?
[ "$wrc" = 1 ] && echo "$weak" | grep -q "_pipe2" && ok "a binary with a weak import is refused and the symbol named" || bad "weak import gave $wrc: $weak"
TALOS_NM="$T/nm-clean" bash "$HERE/scripts/weak-imports-check.sh" "$T/good" >/dev/null 2>&1 && ok "a clean listing passes" || bad "clean listing refused"

[ "$(run "$T/nothing")" = 64 ] && ok "a missing binary is a usage error (64)" || bad "missing binary"
[ "$fail" = 0 ] && echo "tmux-probe-test.sh: green" || exit 1
