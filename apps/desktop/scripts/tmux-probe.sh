#!/usr/bin/env bash
# Starts a tmux binary for real and fails when it cannot: start-server, new-session -d, kill-server, each on a private socket in a folder
# of its own (-S), with no config file. Never the default socket and never `-L talos`: the owner's tmux is not touched.
#   tmux-probe.sh TMUX [--arch arm64|x86_64] [--seconds N]
# A tmux that answers `-V` can still die on every real command (the bundled 3.8 did, #1435), so `-V` is not the test.
# Exit codes: 0 it works; 1 a step ended with a non-zero status; 2 a step was killed by a signal (a crash, 139 for SEGV); 3 a step did
# not finish in time; 64 bad arguments.
set -uo pipefail
TMUX_BIN="${1:-}"; shift || true
ARCH_ARGS=(); SECS=20
while [ $# -gt 0 ]; do
  case "$1" in
    --arch) [ -n "${2:-}" ] || { echo "tmux-probe: --arch needs a value" >&2; exit 64; }; ARCH_ARGS=(/usr/bin/arch "-$2"); shift 2 ;;
    --seconds) SECS="${2:-}"; shift 2 ;;
    *) echo "tmux-probe: unknown argument $1" >&2; exit 64 ;;
  esac
done
[ -n "$TMUX_BIN" ] && [ -x "$TMUX_BIN" ] || { echo "tmux-probe: no executable tmux at '$TMUX_BIN'" >&2; exit 64; }
case "$SECS" in ''|*[!0-9]*) echo "tmux-probe: --seconds is a whole number" >&2; exit 64 ;; esac

DIR="$(mktemp -d "${TALOS_PROBE_DIR:-/tmp}/talos-tp.XXXXXX")" || { echo "tmux-probe: no folder for the probe" >&2; exit 1; }
SOCK="$DIR/s"
# a command in a process group of its own, ended whole when the time runs out (TERM, then KILL after 5 s); 142 when it ran out
bounded() {
  local secs="$1"; shift
  perl -e '$t=shift; $p=fork; if(!$p){setpgrp(0,0); exec @ARGV} $SIG{ALRM}=sub{kill "TERM",-$p; sleep 5; kill "KILL",-$p; exit 142}; alarm $t; waitpid($p,0); exit($? & 127 ? 128+($? & 127) : $? >> 8)' \
    "$secs" "$@"
}
SERVER_PID=""
cleanup() {
  # only the server on our own socket, never one found by name. Asked to stop within 2 s; a server that does not stop is ended by its pid
  # (read from the server itself while it still answered). The folder goes either way.
  if [ -S "$SOCK" ]; then
    bounded 2 ${ARCH_ARGS[@]+"${ARCH_ARGS[@]}"} "$TMUX_BIN" -S "$SOCK" kill-server >/dev/null 2>&1 </dev/null || true
    case "$SERVER_PID" in
      ''|*[!0-9]*) ;;
      *) kill -0 "$SERVER_PID" 2>/dev/null && { kill -TERM "$SERVER_PID" 2>/dev/null; kill -KILL "$SERVER_PID" 2>/dev/null; } ;;
    esac
  fi
  rm -rf "$DIR"
}
trap cleanup EXIT
unset TMUX TMUX_TMPDIR

# one step in a process group of its own, ended whole when the time runs out (TERM, then KILL after 5 s)
step() {
  local name="$1"; shift
  bounded "$SECS" ${ARCH_ARGS[@]+"${ARCH_ARGS[@]}"} "$TMUX_BIN" -S "$SOCK" -f /dev/null "$@" >"$DIR/out" 2>&1 </dev/null
  local rc=$?
  [ "$rc" = 0 ] && return 0
  echo "tmux-probe: $TMUX_BIN: '$*' failed ($name): $(tr '\n' ' ' <"$DIR/out" | cut -c1-200)" >&2
  if [ "$rc" = 142 ]; then echo "tmux-probe: it did not finish in $SECS s" >&2; exit 3; fi
  if [ "$rc" -gt 128 ]; then echo "tmux-probe: it was killed by signal $((rc - 128)) (status $rc)" >&2; exit 2; fi
  echo "tmux-probe: it ended with status $rc" >&2; exit 1
}

step start start-server
step session new-session -d
SERVER_PID="$(bounded 2 ${ARCH_ARGS[@]+"${ARCH_ARGS[@]}"} "$TMUX_BIN" -S "$SOCK" display-message -p '#{pid}' 2>/dev/null </dev/null | head -1)" || true
step stop kill-server
echo "tmux-probe: $TMUX_BIN starts, makes a session and stops"
