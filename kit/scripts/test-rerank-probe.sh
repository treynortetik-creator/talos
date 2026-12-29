#!/usr/bin/env bash
# test-rerank-probe.sh -- mem_rerank.py --probe: times one warm and one COLD rerank and keeps them in <agent>/.index/rerank-time.json.
set -uo pipefail
KIT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$KIT/scripts/_test-env.sh"
PASS=0; FAIL=0
ok(){ PASS=$((PASS+1)); printf '  ok   %s\n' "$1"; }
no(){ FAIL=$((FAIL+1)); printf '  FAIL %s\n' "$1"; [ -n "${2:-}" ] && printf '       %s\n' "$2"; }
SB="$(mktemp -d)" || exit 2
case "$SB" in /*/*) ;; *) echo "suspicious temp dir '$SB'" >&2; exit 2 ;; esac
trap 'rm -rf "$SB"' EXIT
export HOME="$SB/home"; mkdir -p "$HOME"
talos_test_sandbox "$SB"
unset XDG_DATA_HOME TALOS_RERANK_MODEL_DIR
MR="$KIT/scripts/memory"

run() {
  python3 -c '
import sys
sys.path.insert(0, sys.argv[1])
import mem_rerank as m
mode = sys.argv[3]
m.installed = lambda: mode != "notinstalled"
m.on_battery = lambda: mode == "battery"
m.time_cold = (lambda q, p: None) if mode == "coldfail" else (lambda q, p: 4.2)
m.rerank = (lambda q, p: (list(p), None)) if mode == "fail" else (lambda q, p: (list(p), [0.0] * len(p)))
sys.exit(m.probe(sys.argv[2], force=(len(sys.argv) > 4)))' "$MR" "$1" "$2" ${3:+force}
}
mkagent(){ rm -rf "$1"; mkdir -p "$1/memory" "$1/.hidden" "$1/node_modules/x"; local i; for i in $(seq 1 "$2"); do echo "note $i" > "$1/memory/n$i.md"; done
  echo hidden > "$1/.hidden/h.md"; echo nm > "$1/node_modules/x/m.md"; }
J(){ python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]])' "$1" "$2"; }

A="$SB/a"; mkagent "$A" 20
out="$(run "$A" ok)"; rc=$?
F="$A/.index/rerank-time.json"
{ [ "$rc" = 0 ] && [ -f "$F" ] && [ "$(J "$F" n)" = 15 ] && python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); assert d["seconds"]>=0 and d["measured"].endswith("Z") and isinstance(d["cpus"],int)' "$F"; } \
  && ok "20 notes: the JSON has n 15, seconds, a Z timestamp and cpus; exit 0" || no "probe JSON wrong (rc=$rc)" "$out"
{ [ "$(J "$F" cold_seconds)" = 4.2 ] && <<<"$out" grep -q 'cold start 4.2 s'; } && ok "the file has cold_seconds beside seconds, and the line quotes the cold time" || no "cold_seconds missing" "$out"
B="$SB/b"; mkagent "$B" 1
out="$(run "$B" ok)"; rc=$?
{ [ "$rc" = 0 ] && [ ! -e "$B/.index/rerank-time.json" ] && <<<"$out" grep -q 'too few notes'; } && ok "1 note: writes nothing, says there are too few notes" || no "1-note case wrong (rc=$rc)" "$out"

G="$SB/g"; mkagent "$G" 20
out="$(run "$G" coldfail)"; rc=$?
{ [ "$rc" = 0 ] && [ -f "$G/.index/rerank-time.json" ] && ! grep -q cold_seconds "$G/.index/rerank-time.json" && <<<"$out" grep -q 'cold start timing failed'; } && ok "cold timing failing: no cold_seconds is written (so rerank stays off by default) and the line says so" || no "cold failure case wrong (rc=$rc)" "$out"
W="$SB/w"; mkagent "$W" 20; mkdir -p "$W/.index"; : > "$W/.index/.rerank-time-wanted"
run "$W" battery >/dev/null; [ -e "$W/.index/.rerank-time-wanted" ] && [ ! -e "$W/.index/rerank-time.json" ] && kept=1 || kept=0
run "$W" ok >/dev/null
{ [ "$kept" = 1 ] && [ ! -e "$W/.index/.rerank-time-wanted" ] && [ -f "$W/.index/rerank-time.json" ]; } && ok "on battery nothing is timed and the mark stays; on power it is timed and the mark goes" || no "battery or mark wrong (kept=$kept)"

echo "  rerank-probe: PASS $PASS FAIL $FAIL"
[ "$FAIL" -eq 0 ]
