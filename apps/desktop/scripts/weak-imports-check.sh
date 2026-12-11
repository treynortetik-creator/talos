#!/usr/bin/env bash
# Refuses a Mach-O binary that weakly imports a symbol: on a Mac older than the SDK it was built with the symbol is null, and a call
# through it is a crash (#1435: libevent's pipe2). Exit 0 none; 1 one or more (listed); 64 bad arguments.
#   weak-imports-check.sh BINARY      (TALOS_NM names another nm: tests)
set -uo pipefail
BIN="${1:-}"
[ -n "$BIN" ] && [ -e "$BIN" ] || { echo "weak-imports-check: no binary at '$BIN'" >&2; exit 64; }
OUT="$("${TALOS_NM:-/usr/bin/nm}" -m "$BIN" 2>&1)" || { echo "weak-imports-check: nm could not read $BIN" >&2; exit 1; }
WEAK="$(printf '%s\n' "$OUT" | grep 'weak external' || true)"
[ -z "$WEAK" ] || { echo "weak-imports-check: $BIN weakly links a symbol an older macOS lacks: $WEAK" >&2; exit 1; }
