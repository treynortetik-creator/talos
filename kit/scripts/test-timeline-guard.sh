#!/usr/bin/env bash
set -uo pipefail
export PYTHONDONTWRITEBYTECODE=1
KIT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$KIT/scripts/_test-env.sh"
T="$(mktemp -d)" || exit 2
case "$T" in /*/*) ;; *) echo "suspicious temp dir '$T'" >&2; exit 2 ;; esac
trap 'rm -rf "$T"' EXIT
export HOME="$T/home" XDG_STATE_HOME="$T/state" XDG_CONFIG_HOME="$T/cfg"; mkdir -p "$HOME"
talos_test_sandbox "$T"
unset CHRONOS_CONFIG TALOS_TIMELINE_GUARD_OFF
A="$T/agent"; mkdir -p "$A/hooks" "$A/scripts" "$A/memory" "$A/wiki/people" "$A/wiki/examples"
cp "$KIT"/hooks/*.py "$A/hooks/"; cp "$KIT/scripts/wiki-lint.py" "$A/scripts/"
W="$A/wiki/people"
pass=0; fail=0
SEP='<!-- TIMELINE:APPEND-ONLY -->'

# run PAYLOAD -> sets OUT, RC, ERR
run() { ERR="$T/stderr"; OUT=$(printf '%s' "$1" | ( cd "$A" && python3 hooks/timeline-guard.py ) 2>"$ERR"); RC=$?; }
decision() { printf '%s' "$OUT" | python3 -c 'import json,sys
try:
  o=json.load(sys.stdin).get("hookSpecificOutput",{}); print(o.get("permissionDecision","allow"))
except Exception: print("BAD")' ; }
check() { local name="$1" want="$2" payload="$3"; run "$payload"
  if [ "$RC" -ne 0 ] || [ -s "$ERR" ]; then fail=$((fail+1)); printf "  FAIL %-66s hook crashed rc=%s %s\n" "$name" "$RC" "$(head -c 80 "$ERR")"; return; fi
  local got; got=$(decision)
  if [ "$got" != "$want" ]; then fail=$((fail+1)); printf "  FAIL %-66s got %s want %s\n" "$name" "$got" "$want"; return; fi
  pass=$((pass+1)); printf "  ok   %-66s %s\n" "$name" "$got"; }

# payload builders (JSON via python so quoting never bites)
EDIT()  { python3 -c 'import json,sys; print(json.dumps({"tool_name":"Edit","tool_input":{"file_path":sys.argv[1],"old_string":sys.argv[2],"new_string":sys.argv[3]}}))' "$@"; }
WRITE() { python3 -c 'import json,sys; print(json.dumps({"tool_name":"Write","tool_input":{"file_path":sys.argv[1],"content":sys.argv[2]}}))' "$@"; }

E1='- **2026-09-01** | [[2026-09-01-sync]] | @dana-ruiz — Approved the vendor ticket. Confidence: high'
E2='- **2026-09-02** | Slack DM | @me — Asked for the checklist. Confidence: medium'
GOODNEW='- **2026-09-03** | [[../meetings/2026-09-03-standup]] | @sam-lee — Named Jo Ames the owner. Confidence: high (stated aloud)'

mknote() { # path, body-below-separator
  printf -- '---\ntitle: X\ntype: person\n---\n# X\n\nTitle line.\n\n## Related\n- [[a]]\n- [[b]]\n\n%s\n%s\n' "$SEP" "$2" > "$1"; }
NOTE="$W/clean.md"; mknote "$NOTE" "$E1
$E2"

echo "denied: one test per root-cause shape"
check "wrapped multi-line entry (Write)" deny "$(WRITE "$W/new1.md" "---
title: N
---
# N
[[a]] [[b]]
$SEP
- **2026-09-23** | this transcript | @me — Coached Pat
while she deleted the legacy classes. Confidence: high")"
check "wrapped entry appended by Edit (continuation line only)" deny "$(EDIT "$NOTE" "$E2" "$E2
  and a wrapped continuation line")"
check "out-of-order date appended at the bottom (E3)" deny "$(EDIT "$NOTE" "$E2" "$E2
- **2026-08-01** | [[2026-08-01-x]] | @sam-lee — An older observation. Confidence: low")"
check "dated entry placed ABOVE the separator (E4)" deny "$(EDIT "$NOTE" "- [[b]]" "- [[b]]
- **2026-09-05** | [[2026-09-05-x]] | @sam-lee — Wrong side of the line. Confidence: low")"
check "valid entry appended (Edit)" allow "$(EDIT "$NOTE" "$E2" "$E2
$GOODNEW")"
echo "allowed: pre-existing violations never block an unrelated edit"
BAD="$W/legacy.md"
printf -- '---\ntitle: L\n---\n# L\n\nSynthesis.\n\n%s\n%s\n- Whether it is recurring.\n- **2026-09-02** | x | @a via b — old bad entry. Confidence: high\n- **2026-08-01** | [[y]] | @a — out of order, old. Confidence: low\nwrapped continuation from long ago\n' "$SEP" "$E1" > "$BAD"
check "legacy file: Edit of the synthesis above the separator" allow "$(EDIT "$BAD" "Synthesis." "Synthesis, rewritten.")"
check "legacy file: a NEW bad entry is still denied" deny "$(EDIT "$BAD" "wrapped continuation from long ago" "wrapped continuation from long ago
- **2026-09-10** | [[2026-09-10-x]] | @me via z — New bad entry. Confidence: high")"
# a missing or broken lint must still allow: an agent folder with the hooks but no scripts/wiki-lint.py
mkdir -p "$T/fake/hooks" "$T/fake/scripts"; cp "$KIT"/hooks/*.py "$T/fake/hooks/"; printf 'raise RuntimeError("broken")\n' > "$T/fake/scripts/wiki-lint.py"
OUT=$(printf '%s' "$(WRITE "$T/fake/wiki/people/x.md" "# N
$SEP
- junk bullet")" | ( cd "$T/fake" && python3 hooks/timeline-guard.py ) 2>"$T/stderr"); rc=$?
if [ $rc -eq 0 ] && [ ! -s "$T/stderr" ] && [ "$(printf '%s' "$OUT" | tr -d '[:space:]')" = "{}" ]; then
  pass=$((pass+1)); printf "  ok   %-66s allow\n" "lint raises on import"
else fail=$((fail+1)); printf "  FAIL %-66s rc=%s out=%s\n" "lint raises on import" "$rc" "$OUT"; fi

echo "a deny that cannot be written still blocks (exit 2, never Python's exit-time 120, which Claude Code lets through)"
bp() { ( cd "$A" && python3 -c '
import os, subprocess, sys
r, w = os.pipe(); os.close(r)
print(subprocess.run(sys.argv[2:], input=sys.argv[1].encode(), stdout=w, stderr=subprocess.DEVNULL).returncode)' "$1" python3 hooks/timeline-guard.py ); }
BADW="$(EDIT "$NOTE" "$E2" "$E2
- Whether the session is one-off or recurring.")"
GOODW="$(EDIT "$NOTE" "$E2" "$E2
$GOODNEW")"
rc="$(bp "$BADW")"; if [ "$rc" = 2 ]; then pass=$((pass+1)); echo "  ok   a deny with an unwritable stdout exits 2"; else fail=$((fail+1)); echo "  FAIL a deny with an unwritable stdout exited $rc (want 2)"; fi
rc="$(bp "$GOODW")"; if [ "$rc" = 0 ]; then pass=$((pass+1)); echo "  ok   an allow with an unwritable stdout exits 0"; else fail=$((fail+1)); echo "  FAIL an allow with an unwritable stdout exited $rc (want 0)"; fi

echo; echo "  PASS $pass   FAIL $fail"; [ "$fail" -eq 0 ]
