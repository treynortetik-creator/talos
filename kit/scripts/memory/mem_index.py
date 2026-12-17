#!/usr/bin/env python3
"""mem_index.py: index the agent's markdown memory into sqlite-vec. READ-ONLY on the source files.

Run it with the memory venv's python (scripts/memory/setup.sh builds the venv):

    ~/.local/share/talos/venv/bin/python scripts/memory/mem_index.py [--full] [--rescan] [--quiet] [--embed-model base|small]

Incremental by default, at two levels. A file whose modification time did not change is skipped, so a run with nothing
to do finishes in about a second and never even loads the model. A file that did change is split into chunks again,
but only chunks whose embedded text (heading plus body) is new or edited are embedded: each stored chunk carries a
chunk_hash of that text, a chunk that still matches keeps its row and its vector, and a chunk that is gone is deleted.
--rescan looks at every file whatever its modification time and splits it again, but it is just as cheap: a chunk
whose hash is already stored keeps its row and vector, so it embeds only what the current chunking rules produce
that the index does not hold, and deletes what they no longer produce. The index remembers which version of the
chunking rules built it (CHUNKER_VERSION, bumped whenever those rules change); when that is missing or older, the
next normal run does this rescan by itself, once, and stores the version only after the whole pass finished, so a run
cut short simply does it again and the files already done cost nothing. --full wipes the index and rebuilds it
(also the only way to switch --embed-model on an existing index: two models' vectors cannot be mixed).
An index written before chunk_hash existed gets the column added on its first run; the column, the path index and
the vector table are created in one transaction, so a failure leaves the index file as it was.

Safety, because this is the one thing in the kit that can run unattended for minutes:
  - single-flight: a lock folder holding the pid; a second run says "already running" and exits 0; a lock whose
    pid is dead, or is no longer a mem_index process (a reused pid), is stolen
  - SIGTERM / SIGINT / SIGHUP unwind through `finally`, so a killed run releases the lock
  - it stops cleanly (partial work stays committed) if its memory use passes 4 GB
  - one transaction per file, so a crash never leaves half a file in the index
Writes only <agent>/.index/ (memory.db, a lock folder, index.log trimmed to 400 lines).
"""
import argparse
import hashlib
import os
import re
import resource
import shutil
import subprocess
import signal
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import mem_common as M  # noqa: E402
import corpus  # noqa: E402

ap = argparse.ArgumentParser(description="Index the agent's markdown memory.")
ap.add_argument("--full", action="store_true", help="wipe and rebuild")
ap.add_argument("--rescan", action="store_true", help="re-chunk every file, ignoring modification times; embeds only chunks the index lacks")
ap.add_argument("--quiet", action="store_true", help="no per-file progress (the summary line still prints)")
ap.add_argument("--embed-model", choices=sorted(M.MODELS), default=None)
ARGS = ap.parse_args()

CHUNKER_VERSION = 2     # bump when chunk_markdown changes what it produces (2: link-only sections dropped, timeline split)


def _bail(sig, _frm):
    raise SystemExit(128 + sig)


for _s in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
    try:
        signal.signal(_s, _bail)
    except (ValueError, OSError):
        pass


def log(msg, always=False):
    line = "%s %s" % (time.strftime("%Y-%m-%d %H:%M:%S"), msg)
    try:
        os.makedirs(M.INDEX_DIR, exist_ok=True)
        with open(M.LOG_PATH, "a", encoding="utf-8") as fh:
            fh.write(line + "\n")
    except OSError:
        pass
    if always or not ARGS.quiet:
        print(msg, flush=True)


def trim_log(keep=400):
    try:
        with open(M.LOG_PATH, encoding="utf-8", errors="replace") as fh:
            lines = fh.readlines()
        if len(lines) > keep:
            with open(M.LOG_PATH, "w", encoding="utf-8") as fh:
                fh.writelines(lines[-keep:])
    except OSError:
        pass


_HTML_COMMENT_RE = re.compile(r"<!--.*?-->", re.S)
_WIKILINK_RE = re.compile(r"\[\[[^\]]*\]\]")
_WORD_RE = re.compile(r"[^\W_]{2,}")
_TIMELINE_SEP_RE = re.compile(r"^\s*<!--\s*TIMELINE:APPEND-ONLY\s*-->\s*$")   # the wiki's evidence-log separator


def _has_words(t):
    """False for text that is only [[links]], comments, bullets and punctuation (a "related notes" list)."""
    return _WORD_RE.search(_WIKILINK_RE.sub(" ", _HTML_COMMENT_RE.sub(" ", t))) is not None


def chunk_markdown(text, max_chars=M.MAX_CHARS):
    """Split into chunks of at most max_chars on paragraph and heading boundaries; remember the nearest heading.
    A timeline separator line starts a new chunk (the separator itself is not indexed), and a chunk with no words
    of its own (only links, comments and punctuation) is dropped: it would rank for nothing but its link names."""
    chunks, cur, buf, blen = [], "", [], 0

    def flush():
        nonlocal buf, blen
        if buf:
            t = "\n".join(buf).strip()
            if t and _has_words(t):
                chunks.append((cur, t))
        buf, blen = [], 0

    for ln in text.split("\n"):
        if re.match(r"^#{1,6}\s", ln):
            flush()
            cur = ln.lstrip("#").strip()
            continue
        if _TIMELINE_SEP_RE.match(ln):
            flush()
            cur = "Timeline"
            continue
        if blen + len(ln) + 1 > max_chars and buf:
            flush()
        buf.append(ln)
        blen += len(ln) + 1
    flush()
    out = []
    for h, t in chunks:          # hard-split any pathological oversize chunk
        if len(t) <= max_chars * 2:
            out.append((h, t))
        else:
            for i in range(0, len(t), max_chars):
                out.append((h, t[i:i + max_chars]))
    return out


def embed_text(h, t):
    """Exactly what gets embedded for a chunk."""
    return ("%s\n%s" % (h, t)) if h else t


def chunk_hash(h, t):
    return hashlib.sha256(embed_text(h, t).encode("utf-8")).hexdigest()


def setup(db, dim):
    with db:     # all or nothing: a failure part-way (say, the column add done, the vector table not) leaves nothing behind
        db.execute("CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT)")
        db.execute("CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY, mtime REAL)")
        db.execute("CREATE TABLE IF NOT EXISTS chunks(id INTEGER PRIMARY KEY, path TEXT, heading TEXT, text TEXT, chunk_hash TEXT)")
        if "chunk_hash" not in {r[1] for r in db.execute("PRAGMA table_info(chunks)")}:
            db.execute("ALTER TABLE chunks ADD COLUMN chunk_hash TEXT")    # NULL on old rows; sync_file fills it
        db.execute("CREATE INDEX IF NOT EXISTS idx_chunks_path ON chunks(path)")
        db.execute("CREATE VIRTUAL TABLE IF NOT EXISTS vec_chunks USING vec0(embedding float[%d])" % dim)


def del_file(db, path):
    for (rid,) in list(db.execute("SELECT id FROM chunks WHERE path=?", (path,))):
        db.execute("DELETE FROM vec_chunks WHERE rowid=?", (rid,))
    db.execute("DELETE FROM chunks WHERE path=?", (path,))
    db.execute("DELETE FROM files WHERE path=?", (path,))


def sync_file(db, path, mt, text, embed):
    """Bring one file's rows up to date, embedding only chunks whose embedded text is new.
    Old rows are matched to the new chunks by chunk_hash (a multiset, so repeated text is counted): a match keeps its
    row and vector, an unmatched old row is deleted, a new chunk is embedded and inserted. A row with no stored hash
    (written before the column existed) is hashed from its stored heading and text, which is what was embedded.
    The match is by hash whatever the file's modification time; the caller decides which files to pass.
    Returns (chunks now, chunks embedded)."""
    want = [(h, t, chunk_hash(h, t)) for h, t in chunk_markdown(text)]
    old = {}                                  # hash -> [(row id, stored hash)], in id order
    for rid, oh, ot, ohash in list(db.execute("SELECT id, heading, text, chunk_hash FROM chunks WHERE path=? ORDER BY id", (path,))):
        old.setdefault(ohash or chunk_hash(oh or "", ot or ""), []).append((rid, ohash))
    fresh, backfill = [], []
    for i, (_h, _t, hh) in enumerate(want):
        slot = old.get(hh)
        if slot:
            rid, stored = slot.pop(0)
            if not stored:
                backfill.append((hh, rid))
        else:
            fresh.append(i)
    stale = [rid for slot in old.values() for rid, _ in slot]
    embs = embed([embed_text(want[i][0], want[i][1]) for i in fresh]) if fresh else []   # the model runs BEFORE the transaction
    with db:                                  # one transaction per file: a crash never leaves half a file
        for rid in stale:
            db.execute("DELETE FROM vec_chunks WHERE rowid=?", (rid,))
            db.execute("DELETE FROM chunks WHERE id=?", (rid,))
        for hh, rid in backfill:
            db.execute("UPDATE chunks SET chunk_hash=? WHERE id=?", (hh, rid))
        for i, e in zip(fresh, embs):
            h, t, hh = want[i]
            db.execute("INSERT INTO chunks(path,heading,text,chunk_hash) VALUES(?,?,?,?)", (path, h, t, hh))
            db.execute("INSERT INTO vec_chunks(rowid,embedding) VALUES(?,?)", (db.last_insert_rowid(), M.serialize(e)))
        db.execute("INSERT OR REPLACE INTO files(path,mtime) VALUES(?,?)", (path, mt))
    return len(want), len(fresh)


def _alive(pid):
    try:
        os.kill(pid, 0)
    except PermissionError:
        pass                                    # exists, owned by someone else: still check what it is
    except OSError:
        return False
    # A pid in a leftover lock can be reused by an unrelated process after a crash or reboot: only a mem_index process holds the
    # lock. When the command line cannot be read, trust the pid (never steal from a run that may be live).
    try:
        out = subprocess.run(["ps", "-ww", "-p", str(pid), "-o", "command="], capture_output=True, text=True, timeout=5)
        cmd = out.stdout.strip()
    except Exception:  # noqa: BLE001
        return True
    return "mem_index" in cmd if cmd else True


def rss_bytes():
    r = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return r if sys.platform == "darwin" else r * 1024


def resolve_model(db_exists):
    """-> (short_name, hf_name, dim). An existing index decides, unless --full is rebuilding it."""
    want = ARGS.embed_model or os.environ.get("TALOS_EMBED_MODEL") or None
    if db_exists and not ARGS.full:
        db = M.connect()
        try:
            stored = M.get_meta(db, "model")
        finally:
            db.close()
        if stored:
            short = next((k for k, v in M.MODELS.items() if v[0] == stored), None)
            if short is None:
                return None, stored, None
            if want and want != short:
                print("mem_index: this index was built with the '%s' model; you asked for '%s'. Vectors from two models "
                      "cannot be mixed. Re-run with --full to rebuild with '%s', or drop --embed-model." % (short, want, want),
                      file=sys.stderr)
                sys.exit(2)
            return short, M.MODELS[short][0], M.MODELS[short][1]
    short = want or M.DEFAULT_MODEL
    return short, M.MODELS[short][0], M.MODELS[short][1]


def main():
    t0 = time.time()
    os.makedirs(M.INDEX_DIR, exist_ok=True)
    try:
        os.mkdir(M.LOCK_DIR)
    except FileExistsError:
        holder = None
        try:
            holder = int(open(os.path.join(M.LOCK_DIR, "pid")).read().strip())
        except Exception:
            pass
        if holder and _alive(holder):
            log("mem_index: another index is already running (pid %d); skipping." % holder, always=True)
            return 0
        if not holder:
            # a lock folder with no pid yet is a run that is STARTING (mkdir happens a moment before the pid is
            # written): only call it abandoned if the folder is old
            try:
                young = (time.time() - os.path.getmtime(M.LOCK_DIR)) < 60
            except OSError:
                young = False
            if young:
                log("mem_index: another index is starting; skipping.", always=True)
                return 0
        shutil.rmtree(M.LOCK_DIR, ignore_errors=True)       # the holder died: steal the lock
        try:
            os.mkdir(M.LOCK_DIR)
        except FileExistsError:                              # lost the race to another run that stole it first
            log("mem_index: another index is already running; skipping.", always=True)
            return 0
    with open(os.path.join(M.LOCK_DIR, "pid"), "w") as fh:
        fh.write(str(os.getpid()))
    try:
        return run(t0)
    finally:
        shutil.rmtree(M.LOCK_DIR, ignore_errors=True)
        trim_log()


def run(t0):
    short, hf_name, dim = resolve_model(os.path.exists(M.DB_PATH))
    if dim is None:
        print("mem_index: the index records an unknown model (%s). Re-run with --full." % hf_name, file=sys.stderr)
        return 2
    db = M.connect()
    try:
        setup(db, dim)
    except Exception as e:     # setup is one transaction, so nothing was changed. Say so and name the real remedy.
        db.close()
        print("mem_index: could not prepare the index (%s: %s). Nothing was changed. The index file is %s: delete it and run "
              "again to rebuild it." % (type(e).__name__, e, M.DB_PATH), file=sys.stderr)
        return 2
    if ARGS.full:
        with db:
            db.execute("DROP TABLE IF EXISTS vec_chunks")
            db.execute("DELETE FROM chunks")
            db.execute("DELETE FROM files")
            db.execute("DELETE FROM meta")
        setup(db, dim)
        log("mem_index: FULL rebuild (model %s)" % short)
    with db:
        db.execute("INSERT OR REPLACE INTO meta(key,value) VALUES('model',?)", (hf_name,))
        db.execute("INSERT OR REPLACE INTO meta(key,value) VALUES('dim',?)", (str(dim),))
    stored_ver = M.get_meta(db, "chunker")
    try:
        old_rules = int(stored_ver) < CHUNKER_VERSION if stored_ver is not None else True
    except ValueError:
        old_rules = True
    rescan = ARGS.rescan or (old_rules and not ARGS.full)
    if old_rules and not ARGS.full and list(db.execute("SELECT 1 FROM chunks LIMIT 1")):
        log("mem_index: the chunking rules changed since this index was built; checking every note once "
            "(only chunks that differ are embedded).", always=True)
    files = corpus.source_files(M.ROOT)
    rel = {f: os.path.relpath(f, M.ROOT).replace(os.sep, "/") for f in files}
    stored = {r[0]: r[1] for r in db.execute("SELECT path, mtime FROM files")}
    changed = []
    for f in files:
        mt = os.path.getmtime(f)
        if rescan or stored.get(rel[f]) != mt:
            changed.append((f, mt))
    removed = set(stored) - set(rel.values())
    if removed:
        with db:
            for gone in removed:
                del_file(db, gone)
    log("mem_index: %d md files | %d new/changed | %d removed" % (len(files), len(changed), len(removed)), always=True)
    done = added = 0
    partial = skipped = False
    for f, mt in changed:
        try:
            text = open(f, encoding="utf-8", errors="replace").read()
        except OSError as e:
            log("  skip %s: %s" % (rel[f], e))
            skipped = True        # not chunked under the current rules: the version is not stored, so the next run tries it again
            continue
        _n, embedded = sync_file(db, rel[f], mt, text, lambda texts: M.embed_passages(hf_name, texts))
        added += embedded
        done += 1
        if done % 25 == 0:
            log("  ...%d/%d files, %d chunks embedded" % (done, len(changed), added))
        if rss_bytes() > M.RSS_LIMIT:
            log("mem_index: memory use passed 4 GB; stopping early (what is done stays committed). Run again to continue.")
            partial = True
            break
    if not partial and not skipped:       # the version marks a COMPLETE pass: a cut-short one is simply done again, and costs nothing for what it did
        with db:
            db.execute("INSERT OR REPLACE INTO meta(key,value) VALUES('chunker',?)", (str(CHUNKER_VERSION),))
    n = list(db.execute("SELECT COUNT(*) FROM chunks"))[0][0]
    db.close()
    log("mem_index: done in %.0fs | %d chunks embedded this run | %d chunks total | %s" % (time.time() - t0, added, n, M.DB_PATH), always=True)
    if not partial:
        # freshness marker, written ONLY on a clean finish: a killed or partial run must not read as "fresh"
        with open(os.path.join(M.INDEX_DIR, ".last-index-ok"), "w") as fh:
            fh.write(time.strftime("%Y-%m-%dT%H:%M:%S\n"))
    return 3 if partial else 0


if __name__ == "__main__":
    sys.exit(main())
