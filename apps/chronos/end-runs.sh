#!/bin/bash
# end-runs.sh moved|removed: ends every background run of this scheduler that is going, and writes into the list of runs why. Talos runs it
# when the agent has moved to another Mac, and for "Remove Talos from this Mac", both times after uninstall.sh took the timer out. The last
# line is NOTHING RUNS, or STILL RUNNING and what is left (exit 1). Only this scheduler's own runs are touched (chronos_runlog.py interrupt_runs).
set -u
DIR="$(cd "$(dirname "$0")" && pwd)/bin"
. "$DIR/chronos-deadline.sh"
PYBIN="$(ch_find_py)" || { echo "NO PYTHON"; exit 1; }
exec "$PYBIN" "$DIR/chronos" runlog interrupt --reason "${1:-}"
