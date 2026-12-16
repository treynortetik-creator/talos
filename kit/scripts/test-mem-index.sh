#!/usr/bin/env bash
# test-mem-index.sh -- the memory indexer (scripts/memory/mem_index.py): re-embed only what changed, drop link-only
# sections, split on the timeline separator. No venv, no model, no network, no sqlite-vec: the harness below replaces the
# database connection with python's own sqlite3 (a savepoint per `with`, as apsw does; vec_chunks as a plain table) and the
# embedder with a counter, then runs the REAL mem_index.py code (chunker, setup, sync, run). The real stack is checked by
# test-recall.sh with TALOS_TEST_SEMANTIC=1.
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

H="$SB/harness.py"
cat > "$H" <<'PY'
import json, os, sqlite3, sys
F, mode = sys.argv[1], sys.argv[2]
sys.path.insert(0, os.path.join(F, "scripts", "memory"))
DB = os.path.join(F, ".index", "memory.db")


class Conn:
    """The slice of apsw that mem_index uses, on sqlite3. `with db:` is a savepoint, as in apsw."""
    def __init__(self, path):
        self.c = sqlite3.connect(path, isolation_level=None)
        self.depth = 0
        self.altered = False
    def execute(self, sql, params=()):
        if sql.lstrip().upper().startswith("CREATE VIRTUAL TABLE"):
            sql = "CREATE TABLE IF NOT EXISTS vec_chunks(rowid INTEGER PRIMARY KEY, embedding BLOB)"
        if self.altered:      # HARNESS_FAIL_ALTER: the statement AFTER the column add fails, so the add must be rolled back
            raise sqlite3.OperationalError("attempt to write a readonly database")
        r = self.c.execute(sql, params)
        if os.environ.get("HARNESS_FAIL_ALTER") and sql.lstrip().upper().startswith("ALTER TABLE"):
            self.altered = True
        return r
    def last_insert_rowid(self):
        return self.c.execute("SELECT last_insert_rowid()").fetchone()[0]
    def __enter__(self):
        self.depth += 1
        self.c.execute("SAVEPOINT s%d" % self.depth)
        return self
    def __exit__(self, et, ev, tb):
        n = self.depth
        self.depth -= 1
        if et:
            self.c.execute("ROLLBACK TO s%d" % n)
        self.c.execute("RELEASE s%d" % n)
        return False
    def close(self):
        self.c.close()


if mode == "dump":
    c = sqlite3.connect(DB)
    cols = [r[1] for r in c.execute("PRAGMA table_info(chunks)")]
    print("HASHCOL=%d" % ("chunk_hash" in cols))
    sel = "chunk_hash IS NOT NULL" if "chunk_hash" in cols else "0"
    for rid, p, h, t, hs in c.execute("SELECT id, path, heading, text, %s FROM chunks ORDER BY id" % sel):
        print("C|%d|%s|%s|%d|%s" % (rid, p, h, hs, t.split("\n")[0]))
    m = c.execute("SELECT value FROM meta WHERE key='chunker'").fetchone()
    print("CHUNKER=%s" % (m[0] if m else ""))
    print("VEC=%d" % c.execute("SELECT COUNT(*) FROM vec_chunks").fetchone()[0])
    print("ORPHANS=%d" % c.execute("SELECT COUNT(*) FROM vec_chunks WHERE rowid NOT IN (SELECT id FROM chunks)").fetchone()[0])
    sys.exit(0)

if mode == "downgrade":      # an index as the previous release wrote it: no chunk_hash column
    c = sqlite3.connect(DB, isolation_level=None)
    c.execute("CREATE TABLE chunks_old(id INTEGER PRIMARY KEY, path TEXT, heading TEXT, text TEXT)")
    c.execute("INSERT INTO chunks_old SELECT id, path, heading, text FROM chunks")
    c.execute("DROP TABLE chunks")
    c.execute("ALTER TABLE chunks_old RENAME TO chunks")
    c.execute("CREATE INDEX IF NOT EXISTS idx_chunks_path ON chunks(path)")
    sys.exit(0)

if mode == "setver":         # set (or with no value, remove) the stored chunker version
    c = sqlite3.connect(DB, isolation_level=None)
    c.execute("DELETE FROM meta WHERE key='chunker'")
    if len(sys.argv) > 3:
        c.execute("INSERT INTO meta(key,value) VALUES('chunker',?)", (sys.argv[3],))
    sys.exit(0)

sys.argv = ["mem_index.py", "--quiet"] + sys.argv[3:]
import mem_common as M
import mem_index as I

if mode == "chunk":
    print(json.dumps(I.chunk_markdown(sys.stdin.read())))
    sys.exit(0)

if os.environ.get("HARNESS_OLD_CHUNKER"):      # the previous release's rules: link-only chunks kept, no timeline split
    import re
    I._has_words = lambda t: True
    I._TIMELINE_SEP_RE = re.compile(r"^\a$")
if os.environ.get("HARNESS_STOP_AFTER"):       # the memory stop fires after N files
    calls = [0]
    def _rss():
        calls[0] += 1
        return 10 ** 15 if calls[0] >= int(os.environ["HARNESS_STOP_AFTER"]) else 0
    I.rss_bytes = _rss
embedded = []
M.connect = lambda *a, **k: Conn(DB)
M.embed_passages = lambda model, texts: (embedded.extend(texts), [[0.5, 0.5] for _ in texts])[1]
M.serialize = lambda v: repr(list(v)).encode()
rc = I.main()
print("EMBEDDED=%d" % len(embedded))
print("RC=%d" % rc)
print("CHUNKER_VERSION=%s" % I.CHUNKER_VERSION)
PY

mkfixture() {   # $1 = dir: a tiny agent folder with the memory scripts and two notes of three sections each
  local F="$1"; rm -rf "$F"; mkdir -p "$F/scripts/memory" "$F/wiki" "$F/memory"
  cp "$KIT"/scripts/memory/*.py "$F/scripts/memory/"
  printf -- '# Harbor\n## Tides\nThe harbor tide table is checked every morning by the crew.\n## Moorings\nEach mooring line is inspected and replaced when frayed.\n## Fuel\nThe fuel dock opens at dawn and closes at dusk.\n' > "$F/wiki/harbor.md"
  printf -- '# Orchard\n## Pruning\nPrune the apple trees in late winter before the buds swell.\n## Picking\nPick the fruit when it comes off with a gentle twist.\n## Storage\nStore the crates in the cool cellar away from the onions.\n' > "$F/wiki/orchard.md"
  touch -t 202601010000 "$F/wiki/harbor.md" "$F/wiki/orchard.md"
}
IDX() { ( cd "$F" && python3 "$H" "$F" run "$@" 2>&1 ); }        # run the indexer; prints EMBEDDED= and RC=
DUMP() { python3 "$H" "$F" dump 2>&1; }
val() { sed -n "s/^$1=//p" <<<"$2" | tail -1; }                   # val NAME OUTPUT

F="$SB/agent"; mkfixture "$F"

# ---- incremental indexing (S17)
out="$(IDX)"
{ [ "$(val RC "$out")" = 0 ] && [ "$(val EMBEDDED "$out")" = 6 ]; } && ok "first index embeds every chunk (6)" || no "first index" "$out"
IDS1="$(DUMP | grep '^C|' | cut -d'|' -f2,3,4 | sort)"
touch -t 202601020000 "$F/wiki/harbor.md" "$F/wiki/orchard.md"        # mtimes moved, content identical
out="$(IDX)"
{ [ "$(val RC "$out")" = 0 ] && [ "$(val EMBEDDED "$out")" = 0 ]; } && ok "unchanged files with a new mtime re-embed nothing" || no "unchanged file re-embedded" "$out"
[ "$(DUMP | grep '^C|' | cut -d'|' -f2,3,4 | sort)" = "$IDS1" ] && ok "the unchanged chunks keep their row ids" || no "row ids moved" "$(DUMP)"

perl -pi -e 's/closes at dusk/closes at noon/' "$F/wiki/harbor.md"; touch -t 202601030000 "$F/wiki/harbor.md"
out="$(IDX)"
{ [ "$(val EMBEDDED "$out")" = 1 ] && <<<"$out" grep -q 'RC=0'; } && ok "one edited chunk re-embeds exactly one" || no "edited chunk" "$out"
d="$(DUMP)"
{ [ "$(val VEC "$d")" = 6 ] && [ "$(val ORPHANS "$d")" = 0 ] && <<<"$d" grep -q 'C|.*|wiki/harbor.md|Fuel|1|'; } && ok "after the edit: 6 chunks, 6 vectors, no orphan vector, hashes stored" || no "state after edit" "$d"
{ [ "$(grep -c "^C|" <<<"$d")" = 6 ] && [ "$(grep -c "^C|[0-9]*|wiki/orchard.md" <<<"$d")" = 3 ]; } && ok "the other note's chunks are untouched" || no "other note touched" "$d"

printf -- '# Harbor\n## Tides\nThe harbor tide table is checked every morning by the crew.\n## Fuel\nThe fuel dock opens at dawn and closes at noon.\n' > "$F/wiki/harbor.md"; touch -t 202601040000 "$F/wiki/harbor.md"
out="$(IDX)"; d="$(DUMP)"
{ [ "$(val EMBEDDED "$out")" = 0 ] && [ "$(val VEC "$d")" = 5 ] && [ "$(val ORPHANS "$d")" = 0 ] && ! <<<"$d" grep -q 'Moorings'; } && ok "a deleted section's chunk and vector are removed, nothing re-embedded" || no "deleted section" "$out $d"

rm -f "$F/wiki/orchard.md"
out="$(IDX)"; d="$(DUMP)"
{ [ "$(val VEC "$d")" = 2 ] && [ "$(val ORPHANS "$d")" = 0 ] && ! <<<"$d" grep -q 'orchard'; } && ok "a deleted file's chunks and vectors go" || no "deleted file" "$d"

printf -- '# Orchard\n## Pruning\nPrune the apple trees in late winter before the buds swell.\n## Picking\nPick the fruit when it comes off with a gentle twist.\n## Storage\nStore the crates in the cool cellar away from the onions.\n' > "$F/wiki/orchard.md"; touch -t 202601050000 "$F/wiki/orchard.md"
IDX >/dev/null
IDS5="$(DUMP | grep '^C|' | cut -d'|' -f2,3,4 | sort)"
out="$(IDX --rescan)"; d="$(DUMP)"
{ [ "$(val EMBEDDED "$out")" = 0 ] && [ "$(val RC "$out")" = 0 ] && [ "$(val VEC "$d")" = 5 ] && [ "$(val ORPHANS "$d")" = 0 ] && [ "$(grep '^C|' <<<"$d" | cut -d'|' -f2,3,4 | sort)" = "$IDS5" ]; } \
  && ok "--rescan on an unchanged corpus embeds 0 and keeps every row" || no "--rescan" "$out $d"
out="$(IDX)"
[ "$(val EMBEDDED "$out")" = 0 ] && ok "a plain run after --rescan has nothing to embed" || no "run after rescan" "$out"
[ -s "$F/.index/.last-index-ok" ] && ok "a clean run still writes the index ok stamp" || no "no index ok stamp"

# ---- an old index (no chunk_hash column) upgrades in place
BEFORE="$(DUMP | grep '^C|' | cut -d'|' -f2,3,4,6)"
python3 "$H" "$F" downgrade
rm -f "$F/.index/.last-index-ok"
d="$(DUMP)"; [ "$(val HASHCOL "$d")" = 0 ] && ok "(setup) the downgrade left an old-shaped index" || no "downgrade did not remove the column" "$d"
touch -t 202601060000 "$F/wiki/harbor.md" "$F/wiki/orchard.md"
out="$(IDX)"; d="$(DUMP)"
{ [ "$(val RC "$out")" = 0 ] && [ "$(val HASHCOL "$d")" = 1 ] && [ "$(val EMBEDDED "$out")" = 0 ]; } && ok "an old index upgrades in place: column added, nothing re-embedded" || no "old index upgrade" "$out $d"
[ "$(grep -c '^C|[0-9]*|[^|]*|[^|]*|1|' <<<"$d")" = 5 ] && ok "the old rows' hashes are filled in" || no "hashes not backfilled" "$d"
[ "$(grep '^C|' <<<"$d" | cut -d'|' -f2,3,4,6)" = "$BEFORE" ] && [ "$(val ORPHANS "$d")" = 0 ] && ok "the upgraded index holds the same chunks as before" || no "chunks changed in the upgrade" "$d"
[ -s "$F/.index/.last-index-ok" ] && ok "the upgrade run is a clean run (stamp written)" || no "no stamp after upgrade"

python3 "$H" "$F" downgrade; rm -f "$F/.index/.last-index-ok"
out="$(HARNESS_FAIL_ALTER=1 IDX)"; d="$(DUMP)"
{ [ "$(val RC "$out")" = 2 ] && [ "$(val HASHCOL "$d")" = 0 ] && [ "$(val VEC "$d")" = 5 ] && [ ! -e "$F/.index/.last-index-ok" ] && ! <<<"$out" grep -q Traceback; } \
  && ok "a failed upgrade is refused (rc 2, no traceback); the column add is rolled back with the rest, no ok stamp" || no "failed upgrade" "$out $d"
{ { <<<"$out" grep -qF "$F/.index/memory.db" || <<<"$out" grep -qF "$(cd "$F" && pwd -P)/.index/memory.db"; } && <<<"$out" grep -qi 'delete' && ! <<<"$out" grep -q -- '--full'; } \
  && ok "the failure names the index file, says to delete it and run again, and does not suggest --full" || no "failure remedy" "$out"
[ ! -e "$F/.index/.mem_index.lock.d" ] && ok "a failed upgrade still releases the lock" || no "lock left behind"

# ---- a chunker change: the next plain run fixes an index built with the old rules (R1-1), and converges when cut short (R1-3)
mknote() {   # $1 = file, $2 = word: a note whose old-rules chunks are Plan+timeline joined, a link-only Related, and Tools
  printf -- '# Dock %s\n## Plan\nThe dock boards are replaced each spring by the crew.\n<!-- TIMELINE:APPEND-ONLY -->\n- 2026-01-02 | note | the dock was repainted\n## Related\n- [[alpha-note]]\n## Tools\nThe paint brushes are stored in the shed beside the boat %s.\n' "$2" "$2" > "$1"
  touch -t 202601010000 "$1"
}
mkfixture "$F"; rm -f "$F/wiki/harbor.md" "$F/wiki/orchard.md"; mknote "$F/wiki/dock.md" one
out="$(HARNESS_OLD_CHUNKER=1 IDX)"; python3 "$H" "$F" setver
d="$(DUMP)"
{ [ "$(val EMBEDDED "$out")" = 3 ] && [ -z "$(val CHUNKER "$d")" ] && <<<"$d" grep -q 'alpha-note'; } && ok "(setup) an index built with the old rules: link-only chunk present, no chunker version" || no "old-rules index" "$out $d"
out="$(IDX)"; d="$(DUMP)"
{ [ "$(val RC "$out")" = 0 ] && [ "$(val EMBEDDED "$out")" = 2 ] && [ "$(val VEC "$d")" = 3 ] && [ "$(val ORPHANS "$d")" = 0 ] && ! <<<"$d" grep -q 'alpha-note' && <<<"$d" grep -q '|Timeline|'; } \
  && ok "the next plain run drops the link-only chunk and splits the timeline, embedding only the 2 changed chunks" || no "plain run after a chunker change" "$out $d"
{ [ -n "$(val CHUNKER "$d")" ] && [ "$(val CHUNKER "$d")" = "$(val CHUNKER_VERSION "$out")" ]; } && ok "the chunker version is stored" || no "version not stored" "$out $d"
out="$(IDX)"
[ "$(val EMBEDDED "$out")" = 0 ] && ! <<<"$out" grep -qi 'chunking rules' && ok "a second plain run embeds 0 and does not rescan" || no "second run" "$out"
python3 "$H" "$F" setver 0
out="$(IDX)"
{ [ "$(val EMBEDDED "$out")" = 0 ] && <<<"$out" grep -qi 'chunking rules'; } && ok "an older stored version triggers the rescan too (nothing changed, so 0 embedded)" || no "older version" "$out"

mkfixture "$F"; rm -f "$F/wiki/harbor.md" "$F/wiki/orchard.md"
for w in one two three; do mknote "$F/wiki/dock-$w.md" "$w"; done
HARNESS_OLD_CHUNKER=1 IDX >/dev/null; python3 "$H" "$F" setver; rm -f "$F/.index/.last-index-ok"
out="$(HARNESS_STOP_AFTER=1 IDX)"; d="$(DUMP)"
{ [ "$(val RC "$out")" = 3 ] && [ "$(val EMBEDDED "$out")" = 2 ] && [ -z "$(val CHUNKER "$d")" ] && [ ! -e "$F/.index/.last-index-ok" ]; } \
  && ok "a rescan cut short by the memory stop embeds its file, stores no version and writes no ok stamp" || no "cut-short rescan" "$out $d"
out="$(IDX)"; d="$(DUMP)"
{ [ "$(val RC "$out")" = 0 ] && [ "$(val EMBEDDED "$out")" = 4 ] && [ -n "$(val CHUNKER "$d")" ] && [ "$(val VEC "$d")" = 9 ] && ! <<<"$d" grep -q 'alpha-note'; } \
  && ok "the re-run finishes the rest only (4 embedded, the done file's chunks match) and stores the version" || no "re-run after a cut-short rescan" "$out $d"
out="$(IDX)"
[ "$(val EMBEDDED "$out")" = 0 ] && ok "and then nothing is left to embed" || no "after convergence" "$out"

# a file that cannot be read during the rescan keeps the version unstored, so it is chunked once it can be read (fix check R2-1)
if [ "$(id -u)" = 0 ]; then echo "  skip (running as root): an unreadable file during the rescan"; else
  mkfixture "$F"; rm -f "$F/wiki/harbor.md" "$F/wiki/orchard.md"
  for w in one two; do mknote "$F/wiki/dock-$w.md" "$w"; done
  HARNESS_OLD_CHUNKER=1 IDX >/dev/null; python3 "$H" "$F" setver
  chmod 000 "$F/wiki/dock-two.md"; out="$(IDX)"; chmod 644 "$F/wiki/dock-two.md"; d="$(DUMP)"
  [ -z "$(val CHUNKER "$d")" ] && ok "a file skipped as unreadable leaves the chunker version unstored" || no "version stored despite a skipped file" "$out $d"
  out="$(IDX)"; d="$(DUMP)"
  { [ -n "$(val CHUNKER "$d")" ] && ! <<<"$d" grep -q 'alpha-note'; } && ok "the next run, with the file readable again (same mtime), chunks it under the new rules" || no "skipped file not re-chunked" "$out $d"
fi

# ---- the chunker (S18, S19)
CH() { python3 "$H" "$F" chunk <<<"$1" 2>&1; }
n() { python3 -c 'import json,sys; print(len(json.loads(sys.argv[1])))' "$1"; }
out="$(CH "$(printf '# Note\n## Body\nA real sentence about the harbor.\n## Related\n- [[alpha-note]]\n- [[beta-note]]\n')")"
{ [ "$(n "$out")" = 1 ] && ! <<<"$out" grep -q 'alpha-note'; } && ok "a section holding only wiki links is dropped" || no "link-only section kept" "$out"
out="$(CH "$(printf '## Related\n- [[alpha-note]] <!-- auto -->\n\n* [[beta-note]]\n---\n')")"
[ "$(n "$out")" = 0 ] && ok "bullets of links, comments and rules with no words are dropped" || no "link bullets kept" "$out"
out="$(CH "$(printf '## Related\n- [[alpha-note]] explains how the dock was rebuilt\n- [[beta-note]]\n')")"
{ [ "$(n "$out")" = 1 ] && <<<"$out" grep -q 'explains how'; } && ok "a section with real words plus links is kept whole" || no "words-plus-links section lost" "$out"
out="$(CH "$(printf 'Intro words about the dock.\n<!-- TIMELINE:APPEND-ONLY -->\n- 2026-01-02 | note | the dock was repainted\n')")"
{ [ "$(n "$out")" = 2 ] && ! <<<"$out" grep -q 'TIMELINE:APPEND-ONLY'; } && ok "the timeline separator starts a new chunk (and is not itself indexed)" || no "timeline not split" "$out"
out="$(CH "$(printf 'Intro words about the dock.\n<!--  TIMELINE:APPEND-ONLY  -->\n<!-- TIMELINE:APPEND-ONLY -->\n')")"
[ "$(n "$out")" = 1 ] && ok "a separator with nothing after it adds no empty chunk" || no "empty timeline chunk" "$out"

printf '\n%s passed, %s failed\n' "$PASS" "$FAIL"
[ "$FAIL" = 0 ]
