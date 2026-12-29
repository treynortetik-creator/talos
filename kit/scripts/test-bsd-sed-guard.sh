#!/usr/bin/env bash
# test-bsd-sed-guard.sh -- hooks/bsd-sed-guard.py: exit 2 = blocked, exit 0 = allowed. Throwaway HOME/XDG.
export PYTHONDONTWRITEBYTECODE=1
set -uo pipefail
KIT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$KIT/scripts/_test-env.sh"
SB="$(mktemp -d)" || exit 2
case "$SB" in /*/*) ;; *) echo "suspicious temp dir '$SB'" >&2; exit 2 ;; esac
trap 'rm -rf "$SB"' EXIT
export HOME="$SB/home" XDG_STATE_HOME="$SB/state" XDG_CONFIG_HOME="$SB/cfg"; mkdir -p "$HOME"
talos_test_sandbox "$SB"
unset CHRONOS_RUN TALOS_UNATTENDED
export TALOS_BSD_SED_FORCE=1
H="$KIT/hooks/bsd-sed-guard.py"
PASS=0; FAIL=0
check() { local want=$1; shift; local got
  python3 -c 'import json,sys; print(json.dumps({"tool_name":"Bash","tool_input":{"command":sys.argv[1]}}))' "$*" | python3 "$H" 2>/dev/null
  got=$?
  if [ "$got" = "$want" ]; then PASS=$((PASS+1)); else FAIL=$((FAIL+1)); echo "  FAIL want=$want got=$got :: $*"; fi; }
# blocked: the GNU forms
check 2 "sed -i 's/a/b/' file.txt"
check 2 "cd x && sed -i 's/a/b/g' src/a.ts"
check 0 "sed -i '' 's/a/b/' f"
( export TALOS_BSD_SED_FORCE=0; got=$(python3 -c 'import json; print(json.dumps({"tool_name":"Bash","tool_input":{"command":"sed -i \"s/a/b/\" f"}}))' | PATH="$SB/gnu:$PATH" python3 "$H" 2>/dev/null; echo $?)
  mkdir -p "$SB/gnu"; printf '#!/bin/sh\nexit 0\n' > "$SB/gnu/sed"; chmod +x "$SB/gnu/sed"
  got=$(python3 -c 'import json; print(json.dumps({"tool_name":"Bash","tool_input":{"command":"sed -i \"s/a/b/\" f"}}))' | PATH="$SB/gnu:$PATH" python3 "$H" 2>/dev/null; echo $?)
  [ "$got" = 0 ] ) && PASS=$((PASS+1)) || { FAIL=$((FAIL+1)); echo "  FAIL guard did not stand down when sed on PATH is not /usr/bin/sed"; }
# fail open on garbage, non-Bash tools and the kill switch
echo "  bsd-sed-guard: PASS $PASS FAIL $FAIL"
[ "$FAIL" -eq 0 ]
