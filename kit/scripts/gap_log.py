#!/usr/bin/env python3
"""gap_log.py: what memory could not answer, kept as LEADS for the nightly dream cycle. Standard library only.

  recall.py calls log_search() after a weak or empty search (confidence none or low). Nothing is printed and the search
  result is never changed. An agent that finds a wrong or missing note in the middle of a task records it:

    python3 scripts/gap_log.py wrong wiki/concepts/x.md "what is wrong" [--source "where the truth is"]
    python3 scripts/gap_log.py missing "what should be recorded" [--source "..."]
    python3 scripts/gap_log.py report [--days 14]

A lead is NEVER evidence. It only says where to look; the dream cycle must prove anything from the notes themselves, with
quotes a script checks. Nothing a lead says may be copied into a note.

Never logged: a private or personal search, a run while semantic search is not live, a query under 4 characters, a search whose
top hit is in a personal folder, and anything while the kill switch is set (gap-log.off in the agent's state folder or the
Chronos switches folder, TALOS_GAP_LOG_OFF=1, or TALOS_NO_GAPLOG=1 for benchmarks and the dream job's own searches).

The log is gap-log.jsonl in the agent's state folder (the same folder the hooks use, outside the agent folder): mode 0600, one
JSON object per line with a short sha id. Entries over 45 days old are dropped on every write and the file holds at most 500.
Every write path fails silent: a broken log must never break a search. Fields are cleaned with recall_defuse (a note-derived
or agent-typed string cannot carry a fake control tag into the dream run) and cut to a fixed length."""
import collections
import fcntl
import hashlib
import importlib.util
import io
import json
import os
import random
import re
import stat
import sys
import tempfile
import time

KEEP_DAYS, MAX_ENTRIES, CAP = 45, 500, 240
KILL_NAME = "gap-log.off"
NO_ENV = "TALOS_NO_GAPLOG"
TS_FMT = "%Y-%m-%dT%H:%M:%S"

HERE = os.path.dirname(os.path.realpath(__file__))
sys.path.insert(0, os.path.join(HERE, "memory"))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))


def _root_and_wiki():
    """(agent folder, its wiki folder). The one resolver the search uses (corpus.py); a lone copy falls back to the old rule."""
    try:
        import corpus
        return corpus.ROOT, corpus.WIKI
    except Exception:
        root = os.path.dirname(HERE)
        return root, os.path.join(root, "wiki")


_COMMON = []


def _common():
    """The hooks' own helper module (hooks/_talos_common.py, beside scripts/), loaded once. One source for the state folder and
    the kill switch, so the hooks and the gap log cannot disagree. Its import may print or exit on a bad agent root, so stdout is
    held back and SystemExit is caught: a search must never be touched by it. -> the module, or None."""
    if not _COMMON:
        mod = None
        # The hooks folder as reached (not the realpath): in the installed layout scripts/ and hooks/ are links into a release,
        # and the helper finds the agent from where it was reached.
        reached = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "hooks", "_talos_common.py")
        path = reached if os.path.isfile(reached) else os.path.join(os.path.dirname(HERE), "hooks", "_talos_common.py")
        real_out = sys.stdout
        try:
            if os.path.isfile(path):
                sys.stdout = io.StringIO()
                spec = importlib.util.spec_from_file_location("_talos_common_gaplog", path)
                mod = importlib.util.module_from_spec(spec)
                spec.loader.exec_module(mod)
        except BaseException:
            mod = None
        finally:
            sys.stdout = real_out
        _COMMON.append(mod)
    return _COMMON[0]


def state_dir():
    """The agent's state folder, as the hooks name it (hooks/_talos_common.state_dir)."""
    return _common().state_dir()


def log_path():
    return os.path.join(state_dir(), "gap-log.jsonl")


def clean(s, cap=CAP):
    """One line, defused (invisible characters out, fake tags made harmless, order-like text flagged), cut to `cap`."""
    s = str(s if s is not None else "")
    try:
        from recall_defuse import defuse_inline
        s = defuse_inline(s)
    except Exception:
        s = re.sub(r"[<>\x00-\x1f]", " ", s)
    return " ".join(s.split())[:cap]


def is_personal(p):
    """True when any part of the path is a personal folder (any letter case: a case-insensitive disk makes Personal/ the same folder)."""
    return any(x.lower() == "personal" for x in os.path.normpath(str(p or "")).replace("\\", "/").split("/"))


def off():
    """True when logging is switched off: TALOS_NO_GAPLOG=1, or the hooks' kill switch (TALOS_GAP_LOG_OFF=1, gap-log.off in the
    state or Chronos switches folder). When it cannot be told (no hooks helper), it is off."""
    try:
        if os.environ.get(NO_ENV) == "1":
            return True
        c = _common()
        return True if c is None else bool(c.killed(KILL_NAME))
    except BaseException:
        return True


def _parse(line):
    r = json.loads(line)
    r["_t"] = time.mktime(time.strptime(r["ts"], TS_FMT))
    return r


ID_RE = re.compile(r"[0-9a-f]{12}")
KINDS = ("search", "wrong", "missing")
CONFIDENCES = ("none", "low")
TEXT_KEYS = ("query", "note", "what", "source", "top")
LOCK_WAIT_S = 1.0


def _open_regular(path, flags, mode=0o600):
    """Open `path` without following a symlink; refuse (OSError) anything that is not a regular file."""
    fd = os.open(path, flags | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0), mode)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise OSError("not a regular file: " + path)
    except BaseException:
        os.close(fd)
        raise
    return fd


def _scan(days):
    """(rows, line count) of the file: rows within `days` days that carry a string id, as written (not yet cleaned)."""
    out, n, cut = [], 0, time.time() - days * 86400
    try:
        with os.fdopen(_open_regular(log_path(), os.O_RDONLY), encoding="utf-8", errors="replace") as fh:
            for line in fh:
                n += 1
                try:
                    r = _parse(line)
                    if r["_t"] >= cut and isinstance(r.get("id"), str):
                        del r["_t"]
                        out.append(r)
                except Exception:
                    continue
    except OSError:
        pass
    return out, n


def _lead(r):
    """Rebuild one row from an allowlist, or None. The id must be the shape this module makes and the confidence a known value,
    or the row is dropped; every text field is defused and cut; any other key is dropped."""
    if not isinstance(r, dict) or r.get("kind") not in KINDS:
        return None
    rid = r.get("id")
    if not isinstance(rid, str) or not ID_RE.fullmatch(rid):
        return None
    out = {"id": rid, "kind": r["kind"], "ts": clean(r.get("ts"))}
    if "confidence" in r or r["kind"] == "search":
        if r.get("confidence") not in CONFIDENCES:
            return None
        out["confidence"] = r["confidence"]
    for k in TEXT_KEYS:
        if k in r:
            out[k] = clean(r.get(k))
    sc = r.get("score")
    if isinstance(sc, (int, float)) and not isinstance(sc, bool) and sc == sc and abs(sc) < 1e9:
        out["score"] = sc
    return out


def read(days=KEEP_DAYS):
    """The rows within `days` days, each rebuilt from the allowlist (see _lead); a row that fails it is left out."""
    return [x for x in (_lead(r) for r in _scan(days)[0]) if x]


_LOCK_GAVE_UP = []


def _lock():
    """Take the exclusive lock on gap-log.lock in the state folder. Waits at most about LOCK_WAIT_S, then gives up. -> fd or None.
    A state folder or lock file that is a symlink (or the lock not a regular file) is refused. After one timeout in this process
    the later writes give up at once, so a batch search waits once, not once per query."""
    if _LOCK_GAVE_UP:
        return None
    sd = state_dir()
    if os.path.islink(sd):
        return None
    os.makedirs(sd, mode=0o700, exist_ok=True)
    if os.path.islink(sd):
        return None
    fd = _open_regular(os.path.join(sd, "gap-log.lock"), os.O_RDWR | os.O_CREAT)
    end = time.time() + LOCK_WAIT_S
    while True:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return fd
        except OSError:
            if time.time() >= end:
                os.close(fd)
                _LOCK_GAVE_UP.append(True)
                return None
            time.sleep(0.003 + random.random() * 0.007)


def write(rec):
    """Append one entry; drop entries over KEEP_DAYS and keep at most MAX_ENTRIES. -> its id, or None. Never raises.
    Read, prune, rewrite and append happen under one lock, so parallel writers lose nothing; a symlink at the log, the lock or
    the state folder is refused; the rewrite goes to a fresh temp file, then replaces the log."""
    lock = tmp = None
    try:
        rec = dict(rec, ts=time.strftime(TS_FMT))
        rec["id"] = hashlib.sha256(json.dumps(rec, sort_keys=True).encode()).hexdigest()[:12]
        lock = _lock()
        if lock is None:
            return None
        p = log_path()
        try:
            st = os.lstat(p)
        except FileNotFoundError:
            os.close(os.open(p, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600))
        else:
            if not stat.S_ISREG(st.st_mode):
                return None
        old, n_lines = _scan(KEEP_DAYS)
        if n_lines != len(old) or len(old) >= MAX_ENTRIES:       # something to drop: rewrite, newest kept
            kept = old[-(MAX_ENTRIES - 1):] + [rec]
            fd, tmp = tempfile.mkstemp(dir=os.path.dirname(p), prefix="gap-log.", suffix=".tmp")
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                os.fchmod(fh.fileno(), 0o600)
                fh.writelines(json.dumps(r) + "\n" for r in kept)
            os.replace(tmp, p)
            tmp = None
        else:
            fd = _open_regular(p, os.O_WRONLY | os.O_APPEND)
            try:
                os.fchmod(fd, 0o600)
            except OSError:
                pass
            with os.fdopen(fd, "a", encoding="utf-8") as fh:
                fh.write(json.dumps(rec) + "\n")
        return rec["id"]
    except BaseException:
        return None
    finally:
        if tmp:
            try:
                os.unlink(tmp)
            except OSError:
                pass
        if lock is not None:
            try:
                os.close(lock)
            except OSError:
                pass


def log_search(query, cov, results, sem_ok, personal=False):
    """Called by recall.py after coverage(). Logs only a weak or empty answer from a healthy, work-only search. Silent and
    never raises: no output, and the caller's results and ranking are not touched."""
    try:
        if personal or not sem_ok or (cov or {}).get("confidence") not in ("none", "low"):
            return None
        q = clean(query)
        top = results[0] if results else {}
        if len(q) < 4 or is_personal(top.get("file")) or is_personal(top.get("_real")) or off():
            return None
        return write({"kind": "search", "query": q, "confidence": cov["confidence"],
                      "top": clean(top.get("file")), "score": top.get("chunk_score")})
    except BaseException:
        return None


def key(q):
    return " ".join(sorted(set(re.findall(r"[a-z0-9]+", str(q).lower()))))


def leads(days, seen=(), drop=lambda s: False, max_search=15, max_flags=10):
    """(flags, searches) not yet handed to an earlier run. Flags are `wrong` and `missing` entries; searches are weak searches
    grouped by their words (most repeated first). `drop(text)` removes a line that names a private person. A lead is never evidence."""
    flags, groups = [], collections.OrderedDict()
    for r in read(days):
        if r.get("id") in seen:
            continue
        text = " ".join(clean(r.get(k)) for k in ("query", "note", "what", "source", "top"))
        if is_personal(r.get("note")) or is_personal(r.get("top")) or drop(text):
            continue
        if r.get("kind") == "search":
            g = groups.setdefault(key(r.get("query")), {"id": r["id"], "ids": [], "query": clean(r.get("query")), "count": 0,
                                                       "confidence": r.get("confidence"), "top": clean(r.get("top"))})
            g["ids"].append(r["id"])
            g["count"] += 1
        elif r.get("kind") in ("wrong", "missing"):
            flags.append({k: clean(r.get(k)) for k in ("id", "kind", "note", "what", "source", "ts")})
    return flags[:max_flags], sorted(groups.values(), key=lambda g: -g["count"])[:max_search]


def _note_path(note):
    """-> (agent-relative path, "") for a note inside the wiki, or (None, why it is refused)."""
    root, wiki = _root_and_wiki()
    if ".." in re.split(r"[\\/]", note):
        return None, "no such note in the wiki: a path with .. is refused: " + clean(note)
    full = os.path.realpath(note if os.path.isabs(note) else os.path.join(root, note))
    rel = os.path.relpath(full, os.path.realpath(root)).replace(os.sep, "/")
    w = os.path.realpath(wiki)
    if not (full == w or full.startswith(w + os.sep)):
        return None, "not a note in the wiki: " + clean(note)
    if not os.path.isfile(full):
        return None, "no such note: " + clean(note)
    if is_personal(rel):
        return None, "personal notes are never logged here"
    return rel, ""


def main(argv=None):
    a = list(sys.argv[1:] if argv is None else argv)
    src = ""
    if "--source" in a:
        i = a.index("--source")
        src = a[i + 1] if i + 1 < len(a) else ""
        del a[i:i + 2]
    if a and a[0] == "wrong" and len(a) == 3:
        rel, why = _note_path(a[1])
        if rel is None:
            print(why)
            return 2
        if off():
            print("gap log is off")
            return 1
        i = write({"kind": "wrong", "note": rel, "what": clean(a[2]), "source": clean(src)})
        print("logged " + i if i else "could not write the log")
        return 0 if i else 1
    if a and a[0] == "missing" and len(a) == 2:
        if off():
            print("gap log is off")
            return 1
        i = write({"kind": "missing", "what": clean(a[1]), "source": clean(src)})
        print("logged " + i if i else "could not write the log")
        return 0 if i else 1
    if a and a[0] == "report":
        try:
            d = float(a[a.index("--days") + 1]) if "--days" in a else 14.0
        except (ValueError, IndexError):
            print("report: --days needs a number, e.g. --days 14")
            return 2
        fl, se = leads(d, max_search=40, max_flags=40)
        print("%d entries in %g days: %d wrong, %d missing, %d weak searches (%d distinct)" % (
            len(read(d)), d, sum(f["kind"] == "wrong" for f in fl), sum(f["kind"] == "missing" for f in fl),
            sum(g["count"] for g in se), len(se)))
        for f in fl:
            print("  %s: %s %s" % (f["kind"], f["note"], f["what"]))
        for g in se:
            print("  x%d [%s] %s  -> %s" % (g["count"], g["confidence"], g["query"], g["top"]))
        return 0
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main())
