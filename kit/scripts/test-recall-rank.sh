#!/usr/bin/env bash
# test-recall-rank.sh -- how memory search ranks and how honestly it reports (B66 #8).
#
#   * event dating: a hit is dated by what it is about (daily-log name, dated name, frontmatter, mtime last)
#   * recency: a 90-day half-life on that date (RECALL_HALFLIFE_DAYS), and RECALL_RECENCY=legacy for the old rule
#   * keyword share: the idf share of the query's words a note holds scales its keyword rank (RECALL_KW_SHARE_FULL)
#   * output: a `today:` line and per hit date, basis and origin, in text and --json; old keys stay
#   * confidence: abstention ("likely not recorded"), the 0.55 weak threshold, independent arm reports, event-date age
#   * a small benchmark (20 notes, 15 queries) so a default only changes when the numbers do not get worse
#
# No model, no network, no venv: the semantic arm is a fake shell script, as in test-recall.sh. "Today" is injected with
# TALOS_RECALL_TODAY and the time zone is pinned, so no check reads the real clock. All notes use neutral made-up words.
#
#   RANK_BENCH_KIT=/path/to/kit bash scripts/test-recall-rank.sh   runs ONLY the benchmark against another kit (a "before" run)
set -uo pipefail
export PYTHONDONTWRITEBYTECODE=1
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
export XDG_DATA_HOME="$SB/xdg"
export TZ=UTC TALOS_RECALL_TODAY=2026-06-15 TALOS_RG=/nonexistent/rg      # fixed today, fixed zone, the note-by-note keyword arm
export TALOS_RECALL_RERANK=0                                               # no rerank notes on stderr mixed into the JSON
unset RECALL_HALFLIFE_DAYS RECALL_KW_SHARE_FULL RECALL_RECENCY RECALL_ABSTAIN_COVERAGE RECALL_ABSTAIN_SCORE RECALL_WEAK_SCORE
BK="${RANK_BENCH_KIT:-$KIT}"

# jget <python expression over d> : prints the value of the expression for the JSON on stdin.
# The eval is deliberate and safe here: the expression is a literal written in this file, never note or user text.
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
RA() { ( cd "$F" && python3 scripts/recall.py "$@" 2>&1 ); }

# ================================================================================ event dating (S4)
F="$SB/dating"; mkagent "$F" "$KIT"
note "$F" memory/2026-03-02.md 'updated: 2020-05-05' "Daily log with the word alpine."
note "$F" wiki/concepts/2026-02-01-standup.md 'updated: 2020-05-05' "A dated file with the word bramble."
note "$F" wiki/concepts/fm-updated.md 'created: 2024-01-01\nupdated: 2025-04-10' "Frontmatter with the word cobalt."
note "$F" wiki/concepts/fm-created.md 'created: 2025-03-03' "Frontmatter created only, the word dapple."
note "$F" wiki/concepts/no-date.md '' "No date anywhere, the word ember."
touch -t 202301150000 "$F/wiki/concepts/no-date.md"
note "$F" wiki/concepts/bad-date.md 'updated: 2025-13-45' "An impossible date, the word fennel."
touch -t 202302020000 "$F/wiki/concepts/bad-date.md"
note "$F" wiki/concepts/future.md 'updated: 2030-01-01' "A date after today, the word garnet."
note "$F" wiki/concepts/lease-ends-2029-06-30.md 'updated: 2024-01-01' "A deadline in the name, the word hollyhock."
dating() {   # $1 = word, prints "event_date basis"
  RA "$1" --json | jget 'd["results"][0]["event_date"]+" "+d["results"][0]["date_basis"]'
}
[ "$(dating alpine)" = "2026-03-02 daily-filename" ] && ok "dating: a daily-log file name wins over frontmatter" || no "daily log date wrong" "$(dating alpine)"
[ "$(dating bramble)" = "2026-02-01 filename" ] && ok "dating: a dated file name wins over frontmatter" || no "dated name wrong" "$(dating bramble)"
[ "$(dating hollyhock)" = "2024-01-01 frontmatter" ] && ok "dating: a future date in a file name (a deadline) falls through to frontmatter" || no "future name date used" "$(dating hollyhock)"
[ "$(dating cobalt)" = "2025-04-10 frontmatter" ] && ok "dating: frontmatter updated: wins over created:" || no "updated: wrong" "$(dating cobalt)"
[ "$(dating dapple)" = "2025-03-03 frontmatter" ] && ok "dating: frontmatter created: when there is no updated:" || no "created: wrong" "$(dating dapple)"
[ "$(dating ember)" = "2023-01-15 mtime" ] && ok "dating: mtime is the last resort" || no "mtime fallback wrong" "$(dating ember)"
[ "$(dating fennel)" = "2023-02-02 mtime" ] && ok "dating: an impossible frontmatter date falls through to mtime" || no "bad date not skipped" "$(dating fennel)"
[ "$(dating garnet)" = "2026-06-15 frontmatter" ] && ok "dating: a date after today is clamped to today" || no "future date not clamped" "$(dating garnet)"

# ================================================================================ recency (S5)
rec() {   # $1 = age in days, env passes through. Prints the recency factor
  ( cd "$F/scripts/memory" && python3 -c 'import sys, recall_rank; print("%.4f" % recall_rank.recency_factor(float(sys.argv[1])))' "$1" 2>&1 )
}
[ "$(rec 0)" = "1.1500" ] && ok "recency: a note dated today gets the full +15%" || no "factor at 0 days" "$(rec 0)"
[ "$(rec 90)" = "1.0750" ] && ok "recency: at 90 days the nudge has halved (the half-life)" || no "factor at 90 days" "$(rec 90)"
[ "$(rec 180)" = "1.0375" ] && ok "recency: at 180 days it has halved again" || no "factor at 180 days" "$(rec 180)"
[ "$(RECALL_HALFLIFE_DAYS=30 rec 30)" = "1.0750" ] && ok "recency: RECALL_HALFLIFE_DAYS sets the half-life" || no "half-life env ignored" "$(RECALL_HALFLIFE_DAYS=30 rec 30)"
[ "$(RECALL_HALFLIFE_DAYS=junk rec 90)" = "1.0750" ] && ok "recency: a junk half-life falls back to 90 days" || no "junk half-life not handled" "$(RECALL_HALFLIFE_DAYS=junk rec 90)"

# ================================================================================ bench fixture (20 notes, 15 queries)
mkbench() {   # $1 = dir, $2 = kit
  local F="$1"; mkagent "$F" "$2"
  local B="Weekly report summary attached."
  # recency pairs: same words, same lexical score, an older and a newer date; the OLDER note sorts first by path
  note "$F" wiki/concepts/alpha-notes.md 'updated: 2025-01-10' "Lantern calibration schedule: recalibrate monthly. $B"
  note "$F" wiki/concepts/beta-notes.md 'updated: 2026-06-01' "Lantern calibration schedule: recalibrate monthly. $B"
  note "$F" memory/2025-02-01.md '' "Checked the harbor tide chart at dawn. $B"
  note "$F" memory/2026-06-12.md '' "Checked the harbor tide chart at dawn. $B"
  note "$F" wiki/concepts/cedar-a.md 'updated: 2024-03-01' "Cedar kiln humidity target. $B"
  note "$F" wiki/concepts/cedar-b.md 'created: 2026-05-30' "Cedar kiln humidity target. $B"
  # a clear relevance winner that is old, against a one-word match that is new
  note "$F" wiki/concepts/ember-full.md 'updated: 2025-06-01' "Ember quartz ledger entries. $B"
  note "$F" wiki/concepts/ember-partial.md 'updated: 2026-06-10' "Ember only mention. $B"
  # plain single-topic notes
  note "$F" wiki/concepts/pelican.md 'updated: 2025-09-09' "Pelican migration route follows the coast. $B"
  note "$F" wiki/concepts/granite.md 'updated: 2025-11-11' "Granite countertop sealant is reapplied yearly. $B"
  note "$F" wiki/concepts/violin.md 'updated: 2026-01-20' "Violin string tension is checked before each concert. $B"
  note "$F" wiki/concepts/saffron.md 'updated: 2026-03-30' "Saffron harvest window is two weeks in autumn. $B"
  # rare word, no boilerplate: found only by its rare word
  note "$F" wiki/concepts/floor-patterns.md 'updated: 2025-05-05' "Tessellate the tiles in a herringbone."
  note "$F" wiki/concepts/mallet-notes.md 'updated: 2025-05-06' "Marimba mallets need replacing yearly."
  # natural-language questions
  note "$F" wiki/concepts/kettles.md 'updated: 2025-08-08' "Spare copper kettles are kept in the cellar."
  note "$F" wiki/concepts/umbrellas.md 'updated: 2025-08-09' "Folding umbrellas hang by the side door."
  # distractors
  note "$F" wiki/concepts/gazette-one.md 'updated: 2025-02-02' "A gazette of unrelated items."
  note "$F" wiki/concepts/gazette-two.md 'updated: 2025-02-03' "Another gazette of other items."
  note "$F" wiki/concepts/gazette-three.md 'updated: 2025-02-04' "Third gazette, still unrelated."
  note "$F" wiki/concepts/gazette-four.md 'updated: 2025-02-05' "Fourth gazette about nothing."
}
# query | expected top file (answerable) or - (not recorded). Sixteen terms or fewer each; a '-' query must be flagged.
BENCH='lantern calibration schedule|wiki/concepts/beta-notes.md
harbor tide chart|memory/2026-06-12.md
cedar kiln humidity|wiki/concepts/cedar-b.md
ember quartz ledger|wiki/concepts/ember-full.md
summary tessellate|wiki/concepts/floor-patterns.md
summary marimba|wiki/concepts/mallet-notes.md
where are the spare copper kettles stored overnight|wiki/concepts/kettles.md
which umbrellas hang by the side door|wiki/concepts/umbrellas.md
pelican migration route|wiki/concepts/pelican.md
granite countertop sealant|wiki/concepts/granite.md
violin string tension|wiki/concepts/violin.md
saffron harvest window|wiki/concepts/saffron.md
zephyr quasar nebula report summary|-
glacier monsoon tundra weekly report|-
volcano estuary delta report summary attached|-'
bench() {   # $1 = kit, prints "top1=a/12 honest=b/15"
  local Fb="$SB/bench-$(basename "$(dirname "$1")")-$$"; mkbench "$Fb" "$1"
  local top=0 honest=0 q want out got flag
  while IFS='|' read -r q want; do
    out="$( cd "$Fb" && python3 scripts/recall.py "$q" --json 2>&1 )"
    got="$(jget '(d["results"] or [{"file":"-"}])[0]["file"]' <<<"$out")"
    flag="$(jget '"yes" if d["coverage"][d["query"]].get("likely_not_recorded") else "no"' <<<"$out")"
    [ -n "${RANK_BENCH_VERBOSE:-}" ] && echo "    [$q] top=$got flag=$flag" >&2
    [ "$want" != "-" ] && [ "$got" = "$want" ] && top=$((top+1))
    if [ "$want" = "-" ]; then [ "$flag" = yes ] && honest=$((honest+1)); else [ "$flag" = no ] && honest=$((honest+1)); fi
  done <<<"$BENCH"
  echo "top1=$top/12 honest=$honest/15"
}
if [ -n "${RANK_BENCH_KIT:-}" ]; then echo "benchmark ($BK): $(bench "$BK")"; exit 0; fi

BENCH_OLD_TOP=7; BENCH_OLD_HONEST=12   # measured on main before this change (RANK_BENCH_KIT run)
res="$(bench "$KIT")"; echo "  benchmark now: $res   (main before this change: top1=$BENCH_OLD_TOP/12 honest=$BENCH_OLD_HONEST/15)"
t1="${res#top1=}"; t1="${t1%%/*}"; hn="${res#*honest=}"; hn="${hn%%/*}"
[ "$t1" -ge "$BENCH_OLD_TOP" ] && [ "$hn" -ge "$BENCH_OLD_HONEST" ] && ok "benchmark: neither axis is worse than before (default stays on)" || no "benchmark got worse: $res"
[ "$t1" -gt "$BENCH_OLD_TOP" ] && ok "benchmark: the new ranking finds more right top hits than before" || no "no top-hit gain: $res"
kw="$(RANK_BENCH_VERBOSE=1 bench "$KIT" 2>&1 >/dev/null | grep -c 'flag=yes')"
[ "$kw" = 0 ] && ok "abstain: keyword only (no semantic score), no query is called 'likely not recorded'" || no "keyword-only abstention fired $kw times"
res0="$(RECALL_RECENCY=legacy RECALL_KW_SHARE_FULL=0 bench "$KIT")"
[ "$res0" = "top1=$BENCH_OLD_TOP/12 honest=$((BENCH_OLD_HONEST))/15" ] || echo "  note: with recency legacy and keyword share off the benchmark reads $res0"

# recency alone would let a one-word new note beat a full old match (rank-only fusion has a 1.6% gap); keyword share prevents it
F="$SB/bench-interplay"; mkbench "$F" "$KIT"
o="$( cd "$F" && RECALL_KW_SHARE_FULL=0 python3 scripts/recall.py "ember quartz ledger" --json 2>&1 )"
[ "$(jget 'd["results"][0]["file"]' <<<"$o")" = "wiki/concepts/ember-partial.md" ] && ok "keyword share off: a new one-word match outranks an old full match (why share is needed)" || no "interplay case did not show the problem" "$(jget 'd["results"][0]["file"]' <<<"$o")"
o="$( cd "$F" && python3 scripts/recall.py "ember quartz ledger" --json 2>&1 )"
[ "$(jget 'd["results"][0]["file"]' <<<"$o")" = "wiki/concepts/ember-full.md" ] && ok "keyword share on: the old full match stays first" || no "share did not protect the full match"
o="$( cd "$F" && python3 scripts/recall.py "summary tessellate" --json 2>&1 )"
[ "$(jget 'd["results"][0]["file"]' <<<"$o")" = "wiki/concepts/floor-patterns.md" ] && ok "keyword share: the note with the rare word beats twelve notes with the common one" || no "rare word not first"
o="$( cd "$F" && RECALL_KW_SHARE_FULL=0 python3 scripts/recall.py "summary tessellate" --json 2>&1 )"
[ "$(jget 'd["results"][0]["file"]' <<<"$o")" != "wiki/concepts/floor-patterns.md" ] && ok "keyword share off (RECALL_KW_SHARE_FULL=0): the rare-word note is not first" || no "share env has no effect"
o="$( cd "$F" && RECALL_RECENCY=legacy python3 scripts/recall.py "lantern calibration schedule" --json 2>&1 )"
[ "$(jget 'd["results"][0]["file"]' <<<"$o")" = "wiki/concepts/alpha-notes.md" ] && ok "RECALL_RECENCY=legacy restores the old rule (mtime, so the tie falls to the path)" || no "legacy switch ineffective"

# ================================================================================ output fields (S6)
o="$( cd "$F" && python3 scripts/recall.py "harbor tide chart" --json 2>&1 )"
[ "$(jget 'd["today"]' <<<"$o")" = "2026-06-15" ] && ok "--json has today" || no "no today in --json" "$o"
[ "$(jget 'd["results"][0]["event_date"]+"|"+d["results"][0]["date_basis"]+"|"+d["results"][0]["origin"]' <<<"$o")" = "2026-06-12|daily-filename|memory" ] \
  && ok "--json: each hit has event_date, date_basis and origin" || no "per-hit fields wrong" "$(jget 'd["results"][0]' <<<"$o")"
[ "$(jget 'sorted(set(["file","via","snippet","links"]) - set(d["results"][0]))' <<<"$o")" = "[]" ] \
  && [ "$(jget 'sorted(set(["semantic","semantic_status","coverage","query","results"]) - set(d))' <<<"$o")" = "[]" ] \
  && [ "$(jget 'sorted(set(["confidence","gaps","notes","unmatched_terms","corroborated_hits","semantic_hits"]) - set(d["coverage"]["harbor tide chart"]))' <<<"$o")" = "[]" ] \
  && ok "--json: every old key is still there (only keys were added)" || no "an old --json key is gone" "$o"
o="$( cd "$F" && python3 scripts/recall.py --batch "harbor tide chart" "pelican migration route" 2>&1 )"
[ "$(jget 'd["today"]+d["batch"]["pelican migration route"][0]["origin"]' <<<"$o")" = "2026-06-15wiki" ] && ok "--batch carries today and the per-hit fields" || no "batch fields missing" "$o"
t="$( cd "$F" && python3 scripts/recall.py "harbor tide chart" 2>/dev/null )"
[ "$(<<<"$t" sed -n 2p)" = "today: 2026-06-15" ] && ok "text: a today: line follows the banner" || no "no today: line" "$(<<<"$t" head -4)"
<<<"$t" grep -qF '      date: 2026-06-12 (daily-filename) | origin: memory' && ok "text: one date/basis/origin line per hit" || no "no per-hit date line" "$t"
[ "$(<<<"$t" head -1 | cut -c1-8)" = 'recall: ' ] && ok "text: the banner is still the first line" || no "banner moved"
o="$( cd "$F" && python3 scripts/recall.py "granite countertop sealant" --json 2>&1 )"
[ "$(jget 'd["results"][0]["origin"]' <<<"$o")" = wiki ] && ok "origin: a wiki note says wiki" || no "wiki origin wrong"
mkdir -p "$F/memory/transcripts"; note "$F" memory/transcripts/call-one.md 'updated: 2026-06-01' "Spoken about the vineyard."
o="$( cd "$F" && python3 scripts/recall.py "vineyard" --json 2>&1 )"
[ "$(jget 'd["results"][0]["origin"]' <<<"$o")" = transcript ] && ok "origin: a note under transcripts/ says transcript" || no "transcript origin wrong" "$o"

# ================================================================================ confidence (G16, G18) with a fake semantic arm
V="$XDG_DATA_HOME/talos/venv/bin"; mkdir -p "$V"; touch "$V/../.talos-memory-ok"
cat > "$V/python" <<'FAKE'
#!/bin/bash
# stands in for mem_search.py: every query gets one hit, the note named by FAKE_PATH, scored FAKE_SCORE
python3 -c '
import json, os, sys
qs = json.load(sys.stdin)
hit = {"path": os.environ["FAKE_PATH"], "heading": "H", "score": float(os.environ["FAKE_SCORE"]), "distance": 0.5, "snippet": "x"}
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
note "$A" wiki/concepts/m7.md 'updated: 2026-06-01' "u01 u02 u03 u04 u05"                                  # holds 5 of 7 (71.4%)
Q16="t01 t02 t03 t04 t05 t06 t07 t08 t09 t10 t11 t12 t13 t14 t15 t16"; Q7="u01 u02 u03 u04 u05 u06 u07"
conf() {   # $1 = note, $2 = query, $3 = score. Prints "confidence|abstain|gaps text"
  ( cd "$A" && FAKE_PATH="wiki/concepts/$1.md" FAKE_SCORE="$3" python3 scripts/recall.py "$2" --json 2>&1 ) \
    | python3 -c 'import json,sys; c=json.load(sys.stdin); c=c["coverage"][c["query"]]; print(c["confidence"]+"|"+str(c.get("likely_not_recorded"))+"|"+" ".join(c["gaps"]))'
}
c="$(conf m16 "$Q16" 0.69)"; [ "${c%%|*}" = low ] && [ "$(cut -d'|' -f2 <<<"$c")" = True ] && <<<"$c" grep -q 'likely NOT recorded' && ok "abstain: 68.75% coverage and score 0.69 gives low and 'likely not recorded'" || no "no abstention at 69%/0.69" "$c"
c="$(conf m16 "$Q16" 0.71)"; [ "$(cut -d'|' -f2 <<<"$c")" != True ] && ok "abstain: score 0.71 (coverage 68.75%) does not abstain" || no "abstained at score 0.71" "$c"
c="$(conf m7 "$Q7" 0.69)";  [ "$(cut -d'|' -f2 <<<"$c")" != True ] && ok "abstain: coverage 71.4% (score 0.69) does not abstain" || no "abstained at 71% coverage" "$c"
c="$(conf m7 "$Q7" 0.71)";  [ "$(cut -d'|' -f2 <<<"$c")" != True ] && [ "${c%%|*}" != low ] && ok "abstain: 71% coverage and 0.71 keeps its normal confidence" || no "strong answer lowered" "$c"
c="$(RECALL_ABSTAIN_COVERAGE=0 conf m16 "$Q16" 0.69)"; [ "$(cut -d'|' -f2 <<<"$c")" != True ] && ok "abstain: RECALL_ABSTAIN_COVERAGE=0 switches it off" || no "abstention cannot be switched off" "$c"
note "$A" wiki/concepts/full.md 'updated: 2026-06-01' "wombat quokka"
c="$(conf full "wombat quokka" 0.54)"; <<<"$c" grep -q 'Weak top score (0.54)' && ok "weak: a top score of 0.54 is called weak (threshold 0.55)" || no "0.54 not weak" "$c"
c="$(conf full "wombat quokka" 0.56)"; <<<"$c" grep -q 'Weak top score' && no "0.56 called weak" "$c" || ok "weak: a top score of 0.56 is not weak"
c="$(conf full "wombat quokka" 0.80)"; [ "${c%%|*}" != low ] && [ "$(cut -d'|' -f2 <<<"$c")" != True ] && ok "a strong, fully covered answer is not low and not abstained" || no "strong answer flagged" "$c"

# independent arm reports: every arm that says nothing says so on its own line
o="$( cd "$SB/dating" && python3 scripts/recall.py "alpine" --json 2>&1 )"
g="$(jget '" ".join(d["coverage"]["alpine"]["gaps"])' <<<"$o")"
<<<"$g" grep -q 'Semantic search contributed nothing' && <<<"$g" grep -q 'BOTH' && ok "arms: a keyword-only answer reports the missing meaning arm AND the missing corroboration" || no "arm reports merged" "$g"

# the old-hit note follows the event date, not the file's mtime
N="$SB/age"; mkagent "$N" "$KIT"
note "$N" wiki/concepts/stale-event.md 'updated: 2025-01-01' "A note about quince."; touch "$N/wiki/concepts/stale-event.md"
note "$N" wiki/concepts/fresh-event.md 'updated: 2026-06-10' "A note about rhubarb."
o="$( cd "$N" && python3 scripts/recall.py "quince" --json 2>&1 )"; <<<"$(jget 'd["coverage"]["quince"]["notes"]' <<<"$o")" grep -q 'older than 90 days' && ok "age note: a new file with an old event date counts as old" || no "mtime used for age" "$o"
o="$( cd "$N" && python3 scripts/recall.py "rhubarb" --json 2>&1 )"; <<<"$(jget 'd["coverage"]["rhubarb"]["notes"]' <<<"$o")" grep -q 'older than 90 days' && no "an old file with a fresh event date was called old" || ok "age note: an old file with a fresh event date is not old"

# the gap log keys off confidence none/low only, and only with a healthy semantic arm; the vocabulary must not change
[ "$(jget 'sorted(set(c["confidence"] for c in d["coverage"].values()))[0] in ["high","low","medium","none"]' <<<"$( cd "$A" && python3 scripts/recall.py --batch "$Q16" 2>&1 )")" = True ] && ok "confidence stays one of none/low/medium/high (what the gap log reads)" || no "confidence vocabulary changed"
if [ -f "$KIT/scripts/gap_log.py" ]; then
  cp "$KIT/scripts/gap_log.py" "$A/scripts/"; mkdir -p "$A/hooks"; cp "$KIT/hooks/_talos_common.py" "$A/hooks/"
  export XDG_STATE_HOME="$SB/xdg-state"
  GL="$( cd "$A" && python3 -c 'import sys; sys.path.insert(0,"scripts"); import gap_log; print(gap_log.log_path())' )"
  ( cd "$A" && FAKE_PATH=wiki/concepts/m16.md FAKE_SCORE=0.69 python3 scripts/recall.py "$Q16" >/dev/null 2>&1 )
  weak="$(cat "$GL" 2>/dev/null | wc -l | tr -d ' ')"
  ( cd "$A" && FAKE_PATH=wiki/concepts/full.md FAKE_SCORE=0.9 python3 scripts/recall.py "wombat quokka" >/dev/null 2>&1 )
  strong="$(cat "$GL" 2>/dev/null | wc -l | tr -d ' ')"
  [ "$weak" -ge 1 ] && [ "$strong" = "$weak" ] && ok "gap log: a weak answer is logged, a strong one adds nothing" || no "gap log behaviour changed" "weak=$weak strong=$strong"
else echo "  skip gap-log checks (scripts/gap_log.py is not in this tree yet)"; fi

echo
echo "recall-rank: PASS $PASS FAIL $FAIL"
[ "$FAIL" = 0 ]
