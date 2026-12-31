#!/usr/bin/env bash
# test-recall-rank.sh -- how memory search ranks and how honestly it reports (B66 #8).
set -uo pipefail
export PYTHONDONTWRITEBYTECODE=1
KIT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$KIT/scripts/_test-env.sh"
talos_test_python
PASS=0; FAIL=0
ok(){ PASS=$((PASS+1)); printf '  ok   %s\n' "$1"; }
no(){ FAIL=$((FAIL+1)); printf '  FAIL %s\n' "$1"; [ -n "${2:-}" ] && printf '       %s\n' "$2"; }

SB="$(mktemp -d)" || exit 2
case "$SB" in /*/*) ;; *) echo "suspicious temp dir '$SB'" >&2; exit 2 ;; esac
trap 'rm -rf "$SB"' EXIT
export HOME="$SB/home"; mkdir -p "$HOME"
talos_test_sandbox "$SB"
export XDG_DATA_HOME="$SB/xdg"
export TZ=UTC TALOS_RECALL_TODAY=2026-06-15 TALOS_RG=/nonexistent/rg      # fixed today, fixed zone, the note-by-note keyword arm
export TALOS_RECALL_RERANK=0                                               # no rerank notes on stderr mixed into the JSON
unset RECALL_HALFLIFE_DAYS RECALL_KW_SHARE_FULL RECALL_RECENCY RECALL_ABSTAIN_COVERAGE RECALL_ABSTAIN_SCORE RECALL_WEAK_SCORE
jget() { python3 -c 'import json,sys; d=json.load(sys.stdin); print(eval(sys.argv[1]))' "$1" 2>&1; }

mkagent() {   # $1 = dir, $2 = kit to copy the search scripts from. An empty agent folder with the scripts in it
  local F="$1"; rm -rf "$F"; mkdir -p "$F/scripts/memory" "$F/wiki/concepts" "$F/memory"
  cp "$2/scripts/recall.py" "$F/scripts/"; cp "$2"/scripts/memory/*.py "$F/scripts/memory/"
}
note() {   # $1 = agent dir, $2 = relative path, $3 = frontmatter lines (may be empty), $4 = body text. mtime is fixed and old
  local f="$1/$2"; mkdir -p "$(dirname "$f")"
  { if [ -n "$3" ]; then printf -- '---\ntitle: Note\n%b\n---\n' "$3"; else printf -- '---\ntitle: Note\n---\n'; fi; printf '%s\n' "$4"; } > "$f"
  touch -t 202001010000 "$f"
}

mkbench() {   # $1 = dir, $2 = kit
  local F="$1"; mkagent "$F" "$2"
  local B="Weekly report summary attached."
  # a clear relevance winner that is old, against a one-word match that is new
  note "$F" wiki/concepts/ember-full.md 'updated: 2025-06-01' "Ember quartz ledger entries. $B"
  note "$F" wiki/concepts/ember-partial.md 'updated: 2026-06-10' "Ember only mention. $B"
}
F="$SB/bench-interplay"; mkbench "$F" "$KIT"
o="$( cd "$F" && python3 scripts/recall.py "ember quartz ledger" --json 2>&1 )"
[ "$(jget 'd["results"][0]["file"]' <<<"$o")" = "wiki/concepts/ember-full.md" ] && ok "keyword share on: the old full match stays first" || no "share did not protect the full match"

note "$F" wiki/concepts/dock-old.md 'updated: 2026-06-12\nstatus: archived' "Dockside opens at noon."
note "$F" wiki/concepts/dock-new.md 'updated: 2025-01-01' "Dockside opens at four. Docksiders planned it."
note "$F" wiki/concepts/part.md 'updated: 2026-06-12' "Dockstone planned."
o="$(for q in dockside plan dock-old.md; do ( cd "$F" && python3 scripts/recall.py "$q" --json 2>&1 ) | jget '[r["file"][14:-3] for r in d["results"]]'; done)"
[ "$o" = "['dock-new', 'dock-old']
['part', 'dock-new']
['dock-old']" ] && ok "an archived note comes after the current one, and is found by its file name" || no "archived order" "$o"

note "$F" wiki/people/robin-smith.md 'updated: 2026-06-12' $'# Robin Smith\nRuns the flower shop.'
o="$( cd "$F" && python3 scripts/recall.py "robin-smith" --json 2>&1 | jget '[r["snippet"] for r in d["results"]]'; python3 scripts/recall.py --batch "Robin Smith" dockside 2>&1 | jget 'str(d).count("Runs the flower shop."), "dock-new" in str(d)' )"
[ "$o" = "['Runs the flower shop.']
(1, True)" ] && ok "a note whose name is only in its title is found by it, alone and in a batch" || no "search by exact title" "$o"

# ================================================================================ confidence (G16, G18) with a fake semantic arm
V="$XDG_DATA_HOME/talos/venv/bin"; mkdir -p "$V"; touch "$V/../.talos-memory-ok"
cat > "$V/python" <<'FAKE'
#!/bin/bash
# stands in for mem_search.py: every query gets one hit, the note named by FAKE_PATH, scored FAKE_SCORE, with the note's
# whole text as its chunk (no heading), as mem_index.py stores a note this short
python3 -c '
import json, os, sys
qs = json.load(sys.stdin)
text = open(os.environ["FAKE_PATH"], encoding="utf-8").read().strip()
hit = {"path": os.environ["FAKE_PATH"], "heading": "", "score": float(os.environ["FAKE_SCORE"]), "distance": 0.5, "snippet": text[:300]}
print(json.dumps({"model": "fake", "batch": {q: [hit] for q in qs}}))'
FAKE
chmod +x "$V/python"
A="$SB/conf"; mkagent "$A" "$KIT"
python3 - "$A/.index/memory.db" <<'PY'
import os, sqlite3, sys
p = sys.argv[1]; os.makedirs(os.path.dirname(p), exist_ok=True)
c = sqlite3.connect(p); c.execute("PRAGMA journal_mode=WAL"); c.execute("CREATE TABLE chunks(id INTEGER PRIMARY KEY, path TEXT, heading TEXT, text TEXT)")
c.execute("INSERT INTO chunks(path,heading,text) VALUES('wiki/concepts/m16.md','H','t')"); c.commit(); c.close()
for ext in ("-wal", "-shm"):
    try: os.remove(p + ext)
    except OSError: pass
PY
touch "$A/.index/.last-index-ok"
note "$A" wiki/concepts/m16.md 'updated: 2026-06-01' "t01 t02 t03 t04 t05 t06 t07 t08 t09 t10 t11"          # holds 11 of the 16 query terms (68.75%)
Q16="t01 t02 t03 t04 t05 t06 t07 t08 t09 t10 t11 t12 t13 t14 t15 t16"
conf() {   # $1 = note, $2 = query, $3 = score. Prints "confidence|abstain|gaps text"
  ( cd "$A" && FAKE_PATH="wiki/concepts/$1.md" FAKE_SCORE="$3" python3 scripts/recall.py "$2" --json 2>&1 ) \
    | python3 -c 'import json,sys; c=json.load(sys.stdin); c=c["coverage"][c["query"]]; print(c["confidence"]+"|"+str(c.get("likely_not_recorded"))+"|"+" ".join(c["gaps"]))'
}
c="$(conf m16 "$Q16" 0.69)"; [ "${c%%|*}" = low ] && [ "$(cut -d'|' -f2 <<<"$c")" = True ] && <<<"$c" grep -q 'likely NOT recorded' && ok "abstain: 68.75% coverage and score 0.69 gives low and 'likely not recorded'" || no "no abstention at 69%/0.69" "$c"
c="$(conf m16 "$Q16" 0.71)"; [ "$(cut -d'|' -f2 <<<"$c")" != True ] && ok "abstain: score 0.71 (coverage 68.75%) does not abstain" || no "abstained at score 0.71" "$c"
echo "recall-rank: PASS $PASS FAIL $FAIL"
[ "$FAIL" = 0 ]
