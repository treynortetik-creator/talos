#!/usr/bin/env bash
# A healthy terminal run passes. A run that leaks ptys fails.
set -euo pipefail
cd "$(dirname "$0")/.."
T="$(mktemp -d -t talos-ptywatch-)"
trap 'rm -rf "$T"' EXIT

# Release the helper as soon as the watcher has sampled its real descriptors.
REAL_LSOF="$(command -v lsof)"
export REAL_LSOF
cat > "$T/lsof" <<'EOF'
#!/bin/bash
"$REAL_LSOF" "$@" | tee "$CASE/sample"
if [ "$(grep -c '/dev/ptmx' "$CASE/sample")" -eq "$COUNT" ]; then echo sampled 1>&3; fi
EOF
chmod +x "$T/lsof"
cat > "$T/fake-test-helper.py" <<'PY'
import os, select

pairs = [os.openpty() for _ in range(int(os.environ["COUNT"]))]
if select.select([3], [], [], 15)[0] and os.read(3, 64):
    open(os.environ["CASE"] + "/measured", "w").close()
PY
run() {
  local rc=0
  export COUNT="$1" CASE="$T/$1"
  mkdir "$CASE"
  mkfifo "$CASE/ready"
  PATH="$T:$PATH" TALOS_PTY_WATCH_PROC=fake-test-helper TALOS_PTY_PEAK_MAX=10 TALOS_PTY_WATCH_INTERVAL=0.05 \
    bash scripts/pty-watch.sh bash -c 'python3 "$0" & wait $!' "$T/fake-test-helper.py" 3<>"$CASE/ready" || rc=$?
  [ -e "$CASE/measured" ] && [ "$rc" = "$2" ] || { echo "unexpected result for $1 ptys (exit $rc)"; exit 1; }
}
run 2 0
run 12 1
