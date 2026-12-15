#!/usr/bin/env bash
# test-recall-entity.sh -- the entity arm and the search lock of scripts/recall.py (B66 #9).
#
#   * entity arm: a query that names an entity the gazetteer knows brings that entity's note first, then the notes that link to
#     it (most links first), tagged `entity`, fused at weight 0.8
#   * it is never corroboration: confidence and the corroborated count are the same with the arm on and off
#   * fail soft: no gazetteer, a corrupt one, a stale entry, a gazetteer for another folder, or a reflex that will not load
#     leave the output byte-identical to RECALL_ENTITY=0
#   * a private or personal note is never returned
#   * lock: .index/recall.lock (0600, never a followed symlink); a second search waits for the first, for a bounded time, and
#     on timeout runs anyway after one line on stderr
#   * the reflex hook is not edited
#
# No model, no network. The semantic arm, where a check needs one, is a fake shell script as in test-recall-rank.sh. All notes use
# neutral made-up words; "today" and the time zone are pinned. Portable: bash 3.2, BSD tools (no in-place sed, no timeout command).
set -uo pipefail
export PYTHONDONTWRITEBYTECODE=1
KIT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$KIT/scripts/_test-env.sh"
PASS=0; FAIL=0
ok(){ PASS=$((PASS+1)); printf '  ok   %s\n' "$1"; }
no(){ FAIL=$((FAIL+1)); printf '  FAIL %s\n' "$1"; [ -n "${2:-}" ] && printf '       %s\n' "$2"; }

SB="$(mktemp -d)" || exit 2
case "$SB" in /*/*) ;; *) echo "suspicious temp dir '$SB'" >&2; exit 2 ;; esac
HOLDER_PID=""
cleanup() { [ -n "$HOLDER_PID" ] && kill "$HOLDER_PID" 2>/dev/null; rm -rf "$SB"; }
trap cleanup EXIT
export HOME="$SB/home"; mkdir -p "$HOME"
talos_test_sandbox "$SB"
export XDG_DATA_HOME="$SB/xdg" XDG_STATE_HOME="$SB/state"
export TZ=UTC TALOS_RECALL_TODAY=2026-06-15 TALOS_RG=/nonexistent/rg TALOS_RECALL_RERANK=0 TALOS_NO_GAPLOG=1
unset RECALL_ENTITY RECALL_ENTITY_WEIGHT RECALL_LOCK_WAIT CLAUDE_PROJECT_DIR

jget() { python3 -c 'import json,sys; d=json.load(sys.stdin); print(eval(sys.argv[1]))' "$1" 2>&1; }   # the expression is a literal in this file

mkagent() {   # $1 = dir. An agent folder with the search scripts, the hooks and the gazetteer builder in it
  local F="$1"; rm -rf "$F"; mkdir -p "$F/scripts/memory" "$F/hooks" "$F/wiki/concepts" "$F/wiki/personal" "$F/memory"
  cp "$KIT/scripts/recall.py" "$KIT/scripts/wiki-gazetteer.py" "$F/scripts/"; cp "$KIT"/scripts/memory/*.py "$F/scripts/memory/"
  cp "$KIT"/hooks/*.py "$F/hooks/"
}
note() {   # $1 = agent dir, $2 = relative path, $3 = extra frontmatter lines (may be empty), $4 = body
  local f="$1/$2"; mkdir -p "$(dirname "$f")"
  { printf -- '---\ntitle: Note\n'; [ -n "$3" ] && printf '%b\n' "$3"; printf -- '---\n%s\n' "$4"; } > "$f"
  touch -t 202001010000 "$f"
}
entity_note() {   # $1 = agent dir: an entity with an alias, and notes that link to it (2 links, 1 link, none)
  note "$1" wiki/concepts/orrery-atlas.md 'title: Orrery Atlas\naliases: [zeph]\ndescription: the atlas project' "The atlas keeps star charts. Also called zeph."
  note "$1" wiki/concepts/linker-two.md '' "Charts are in [[orrery-atlas]] and again [[orrery-atlas|the atlas]]."
  note "$1" wiki/concepts/linker-one.md '' "One pointer to [[orrery-atlas]] only."
  note "$1" wiki/concepts/unrelated.md '' "Nothing about charts here, just bread."
}
gaz() { ( cd "$1" && python3 scripts/wiki-gazetteer.py >/dev/null 2>&1 ); }   # builds the gazetteer into the state folder
gaz_path() { ( cd "$1" && python3 -c 'import sys; sys.path.insert(0,"hooks"); import _talos_common as C; print(C.state_dir() + "/gazetteer.json")' ); }
RA() { ( cd "$F" && python3 scripts/recall.py "$@" 2>&1 ); }
via_of() { jget '[(r["file"].split("/")[-1], "+".join(r["via"])) for r in d["results"]]' ; }

# ====================================================================== the entity arm: order, tags, weight
F="$SB/ent"; mkagent "$F"; entity_note "$F"; gaz "$F"
on="$(RA "zeph" --json)"; off="$(RECALL_ENTITY=0 RA "zeph" --json)"
[ "$(jget '[r["file"].split("/")[-1] for r in d["results"]]' <<<"$on")" = "['orrery-atlas.md', 'linker-two.md', 'linker-one.md']" ] \
  && ok "entity: the entity note comes first, then its linkers, most links first" || no "entity order wrong" "$(via_of <<<"$on")"
[ "$(jget '[r["via"] for r in d["results"]]' <<<"$on")" = "[['entity', 'lexical'], ['entity'], ['entity']]" ] \
  && ok "entity: each hit is tagged entity (the entity note also by the keyword arm)" || no "entity tags wrong" "$(via_of <<<"$on")"
[ "$(jget '[r["file"].split("/")[-1] for r in d["results"]]' <<<"$off")" = "['orrery-atlas.md']" ] \
  && ok "entity: with the arm off the linkers are not found (the arm adds them)" || no "arm off still finds linkers" "$(via_of <<<"$off")"
o="$(RA "who is Orrery Atlas" --json)"
[ "$(jget 'd["results"][0]["file"]' <<<"$o")" = "wiki/concepts/orrery-atlas.md" ] && ok "entity: a title spelled out resolves like an alias" || no "title form not resolved" "$o"
o="$(RA "bread" --json)"; <<<"$o" grep -q '"entity"' && no "a query naming no entity got an entity tag" || ok "entity: a query naming no entity adds no entity hit"
o="$(RA "zeph")"; <<<"$o" grep -q "\[entity" && ok "entity: the text output shows the tag" || no "text output has no entity tag" "$o"

# weight: 0 switches the arm's fusion off; the env value is the arm's weight (a bigger one lifts a linker over a keyword-only hit)
note "$F" wiki/concepts/zeph-diary.md '' "zeph diary entry about bread."          # keyword-only hit with 'zeph' in its name: ranks above linkers at 0.8
o="$(RA "zeph" --json)"; [ "$(jget '[r["file"].split("/")[-1] for r in d["results"]][:2]' <<<"$o")" = "['orrery-atlas.md', 'zeph-diary.md']" ] \
  && ok "weight: at the default 0.8 a keyword hit with the name in its file name stays above the linkers" || no "default weight order" "$(via_of <<<"$o")"
o="$(RECALL_ENTITY_WEIGHT=5 RA "zeph" --json)"; [ "$(jget '[r["file"].split("/")[-1] for r in d["results"]][:3]' <<<"$o")" = "['orrery-atlas.md', 'linker-two.md', 'linker-one.md']" ] \
  && ok "weight: RECALL_ENTITY_WEIGHT=5 lifts the linkers above that hit" || no "weight env ignored" "$(via_of <<<"$o")"
o="$(RECALL_ENTITY_WEIGHT=0 RA "zeph" --json)"; [ "$o" = "$(RECALL_ENTITY=0 RA "zeph" --json)" ] && ok "weight: 0 is the same as the arm off" || no "weight 0 differs from off"
rm -f "$F/wiki/concepts/zeph-diary.md"

# ====================================================================== never corroboration (G17 holds with the arm on)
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
python3 - "$F/.index/memory.db" <<'PY'
import os, sqlite3, sys
p = sys.argv[1]; os.makedirs(os.path.dirname(p), exist_ok=True)
c = sqlite3.connect(p); c.execute("PRAGMA journal_mode=WAL"); c.execute("CREATE TABLE chunks(id INTEGER PRIMARY KEY, path TEXT, heading TEXT, text TEXT)")
c.execute("INSERT INTO chunks(path,heading,text) VALUES('wiki/concepts/orrery-atlas.md','H','t')"); c.commit(); c.close()
for ext in ("-wal", "-shm"):
    try: os.remove(p + ext)
    except OSError: pass
PY
touch "$F/.index/.last-index-ok"
cov() { jget '(c := d["coverage"][d["query"]]) and (c["confidence"], c["corroborated_hits"], c["semantic_hits"])' ; }
# keyword hit only (no semantic hit on the entity note): the entity arm must not make it a corroborated hit
a="$(FAKE_PATH=wiki/concepts/unrelated.md FAKE_SCORE=0.9 RA "zeph" --json)"; b="$(RECALL_ENTITY=0 FAKE_PATH=wiki/concepts/unrelated.md FAKE_SCORE=0.9 RA "zeph" --json)"
[ "$(cov <<<"$a")" = "$(cov <<<"$b")" ] && [ "$(jget 'd["coverage"][d["query"]]["corroborated_hits"]' <<<"$a")" = 0 ] \
  && ok "never corroboration: an entity hit is not a second arm (corroborated 0, same confidence as arm off)" || no "entity counted as an arm" "on=$(cov <<<"$a") off=$(cov <<<"$b")"
[ "$(jget '"entity" in d["results"][0]["via"]' <<<"$a")" = True ] && ok "never corroboration: the arm really ran in that case (the entity tag is there)" || no "entity arm did not run in the corroboration case" "$(via_of <<<"$a")"
# a note found by keyword AND meaning is one corroborated hit with the arm on or off; the entity tag adds nothing
a="$(FAKE_PATH=wiki/concepts/orrery-atlas.md FAKE_SCORE=0.9 RA "zeph" --json)"; b="$(RECALL_ENTITY=0 FAKE_PATH=wiki/concepts/orrery-atlas.md FAKE_SCORE=0.9 RA "zeph" --json)"
[ "$(cov <<<"$a")" = "$(cov <<<"$b")" ] && [ "$(jget 'd["coverage"][d["query"]]["corroborated_hits"]' <<<"$a")" = 1 ] \
  && ok "never corroboration: keyword + meaning + entity is still ONE corroborated hit, confidence unchanged" || no "confidence moved with the entity arm" "on=$(cov <<<"$a") off=$(cov <<<"$b")"
# an entity-only hit (a linker no other arm found) does not turn a keyword-only answer into a corroborated one
a="$(FAKE_PATH=wiki/concepts/linker-one.md FAKE_SCORE=0.9 RA "zeph" --json)"
[ "$(jget 'd["coverage"][d["query"]]["corroborated_hits"]' <<<"$a")" = 0 ] && ok "never corroboration: a linker found by meaning and entity only is not corroborated" || no "linker counted as corroborated" "$(via_of <<<"$a")"

# ====================================================================== fail soft: byte-identical to the arm off
same_as_off() {   # $1 = label; runs on the current $F. The query is the one that works above
  local a b; a="$(RA "zeph" 2>&1)"; b="$(RECALL_ENTITY=0 RA "zeph" 2>&1)"
  [ "$a" = "$b" ] && ! <<<"$a" grep -q 'entity' && ok "fail soft: $1 -- output is byte-identical to the arm off" || no "fail soft: $1 changed the output" "$(diff <(echo "$a") <(echo "$b") | head -5)"
}
W="$SB/soft"
mkagent "$W"; entity_note "$W"; F="$W"; same_as_off "no gazetteer at all"
gaz "$W"; GP="$(gaz_path "$W")"; [ -f "$GP" ] || no "test set-up: no gazetteer written at $GP"
cp "$GP" "$SB/gaz.good"
printf '{"notes": [' > "$GP"; same_as_off "a corrupt gazetteer"
printf '[]' > "$GP"; same_as_off "a gazetteer that is not an object"
printf '{"notes":[{"p":"wiki/concepts/orrery-atlas.md"}],"alias":{"zeph":[7]},"title":{},"surname":{},"given":{}}' > "$GP"; same_as_off "an entry that points past the note list"
cp "$SB/gaz.good" "$GP"; rm -f "$W/wiki/concepts/orrery-atlas.md"
note "$W" wiki/concepts/other.md '' "A note holding the word zeph."; same_as_off "a stale entry (the note is gone)"
# a gazetteer built for another folder: its note paths exist nowhere here
O="$SB/other"; mkagent "$O"; note "$O" wiki/concepts/elsewhere-note.md 'title: Elsewhere\naliases: [zeph]' "Another folder's note."; gaz "$O"
mkagent "$W"; entity_note "$W"; cp "$(gaz_path "$O")" "$GP"; same_as_off "a gazetteer built for another folder"
# the reflex cannot load
mkagent "$W"; entity_note "$W"; gaz "$W"
printf 'raise RuntimeError("broken")\n' > "$W/hooks/memory-reflex.py"; same_as_off "a reflex that raises on import"
printf 'import sys\nprint("noise on stdout")\nsys.exit(5)\n' > "$W/hooks/memory-reflex.py"; same_as_off "a reflex that prints and exits on import"
cp "$KIT/hooks/memory-reflex.py" "$W/hooks/"; rm -f "$W/hooks/_talos_names.py"; same_as_off "a reflex whose helper module is missing"
rm -f "$W/hooks/memory-reflex.py"; same_as_off "no reflex file"
# the control: the same folder with everything in place does use the arm
mkagent "$W"; entity_note "$W"; gaz "$W"; F="$W"
[ "$(RA "zeph" --json | jget '"entity" in d["results"][0]["via"]' )" = True ] && ok "fail soft: the control (everything in place) does use the entity arm" || no "control run has no entity arm"
RECALL_ENTITY=off RA "zeph" --json | grep -q '"entity"' && no "RECALL_ENTITY=off still tags entity" || ok "RECALL_ENTITY=off switches the arm off"
# the arm serves its own agent folder: a reflex that resolves another folder's state gives nothing
o="$(CLAUDE_PROJECT_DIR="$SB/ent" RA "zeph" --json)"; <<<"$o" grep -q '"entity"' && no "an arm for another folder answered" || ok "fail soft: a reflex rooted at another agent folder gives no entity arm"

# ====================================================================== private and personal notes are never returned
P="$SB/priv"; mkagent "$P"; entity_note "$P"
note "$P" wiki/personal/vault-zorp.md 'title: Zorp\naliases: [zorp]' "A private vault note about zorp."
note "$P" wiki/personal/links-atlas.md '' "A private note that links [[orrery-atlas]] and [[orrery-atlas]] and [[orrery-atlas]]."
note "$P" wiki/examples/sample-quux.md 'title: Quux\naliases: [quux]' "A made-up example note about quux."
mkdir -p "$P/wiki/Personal"; note "$P" wiki/Personal/caps-vault.md 'title: Vexil\naliases: [vexil]' "A vault note about vexil."
gaz "$P"; GP="$(gaz_path "$P")"
python3 - "$GP" <<'PY'
import json, sys
p = sys.argv[1]; g = json.load(open(p))
for rel, key in (("wiki/personal/vault-zorp.md", "zorp"), ("wiki/examples/sample-quux.md", "quux"), ("wiki/Personal/caps-vault.md", "vexil")):
    g["notes"].append({"p": rel, "t": key.title(), "d": "", "ty": "x", "e": 1, "pe": 0})
    g["alias"][key] = [len(g["notes"]) - 1]
json.dump(g, open(p, "w"))
PY
F="$P"
for w in zorp quux vexil; do
  o="$(RA "$w" --json)"
  [ "$(jget 'len([r for r in d["results"] if "entity" in r["via"]])' <<<"$o")" = 0 ] && ! <<<"$o" grep -q 'personal\|Personal\|examples/sample' \
    && ok "private: a gazetteer entry for a vault or example note ('$w') returns nothing from it" || no "private note returned for '$w'" "$(via_of <<<"$o")"
done
o="$(RA "zeph" --json)"
! <<<"$o" grep -q 'links-atlas' && [ "$(jget 'len(d["results"])' <<<"$o")" = 3 ] && ok "private: a vault note that links to the entity is not a linker" || no "vault linker returned" "$(via_of <<<"$o")"
# a gazetteer path that walks out of the folder or through a link is refused as the reflex refuses it
mkdir -p "$SB/outside"; printf -- '---\ntitle: Out\n---\nzeph outside\n' > "$SB/outside/out.md"; ln -s "$SB/outside" "$P/wiki/concepts/linkdir"
python3 - "$GP" <<'PY'
import json, sys
p = sys.argv[1]; g = json.load(open(p))
for rel, key in (("wiki/concepts/linkdir/out.md", "linkout"), ("../outside/out.md", "dotsout")):
    g["notes"].append({"p": rel, "t": key, "d": "", "ty": "x", "e": 1, "pe": 0}); g["alias"][key] = [len(g["notes"]) - 1]
json.dump(g, open(p, "w"))
PY
for w in linkout dotsout; do
  o="$(RA "$w" --json)"; [ "$(jget 'len([r for r in d["results"] if "entity" in r["via"]])' <<<"$o")" = 0 ] && ok "private: an entry through a link or a '..' ('$w') is refused like the reflex refuses it" || no "path outside the folder returned for '$w'" "$o"
done
unlink "$P/wiki/concepts/linkdir"

# ====================================================================== the lock
LF="$SB/lock"; mkagent "$LF"; entity_note "$LF"; gaz "$LF"; F="$LF"
cat > "$SB/hold.py" <<'PY'
# hold.py LOCKFILE READYFILE RELEASEDFILE SECONDS: take the lock, say so, keep it, write the time just before letting go
import fcntl, os, sys, time
lock, ready, released, secs = sys.argv[1], sys.argv[2], sys.argv[3], float(sys.argv[4])
fd = os.open(lock, os.O_RDWR | os.O_CREAT, 0o600)
fcntl.flock(fd, fcntl.LOCK_EX)
open(ready, "w").write("held")
time.sleep(secs)
open(released, "w").write(repr(time.time()))
PY
now() { python3 -c 'import time; print(time.time())'; }
hold() {   # $1 = seconds: start a holder in the background, wait (bounded) until it has the lock
  rm -f "$SB/ready" "$SB/released"; mkdir -p "$LF/.index"
  python3 "$SB/hold.py" "$LF/.index/recall.lock" "$SB/ready" "$SB/released" "$1" & HOLDER_PID=$!
  local i; for i in $(seq 1 100); do [ -e "$SB/ready" ] && return 0; sleep 0.1; done
  return 1
}

o="$(RA "zeph" --json)"
[ "$(python3 -c 'import os,sys; print(oct(os.stat(sys.argv[1]).st_mode & 0o777))' "$LF/.index/recall.lock")" = 0o600 ] && ok "lock: .index/recall.lock is created with mode 0600" || no "lock file mode wrong"
[ "$(jget 'len(d["results"])' <<<"$o")" -ge 1 ] && ok "lock: an uncontended search is unchanged" || no "uncontended search broke" "$o"

if hold 2; then
  t0="$(now)"; out="$( cd "$LF" && RECALL_LOCK_WAIT=20 python3 scripts/recall.py "zeph" --json 2>"$SB/err" )"; rc=$?; t1="$(now)"
  wait "$HOLDER_PID" 2>/dev/null; HOLDER_PID=""
  rel="$(cat "$SB/released" 2>/dev/null || echo 0)"
  python3 -c 'import sys; t0,t1,rel=map(float,sys.argv[1:4]); sys.exit(0 if t1-t0>=1.0 and t1-t0<12 and t1>=rel else 1)' "$t0" "$t1" "$rel" \
    && ok "lock: a second search waits for the first (it ended after the holder let go) and the wait is bounded" \
    || no "second search did not wait for the holder, or waited too long" "t0=$t0 t1=$t1 released=$rel"
  [ "$rc" = 0 ] && [ "$(jget 'len(d["results"])' <<<"$out")" -ge 1 ] && [ ! -s "$SB/err" ] && ok "lock: the waiting search then answers normally, with nothing on stderr" || no "waiting search failed or was noisy" "rc=$rc err=$(cat "$SB/err")"
else no "test set-up: the holder never took the lock"; kill "$HOLDER_PID" 2>/dev/null; HOLDER_PID=""; fi

if hold 60; then
  t0="$(now)"; out="$( cd "$LF" && RECALL_LOCK_WAIT=0.6 python3 scripts/recall.py "zeph" --json 2>"$SB/err" )"; rc=$?; t1="$(now)"
  kill "$HOLDER_PID" 2>/dev/null; wait "$HOLDER_PID" 2>/dev/null; HOLDER_PID=""
  python3 -c 'import sys; t0,t1=map(float,sys.argv[1:3]); sys.exit(0 if 0.5<=t1-t0<10 else 1)' "$t0" "$t1" && ok "lock: a held lock is waited for as long as RECALL_LOCK_WAIT says and no longer" || no "timeout not bounded by RECALL_LOCK_WAIT" "t0=$t0 t1=$t1"
  [ "$rc" = 0 ] && [ "$(jget 'len(d["results"])' <<<"$out")" -ge 1 ] && ok "lock: on timeout the search runs anyway and answers" || no "timeout search failed" "rc=$rc"
  [ "$(wc -l < "$SB/err" | tr -d ' ')" = 1 ] && <<<"$(cat "$SB/err")" grep -q 'running without it' && ok "lock: on timeout one line on stderr says it runs without the lock" || no "timeout note missing or not one line" "$(cat "$SB/err")"
else no "test set-up: the holder never took the lock"; kill "$HOLDER_PID" 2>/dev/null; HOLDER_PID=""; fi
if hold 60; then
  out="$( cd "$LF" && RECALL_LOCK_WAIT=0 python3 scripts/recall.py "zeph" --json 2>"$SB/err" )"; rc=$?
  kill "$HOLDER_PID" 2>/dev/null; wait "$HOLDER_PID" 2>/dev/null; HOLDER_PID=""
  [ "$rc" = 0 ] && grep -q 'running without it' "$SB/err" && ok "lock: RECALL_LOCK_WAIT=0 does not wait at all" || no "RECALL_LOCK_WAIT=0 waited or failed" "rc=$rc $(cat "$SB/err")"
else no "test set-up: the holder never took the lock"; kill "$HOLDER_PID" 2>/dev/null; HOLDER_PID=""; fi
out="$( cd "$LF" && RECALL_LOCK_WAIT=abc python3 scripts/recall.py "zeph" --json 2>&1 )"; [ "$(jget 'len(d["results"])' <<<"$out")" -ge 1 ] && ok "lock: a junk RECALL_LOCK_WAIT falls back to the default and the search runs" || no "junk wait broke the search" "$out"

# a symlinked lock file is never followed (and never written through)
rm -f "$LF/.index/recall.lock"; printf 'keep' > "$SB/victim"; chmod 644 "$SB/victim"; ln -s "$SB/victim" "$LF/.index/recall.lock"
out="$( cd "$LF" && python3 scripts/recall.py "zeph" --json 2>"$SB/err" )"; rc=$?
[ "$rc" = 0 ] && [ "$(jget 'len(d["results"])' <<<"$out")" -ge 1 ] && ok "lock: a symlinked lock file does not stop the search" || no "symlinked lock broke the search" "rc=$rc"
[ "$(cat "$SB/victim")" = keep ] && [ "$(python3 -c 'import os,sys; print(oct(os.stat(sys.argv[1]).st_mode & 0o777))' "$SB/victim")" = 0o644 ] && [ -L "$LF/.index/recall.lock" ] \
  && ok "lock: the link's target is not opened, written or re-moded" || no "the symlink target was touched"
[ "$(wc -l < "$SB/err" | tr -d ' ')" = 1 ] && grep -q 'link' "$SB/err" && ok "lock: a symlinked lock file gets one line on stderr" || no "no note for the symlink" "$(cat "$SB/err")"
unlink "$LF/.index/recall.lock"; mkdir "$LF/.index/recall.lock"
rm -rf "$XDG_STATE_HOME/talos" "$LF/.index/lock-off-note-date"        # the "not used" note is once a day: forget that it was said
out="$( cd "$LF" && python3 scripts/recall.py "zeph" --json 2>"$SB/err" )"; rc=$?
[ "$rc" = 0 ] && [ "$(jget 'len(d["results"])' <<<"$out")" -ge 1 ] && [ "$(wc -l < "$SB/err" | tr -d ' ')" = 1 ] && ok "lock: a lock path that is a folder is noted and the search still runs" || no "folder at the lock path broke the search" "rc=$rc $(cat "$SB/err")"
# the once-a-day stamp is never written through a link (security review)
rm -rf "$XDG_STATE_HOME/talos"; printf 'keep' > "$SB/victim2"; rm -f "$LF/.index/lock-off-note-date"; ln -s "$SB/victim2" "$LF/.index/lock-off-note-date"
( cd "$LF" && python3 scripts/recall.py "zeph" --json >/dev/null 2>&1 )
[ "$(cat "$SB/victim2")" = keep ] && [ -L "$LF/.index/lock-off-note-date" ] && ok "lock: a symlinked day stamp is not written through" || no "the day stamp was written through a link" "$(cat "$SB/victim2")"
unlink "$LF/.index/lock-off-note-date"
rmdir "$LF/.index/recall.lock"

# help prints and exits without taking the lock
rm -rf "$LF/.index/recall.lock"; ( cd "$LF" && python3 scripts/recall.py --help >/dev/null 2>&1 ); [ ! -e "$LF/.index/recall.lock" ] && ok "lock: --help does not create a lock file" || no "--help took the lock"


# a read-only index folder: an existing lock file is still locked, silently; with none, the note is said at most once a day
if [ "$(id -u)" = 0 ]; then echo "  skip the read-only lock checks (running as root: permissions do not bind)"; else
LR="$SB/lockro"; mkagent "$LR"; entity_note "$LR"; gaz "$LR"; mkdir -p "$LR/.index"
TAKE='import sys; sys.path.insert(0, sys.argv[1]); import recall_lock as L; a = L.take(sys.argv[2], 0); sys.stderr = open("/dev/null", "w"); b = L.take(sys.argv[2], 0); print(a is not None, b is None)'
rm -rf "$XDG_STATE_HOME/talos"; : > "$LR/.index/recall.lock"; chmod 444 "$LR/.index/recall.lock"; chmod 555 "$LR/.index"
o="$(python3 -c "$TAKE" "$LR/scripts/memory" "$LR/.index" 2>"$SB/err")"
[ "$o" = "True True" ] && [ ! -s "$SB/err" ] && ok "lock: a read-only index with a lock file still locks (a second taker is held off) and says nothing" || no "read-only existing lock not used" "$o $(cat "$SB/err")"
out="$( cd "$LR" && python3 scripts/recall.py "zeph" --json 2>"$SB/err" )"
[ "$(jget 'len(d["results"])' <<<"$out")" -ge 1 ] && [ ! -s "$SB/err" ] && ok "lock: a search over a read-only index with a lock file prints nothing on stderr" || no "read-only search was noisy or failed" "$(cat "$SB/err")"
chmod 755 "$LR/.index"; unlink "$LR/.index/recall.lock"; chmod 555 "$LR/.index"; rm -rf "$XDG_STATE_HOME/talos"
python3 -c "$TAKE" "$LR/scripts/memory" "$LR/.index" >/dev/null 2>"$SB/err"; python3 -c "$TAKE" "$LR/scripts/memory" "$LR/.index" >/dev/null 2>>"$SB/err"
[ "$(wc -l < "$SB/err" | tr -d ' ')" = 1 ] && grep -q 'not used' "$SB/err" && ok "lock: with no lock file in a read-only index the note is said once, not on every search" || no "note not limited to once a day" "$(cat "$SB/err")"
chmod 755 "$LR/.index"
fi

# ====================================================================== scope and weight (B66 review)
E2="$SB/ent2"; mkagent "$E2"; entity_note "$E2"
note "$E2" wiki/concepts/meeting-budget.md '' "We met about the Orrery Atlas. The budget is approved: 4000 units for next year."
# linkers that also hold the query's words: on the code before the review fix they buried the answer (rank 17 of 17)
i=1; while [ "$i" -le 15 ]; do note "$E2" "wiki/concepts/pointer-$i.md" '' "Pointer $i: see [[orrery-atlas]] and [[orrery-atlas]]; the Orrery Atlas budget lives elsewhere."; i=$((i+1)); done
for n in 1 2 3; do note "$E2" "wiki/concepts/heavy-$n.md" '' "Orrery Atlas: [[orrery-atlas]] [[orrery-atlas]] [[orrery-atlas]] [[orrery-atlas]] [[orrery-atlas]] [[orrery-atlas]] Orrery Atlas Orrery Atlas."; done
note "$E2" wiki/_index.md '' "Index: [[orrery-atlas]] [[orrery-atlas]] [[orrery-atlas]] [[orrery-atlas]]"
note "$E2" wiki/README.md '' "Readme: [[orrery-atlas]] [[orrery-atlas]] [[orrery-atlas]] [[orrery-atlas]]"
note "$E2" wiki/concepts/index.md '' "Section index: [[orrery-atlas]] [[orrery-atlas]] [[orrery-atlas]]"
note "$E2" memory/2026-06-01.md '' "Daily log: worked on [[orrery-atlas]] [[orrery-atlas]] [[orrery-atlas]] [[orrery-atlas]] [[orrery-atlas]]."
gaz "$E2"; F="$E2"
o="$(RA "Orrery Atlas budget" --json -k 30)"
r="$(jget '[r["file"].split("/")[-1] for r in d["results"]].index("meeting-budget.md") + 1' <<<"$o")"
[ "$r" -le 3 ] 2>/dev/null && ok "weight: with 15 linkers present the note that answers 'Orrery Atlas budget' stays in the top 3 (rank $r)" || no "linkers buried the answer" "rank=$r $(via_of <<<"$o")"
[ "$(jget 'len([r for r in d["results"] if "entity" in r["via"]])' <<<"$o")" = 1 ] && ok "weight: a query with words beyond the name brings the entity note only, no linkers" || no "linkers joined a question about the entity" "$(via_of <<<"$o")"
o2="$(RA "zeph's" --json -k 40)"
[ "$(jget 'len([r for r in d["results"] if "entity" in r["via"] and "pointer-" in r["file"]])' <<<"$o2")" -ge 10 ] && ok "bare name: a possessive (zeph's) still brings the linkers" || no "possessive lost its linkers" "$(via_of <<<"$o2")"
o="$(RA "zeph" --json -k 40)"
[ "$(jget '[r["file"].split("/")[-1] for r in d["results"]][0]' <<<"$o")" = "orrery-atlas.md" ] && ok "bare name: the entity note is first" || no "bare name: entity note not first" "$(via_of <<<"$o")"
[ "$(jget 'len([r for r in d["results"] if "entity" in r["via"] and "pointer-" in r["file"]])' <<<"$o")" -ge 10 ] && ok "bare name: real wiki linkers still appear" || no "bare name lost its linkers" "$(via_of <<<"$o")"
ent_only() { jget '[r["file"] for r in d["results"] if "entity" in r["via"]]' ; }
o="$(RA "zeph" --json -k 40)"
<<<"$(ent_only <<<"$o")" grep -q '_index.md' && no "a wiki/_index.md became an entity hit" || ok "scope: wiki/_index.md that lists the entity is not an entity hit"
<<<"$(ent_only <<<"$o")" grep -q 'concepts/index.md' && no "an index.md became an entity hit" || ok "scope: an index.md is not an entity hit"
<<<"$(ent_only <<<"$o")" grep -q '2026-06-01' && no "a daily log became an entity hit" || ok "scope: a memory/ daily log that links the entity is not an entity hit"
<<<"$(ent_only <<<"$o")" grep -q 'README.md' && no "a README became an entity hit" || ok "scope: a README.md is not an entity hit"
F="$SB/ent"

# the reflex is checked against where this branch left main, so the check can go red (a diff against HEAD is always empty after a commit)
reflex_diff() {   # $1 = git dir, $2 = file. Prints the diff against the merge base with origin/main; returns 2 when there is no base to compare with
  local base; base="$(git -C "$1" merge-base HEAD origin/main 2>/dev/null)" || return 2
  [ -n "$base" ] || return 2
  git -C "$1" diff "$base" -- "$2"
}
G="$SB/gitcheck"; mkdir -p "$G"; ( cd "$G" && git init -q . && git config user.email scratch && git config user.name t \
  && echo one > r.py && git add r.py && git commit -q -m a && git update-ref refs/remotes/origin/main HEAD && echo two > r.py && git commit -q -am b ) >/dev/null 2>&1
[ -n "$(reflex_diff "$G" r.py)" ] && ok "reflex check: goes red when the file differs from the merge base with origin/main (scratch repo)" || no "reflex check cannot see a committed edit"
( cd "$G" && git checkout -q -- . && echo one > r.py && git commit -q -am c ) >/dev/null 2>&1
[ -z "$(reflex_diff "$G" r.py)" ] && ok "reflex check: stays quiet when the file equals the base" || no "reflex check false alarm"

# ====================================================================== sizes and the reflex
n="$(wc -l < "$KIT/scripts/recall.py" | tr -d ' ')"; [ "$n" -lt 1000 ] && ok "recall.py stays under 1000 lines ($n)" || no "recall.py has $n lines"
if git -C "$KIT" rev-parse --is-inside-work-tree >/dev/null 2>&1 && git -C "$KIT" rev-parse --verify -q origin/main >/dev/null 2>&1; then
  reflex_diff "$KIT" hooks/memory-reflex.py >"$SB/rd" 2>/dev/null; rc=$?
  [ "$rc" = 0 ] && [ ! -s "$SB/rd" ] && ok "reflex: hooks/memory-reflex.py is the same as at the merge base with origin/main" || { [ "$rc" = 2 ] && echo "  skip the reflex check (no merge base with origin/main)" || no "memory-reflex.py differs from the merge base"; }
else echo "  skip the reflex check (no git checkout or no origin/main)"; fi

echo
echo "recall-entity: PASS $PASS FAIL $FAIL"
[ "$FAIL" = 0 ]
