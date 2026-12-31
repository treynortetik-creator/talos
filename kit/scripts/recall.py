#!/usr/bin/env python3
"""recall.py: hybrid memory search for the agent: lexical (always) plus semantic (when installed), fused.

    python3 scripts/recall.py "what did we decide about the vendor contract"
    python3 scripts/recall.py "vendor contract" -k 8 --expand        # + the [[links]] of each top hit
    python3 scripts/recall.py --batch "q1" "q2" "q3"                  # many queries, one process, JSON out
    python3 scripts/recall.py "..." --json
    python3 scripts/recall.py "what did we decide about X" --rerank   # force the cross-encoder rerank of the top 15 (below)
    python3 scripts/recall.py "vendor contract" --expand --hubs        # the link menu, with hub notes kept in

Standard library only, so it runs on the system python3 (3.9). Two search arms run side by side and are fused
with Reciprocal-Rank Fusion (semantic weighted a little higher for fuzzy questions; the keyword arm counts a note by the
share of the query's weight it holds), then recent notes get up to a +15% nudge that halves every 90 days of the date a note
is ABOUT (a daily-log name, a dated name, frontmatter, the file time last). Every hit prints that date, its basis and its
origin, and the output has a `today:` line (rules and settings: scripts/memory/recall_rank.py):

  lexical   every query term is looked for in every note under wiki/, memory/ and .learnings/ (the corpus rules
            are in scripts/memory/corpus.py); a term in the file name or title weighs more. A two-letter term (HR, QA)
            has to be a whole word. Needs nothing.
  semantic  nearest-neighbour search over an sqlite-vec index with a local embedding model. OPT-IN: install it
            with `bash scripts/memory/setup.sh` (or ./install.sh --with-memory-search). This script calls it as a
            subprocess in its own venv, so nothing here needs a single third-party package.

When the semantic arm is not available the output SAYS WHY on its first line, and the lexical arm still answers:
    semantic: NOT HERE YET    a new agent: lexical only until Talos has set it up by itself (nothing to do)
    semantic: NOT INSTALLED   no venv: lexical only (enable: bash scripts/memory/setup.sh)
    semantic: NO INDEX        the venv exists, the index does not (run mem_index.py)
    semantic: live; 2 notes new or changed since the last index; the changed parts are found by words only
    semantic: INDEX STALE     searched, but notes newer than the index are not in it
    semantic: UNAVAILABLE     the subprocess failed or timed out: lexical only

A weak or empty result prints a diagnosis, because "nothing recorded" and "the search is broken" must not look
alike: a control query for a term that has to exist (the title of wiki/me.md) separates `broken` from `stale`
from `empty`. Absence is a claim about the query, not about the world. A query made only of one-letter and common words has
nothing to look up: it says NO USABLE WORD instead of NO RESULTS.

Link menu: --expand lists, under each top hit, the notes it links to with their `type` and one-line `description` (from
frontmatter; "(no description)" when absent). Hubs (the top 1% of wiki notes by inbound links, never fewer than 30) are left
out and counted on a "skipped N hubs" line; --hubs keeps them. Inbound counts are cached in .index/wiki-inbound.json and
rebuilt when a note is newer. The ranking of the results is never touched.

Keyword arm: with ripgrep (TALOS_RG, then PATH, then /opt/homebrew/bin and /usr/local/bin) ONE rg pass finds the notes that
contain any query word, and only those are read and scored; the ranked list is identical to reading every note. Without rg
it reads every note (one stderr note). It runs in a thread while the semantic search answers.

Rerank: a cross-encoder (bge-reranker-v2-m3, int8, CPU) re-sorts the top 15 files by their best chunk. It runs by itself for
a QUESTION (ends with "?", starts with who/what/when/where/why/how/which/did/do/does/is/are/was/were/can/should, or has
decide/decided/decision in it) only when the model is installed AND .index/rerank-time.json (from `mem_rerank.py --probe`)
says one COLD rerank (a fresh worker: start, load, rerank 15, exit, which is what a plain run pays) took under 8.0 seconds. Otherwise it stays off and, once a day, one stderr line says why. --rerank
forces it on, --no-rerank off; TALOS_RECALL_RERANK=1/0 does the same, and flags beat the variable (RECALL_RERANK, the old
name, still works). The banner line says whether it ran. See scripts/memory/mem_rerank.py.

Degraded: when the semantic backend was tried and failed, or a rerank was wanted and could not run, the first AND last lines
of the text output are a WARNING (and --json gets a `degraded` object with the reason). The exit code stays 0 and the keyword
results still print. Not installed / no index is the opt-in state, not a failure.

The index is as old as its last run, so a stored chunk is printed only while its note still says it. A hit whose note was deleted,
emptied or moved somewhere that is not searched is dropped, and so is a chunk whose words are gone from its note: it is neither shown nor ranked.

Dream-cycle preimage copies (memory/dream/<date>/preimage/) are never indexed and never returned.

Single-writer caution: never fan this script out to parallel sub-agents. Gather with --batch in the main session
and paste the results into their briefs.
"""
import json
import os
import re
import sqlite3
import subprocess
import sys
import threading
import time
from collections import defaultdict

HERE = os.path.dirname(os.path.realpath(__file__))
sys.path.insert(0, os.path.join(HERE, "memory"))
sys.path.insert(0, HERE)
import corpus  # noqa: E402  (stdlib only)
from rerank_when import DECISION_WORDS, QUESTION_WORDS, is_question_shaped, rerank_decision, rerank_force  # noqa: E402,F401
from recall_defuse import defuse, defuse_inline  # noqa: E402  (note text is cleaned before it is printed)
try:
    from _notepriv import front_of  # noqa: E402  (the one frontmatter splitter: a BOM, CRLF or spaces after the fence still open the block)
except ImportError:       # a lone copy of this file: the same shapes, by pattern (a search must keep working)
    def front_of(text):
        m = re.match(r"^\ufeff?(?:[ \t]*\r?\n)*---[ \t]*\r?\n(.*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)", text or "", re.S)
        return m.group(1) if m else ""
import recall_rank  # noqa: E402  (dating, recency, keyword share, confidence: scripts/memory/recall_rank.py)
import recall_entity  # noqa: E402  (the entity arm: scripts/memory/recall_entity.py)
import recall_lock  # noqa: E402  (one search at a time: scripts/memory/recall_lock.py)
from recall_inbound import _LINK_RE, link_slug, load_inbound  # noqa: E402  (the inbound-link index for --expand: scripts/memory/recall_inbound.py)
from recall_rg import RG_TIMEOUT, _RG_CACHE, find_rg, once_a_day  # noqa: E402,F401  (finding ripgrep, the once-a-day note stamp: scripts/memory/recall_rg.py)

ROOT = corpus.ROOT
INDEX_DB = os.path.join(ROOT, ".index", "memory.db")
INDEX_STAMP = os.path.join(ROOT, ".index", ".last-index-ok")    # touched by mem_index.py only on a clean finish
REFRESH_ASKED = os.path.join(ROOT, ".index", ".refresh-asked")  # touched when a search started the indexer (refresh_index)
REFRESH_EVERY_S = 120
MEM_SEARCH = os.path.join(HERE, "memory", "mem_search.py")
RRF_K = 60
RERANK_TOP = 15            # files fed to the reranker; ranks 16+ keep their order
RERANK_INFO = {}           # last rerank status per query, surfaced on the banner line and in --json
RERANK_TIME_FILE = os.path.join(ROOT, ".index", "rerank-time.json")       # written by `mem_rerank.py --probe`
RERANK_NOTE_FILE = os.path.join(ROOT, ".index", "rerank-off-note-date")   # the day the "reranking is off" line last printed
RG_NOTE_FILE = os.path.join(ROOT, ".index", "rg-off-note-date")           # the day the "ripgrep unavailable" line last printed
RERANK_MAX_SECONDS = 8.0   # a question is reranked by default only where one measured cold rerank took less than this
W_LEXICAL, W_SEMANTIC = 1.0, 1.2
W_ENTITY = recall_rank._num("RECALL_ENTITY_WEIGHT", 0.8, 0.0, 10.0)   # the entity arm: never counted as corroboration
STALE_HOURS = 48
SEM_TIMEOUT = 60
STOP = {"the", "a", "an", "of", "to", "in", "on", "for", "and", "or", "is", "are", "what", "did", "we", "about",
        "how", "why", "i", "do", "does", "with", "our", "my", "was", "were", "who", "when", "where", "which", "that",
        "this", "it", "be", "as", "at", "by", "from", "have", "has", "had", "not", "you", "your",
        "me", "he", "us", "if", "so", "up", "no", "am", "go", "vs", "ok", "ye",      # two letters, but grammar and not a name
        "oh", "ah", "aw", "eh", "er", "ha", "hi", "hm", "ho", "ow", "uh", "um", "ya", "yo",
        "ll", "ve", "re"}                                          # what is left of "we'll", "we've", "we're"


def venv_python():
    base = os.environ.get("XDG_DATA_HOME") or os.path.expanduser("~/.local/share")
    return os.path.join(base, "talos", "venv", "bin", "python")


# rg matches raw bytes-as-text and cannot fold accents, so a note holding any accented Latin letter, combining mark or
# compatibility letter is always read; the Python match on folded text then decides.
_RG_MAY_FOLD = (r"[\x{00C0}-\x{024F}\x{0300}-\x{036F}\x{1100}-\x{11FF}\x{1E00}-\x{1EFF}\x{212A}\x{212B}"
                r"\x{3099}\x{309A}\x{FB00}-\x{FB06}]")


def terms(query):
    """The words of the query that are searched for: two characters or more (HR, QA, Q3) and not a stop word. A two-character
    word only matches as a whole word (recall_rank.holds). Empty when the query holds nothing to look up."""
    return [w for w in recall_rank.words(query) if w not in STOP and len(w) >= 2]


# ------------------------------------------------------------------------------------------- lexical arm
_FILES = None


def corpus_files():
    global _FILES
    if _FILES is None:
        _FILES = corpus.source_files(ROOT)
    return _FILES


_TEXT = {}
_QUALITY = {}  # query -> {path: best keyword match: 1 part of a word, 2 singular/plural, 3 whole word, 4 the title or name, 5 name.md}
KIND_WEIGHT = (0.0, 0.3, 0.9, 1.0)     # what one query word counts by how it was found: a part never beats the word itself
_STATUS = {}


def text_of(path):
    if path not in _TEXT:
        try:
            with open(path, encoding="utf-8", errors="replace") as fh:
                _TEXT[path] = fh.read()
        except OSError:
            _TEXT[path] = ""
    return _TEXT[path]


# Fast arm: when ripgrep is installed, ONE `rg -l` pass over the raw notes (all query words at once, no keyword index) names
# the notes that contain at least one word; only those are read and scored. Scoring is the same loop either way, so the
# ranked list (and its tie order: -score, then path) is identical. No rg, or an rg that fails: every note is read, as before.
_RG_NOTED = False
QUIET_NOTES = False     # set by main() for --json / --batch: machine-read output carries no human notes


def _note_rg_fallback(why):
    """No ripgrep is a normal setup: the note prints at most once a day, on stderr, and never for --json / --batch.
    A misconfiguration (TALOS_RG set but not runnable, or an rg that fails) is a fault, so it says so on every run
    (once per process)."""
    global _RG_NOTED
    if _RG_NOTED or QUIET_NOTES:
        return
    _RG_NOTED = True
    broken = bool(os.environ.get("TALOS_RG")) or not why.startswith("RuntimeError: no rg binary")
    if broken or once_a_day(RG_NOTE_FILE):
        print("recall: ripgrep unavailable (%s); using the slower note-by-note keyword search" % why, file=sys.stderr)


def _rg_candidates(ws):
    """Set of corpus files that may contain one of the words (case-insensitive; a word from terms() has no regex characters),
    plus those whose text folding could change. Raises on any rg problem, so the caller falls back. rg only narrows the notes that are read; it never decides a score."""
    rg = find_rg()
    if not rg:
        raise RuntimeError("no rg binary")
    roots = [os.path.join(ROOT, d) for d in corpus.corpus_dirs(ROOT) if os.path.isdir(os.path.join(ROOT, d))]
    if not roots:
        return set()
    cmd = [rg, "-l", "-i", "-a", "--no-config", "--no-messages", "--hidden", "--no-ignore", "--iglob", "*.md"]
    for w in list(dict.fromkeys(ws)) + [_RG_MAY_FOLD]:
        cmd += ["-e", w]
    r = subprocess.run(cmd + ["--"] + roots, capture_output=True, text=True, timeout=RG_TIMEOUT, stdin=subprocess.DEVNULL)
    if r.returncode not in (0, 1):
        raise RuntimeError("rg exit %s" % r.returncode)
    found = set(f for f in r.stdout.splitlines() if f)
    if found and not any(f.startswith(os.path.join(ROOT, "")) for f in found):
        raise RuntimeError("rg printed paths outside the agent folder")      # a path-spelling mismatch must not read as 'no match'
    return found


def lexical_rank(query):
    """Rank exact names and whole words ahead of variants and fragments. A filename can match on its own."""
    ws = terms(query)
    quality = _QUALITY[query] = {}
    if not ws:
        return []
    files = corpus_files()
    key = recall_rank.name_key(recall_rank.fold(query))
    needles = ws + [v for w in ws for v in recall_rank.variants(w)]
    try:
        cand = _rg_candidates(needles)
    except Exception as e:  # noqa: BLE001  any rg trouble: read every note, as before
        _note_rg_fallback("%s: %s" % (type(e).__name__, e))
        cand = None
    score, held = defaultdict(float), defaultdict(set)
    for f in files:
        base = recall_rank.fold(os.path.basename(f))
        name = os.path.splitext(base)[0]  # without .md, or "md" is in every name
        exact = key and key == recall_rank.name_key(base)
        if cand is not None and f not in cand and not exact and not any(w in name for w in needles):
            continue
        low = recall_rank.fold(text_of(f))
        if not low and not exact:
            continue
        title = recall_rank.title_of(low)
        if exact or (key and key == recall_rank.name_key(title)):
            quality[f] = 5 if exact and query.lower().endswith(".md") else 4
            score[f] += KIND_WEIGHT[3]
        for w in ws:
            top = max(recall_rank.match(w, name)[0], recall_rank.match(w, title)[0])
            kind = max(top, recall_rank.match(w, low)[0])
            if kind:
                quality[f] = max(quality.get(f, 0), kind)
                score[f] += KIND_WEIGHT[kind] + 1.5 * KIND_WEIGHT[top]
                held[w].add(f)
    recall_rank.SHARE[query] = recall_rank.keyword_shares(ws, held, len(corpus_files()))
    return sorted(score, key=lambda f: (-score[f], f))


# ------------------------------------------------------------------------------------------ semantic arm
def index_chunk_count():
    """Rows in the index's plain `chunks` table, read with the stdlib (only the vector table needs the extension).
    Returns None when it cannot be read. NOTE: not opened mode=ro on purpose: the index is a WAL database, and a
    read-only connection to a cleanly closed WAL database cannot create the -shm file it needs, so it fails with
    "unable to open database file" exactly when the index is healthy and idle."""
    if not os.path.exists(INDEX_DB):
        return 0
    try:
        con = sqlite3.connect(INDEX_DB, timeout=5)
        try:
            return con.execute("SELECT COUNT(*) FROM chunks").fetchone()[0]
        finally:
            con.close()
    except Exception:
        return None


def index_age_hours():
    """Hours since the last CLEAN index run. The stamp, not the db file: a run with nothing to do writes nothing."""
    p = INDEX_STAMP if os.path.exists(INDEX_STAMP) else INDEX_DB
    return (time.time() - os.path.getmtime(p)) / 3600.0


def not_indexed():
    """The notes the index does not hold as they are now (new or changed: the file time differs, mem_index.py's own rule), newest first.
    [] when that cannot be told."""
    try:
        con = sqlite3.connect(INDEX_DB, timeout=5)
        try:
            had = dict(con.execute("SELECT path, mtime FROM files"))
        finally:
            con.close()
    except Exception:  # noqa: BLE001
        return []
    out = []
    for f in corpus_files():
        try:
            mt = os.path.getmtime(f)
        except OSError:
            continue
        rel = os.path.relpath(f, ROOT).replace(os.sep, "/")
        if had.get(rel) != mt and text_of(f).strip():
            out.append((-mt, rel))
    return [rel for _, rel in sorted(out)]


def refresh_index():
    """Start the indexer for the notes not_indexed() named, detached and low-priority, at most once in REFRESH_EVERY_S. It has its own lock
    and embeds only what is new. Silent, and a scheduled run leaves it to the daily job, as hooks/session-start.py does."""
    if os.environ.get("CHRONOS_RUN") == "1" or os.environ.get("TALOS_UNATTENDED") == "1":
        return
    try:
        if os.path.exists(REFRESH_ASKED) and 0 <= time.time() - os.path.getmtime(REFRESH_ASKED) < REFRESH_EVERY_S:
            return
        flags = os.O_WRONLY | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0)
        os.close(os.open(REFRESH_ASKED, flags | os.O_TRUNC, 0o644))
        with os.fdopen(os.open(os.path.join(ROOT, ".index", "index.log"), flags | os.O_APPEND, 0o644), "a") as log:
            subprocess.Popen([venv_python(), os.path.join(HERE, "memory", "mem_index.py"), "--quiet"], stdin=subprocess.DEVNULL, stdout=log,
                             stderr=log, cwd=ROOT, start_new_session=True, preexec_fn=lambda: os.nice(10))
    except Exception:  # noqa: BLE001  the search has its answer already
        pass


def semantic_status():
    """-> (state, human text). state: live | not-installed | no-index | stale."""
    py = venv_python()
    if os.path.exists(os.path.join(ROOT, ".index", ".search-later")):   # a new install: refresh-index.sh sets it up
        return "not-installed", "NOT HERE YET: lexical only; it is set up by itself soon, nothing to do"
    # the venv is shared (voice uses it too): its python existing does not mean the memory packages are in it
    if not os.path.exists(py) or not os.path.exists(os.path.join(os.path.dirname(os.path.dirname(py)), ".talos-memory-ok")):
        return "not-installed", "NOT INSTALLED: lexical only (enable: bash scripts/memory/setup.sh)"
    n = index_chunk_count()
    if n is None:                    # unreadable here: trust a clean-finish stamp and let the real search decide
        n = 1 if os.path.exists(INDEX_STAMP) else 0
    if n <= 0:
        return "no-index", "NO INDEX: lexical only (run: %s %s)" % (py, os.path.join(HERE, "memory", "mem_index.py"))
    age_h = index_age_hours()
    if age_h > STALE_HOURS:
        return "stale", "INDEX STALE: written %.0fh ago, newer notes are not searchable semantically" % age_h
    return "live", "live"


def _semantic_call(queries, k):
    """Run mem_search once for all queries. -> ({query: [hits]}, error-or-None)."""
    try:
        r = subprocess.run([venv_python(), MEM_SEARCH, "--stdin-queries", "--top-k", str(max(k * 3, 30))],
                           input=json.dumps(queries), capture_output=True, text=True, timeout=SEM_TIMEOUT)
        if r.returncode != 0 or not r.stdout.strip():
            return {}, "exit %s" % r.returncode
        d = json.loads(r.stdout)
        if d.get("error"):
            return {}, d["error"]
        return d.get("batch") or {}, None
    except subprocess.TimeoutExpired:
        return {}, "timed out after %ds" % SEM_TIMEOUT
    except Exception as e:  # noqa: BLE001  fail soft: lexical still answers
        return {}, type(e).__name__


def semantic_rank(hits):
    """Unique source files in rank order from chunk hits, plus per file the best chunk the note still holds. A hit whose file is
    gone, blank or no longer searchable is dropped, and so is one whose words the note no longer holds: what was taken out of a note
    must not decide its rank. The keyword arm reads the note as it is now, and the next index run brings it back here."""
    order, chunks = [], {}
    searchable = set(corpus_files())
    for h in hits:
        p = h.get("path")
        full = os.path.join(ROOT, p) if p else ""
        if full not in searchable or not text_of(full).strip():
            continue
        if full in chunks:
            continue
        raw, heading = h.get("snippet") or "", h.get("heading") or ""
        if corpus.chunk_is_current(text_of(full), heading, raw, cut=len(raw) >= corpus.SNIPPET_CHARS):
            order.append(full)
            chunks[full] = {"heading": heading, "score": h.get("score"), "text": raw.strip()}
    return order, chunks


# ---------------------------------------------------------------------------------------------- fusion
def rrf(lists, scale=None):
    score, methods = defaultdict(float), defaultdict(set)
    for lst, weight, name in lists:
        factors = (scale or {}).get(name) or {}
        for rank, f in enumerate(lst):
            score[f] += weight * factors.get(f, 1.0) * (1.0 / (RRF_K + rank))
            methods[f].add(name)
    return score, methods


# An explicit correction on the same or following line belongs to that passage, never to the rest of the note.
_CORRECTION = re.compile(r"(?i)(?:^|(?<=[.!?—–(\[]))[-*> ]*(?:\d{4}-\d\d-\d\d[ :—–-]+)?"
                         r"(?:correction|corrected)\b(?=[* :—–(,-])")


def passage(path, query, chunk="", n=140):
    ws, best, previous = terms(query), (0, False, ""), 0
    indexed = {line.strip() for line in chunk.splitlines()}
    tail = chunk.splitlines()[-1].strip() if len(chunk) >= corpus.SNIPPET_CHARS else ""
    for line in text_of(path).splitlines():
        s = line.strip()
        if not s:
            continue
        if re.match(r"^(?:title|type|tags|created|verified|updated|source|status|stale_after):|^---", s):
            previous = 0
            continue
        low = recall_rank.fold(s)
        rank, pos = max((recall_rank.match(w, low) for w in ws), default=(0, -1), key=lambda hit: hit[0])
        anchor = s in indexed or (len(tail) >= 12 and s.startswith(tail))
        fix = _CORRECTION.search(s) if "correct" in low else None
        if fix:
            rank = max(rank, int(anchor), previous if not s[:fix.start()].strip("([ ") else 0)
            if rank and rank >= best[0]:
                best = rank, True, s[fix.start():].lstrip()[:n]
        elif rank > best[0] and not s.startswith("#"):
            start = max(0, pos - 35) if pos >= n else 0
            best = rank, False, s[start:start+n]
        previous = max(rank, int(anchor))
    return best[2], best[1]


def snippet(path, query, n=140):
    return passage(path, query, n=n)[0]


def first_line(path, n=140):
    """The note's first line of prose as it is now (no frontmatter, heading or comment), or ""."""
    text = text_of(path)
    fm = front_of(text)
    for line in (text.split(fm, 1)[1] if fm else text).splitlines():
        s = line.strip()
        if len(s) > 3 and not s.startswith(("#", "<!--", "---", "...")):
            return s[:n]
    return ""


def line_of(path, chunk_text, probe=40):
    needle = " ".join((chunk_text or "").split())[:probe]
    if not needle:
        return None
    for i, line in enumerate(text_of(path).splitlines(), 1):
        if needle in " ".join(line.split()):
            return i
    return None


def links_of(path):
    return sorted(set(defuse_inline(x) for x in re.findall(r"\[\[([^\]|#]+)", text_of(path))))


# --------------------------------------------------------------------------------------- link menu (--expand)
# --expand lists, for each top hit, the notes it links to: name, type and a one-line description from their frontmatter.
# A hub (a note that very many notes link to: the top 1% by inbound links, never fewer than HUB_FLOOR) tells you nothing
# about the hit, so it is left out and counted ("skipped N hubs"); --hubs keeps them. Computed AFTER ranking from plain
# file reads: it cannot change a score or an order.
MENU_MAX = 12
DESC_MAX = 110
INCLUDE_HUBS = False        # --hubs


def note_card(path):
    """(type, one-line description) from a note's frontmatter; ("", "") when it has none."""
    typ = desc = ""
    fm = front_of(text_of(path)[:6000])
    if fm:
        t = re.search(r"(?m)^type:[ \t]*(.*?)\s*$", fm)
        d = re.search(r"(?m)^description:[ \t]*(.*?)\s*$", fm)
        typ = t.group(1).strip("\"' ") if t else ""
        desc = d.group(1).strip("\"' ") if d else ""
    desc = _LINK_RE.sub(lambda mm: link_slug(mm.group(1)), desc)       # show names, not raw [[ ]]
    return defuse_inline(typ), defuse_inline(desc)


SUPERSEDED_FACTOR = 0.3     # a note marked as replaced keeps this share of its score (RECALL_SUPERSEDED_FACTOR overrides)
_EMPTY_MARK = frozenset(("", "null", "none", "~", "[]", '""', "''", "[[]]"))
_SUPERSEDED = {}            # path -> None or {"by": slug}


def superseded_factor():
    """The score multiplier for a superseded note: RECALL_SUPERSEDED_FACTOR when it is a number from 0 to 1, else 0.3."""
    try:
        v = float(os.environ.get("RECALL_SUPERSEDED_FACTOR", ""))
    except ValueError:
        return SUPERSEDED_FACTOR
    return v if 0.0 <= v <= 1.0 else SUPERSEDED_FACTOR


def _clean_slug(value):
    """A frontmatter value as one short printable name: the first [[link]] if there is one, else the text; nothing but
    letters (any script), digits, dot, dash, underscore and space survives, so a note cannot smuggle markup into the printed label."""
    m = _LINK_RE.search(value)
    name = link_slug(m.group(1)) if m else link_slug(value.split(",")[0].strip("\"' []"))
    return defuse_inline(re.sub(r"[^\w.\- ]", "", name)[:80].strip())


def superseded_info(path):
    """None for a current note; {"by": "<name or ''>"} when its frontmatter (first block, first 6000 characters) says
    `status: superseded` or has a non-empty `superseded_by:`. An unreadable note is current."""
    if path in _SUPERSEDED:
        return _SUPERSEDED[path]
    info = None
    try:
        fm = front_of(text_of(path)[:6000])
        if fm:
            st = re.search(r"(?m)^status:[ \t]*(.*?)\s*$", fm)
            by = re.search(r"(?m)^superseded_by:[ \t]*(.*?)\s*$", fm)
            raw = by.group(1).strip() if by else ""
            if by and not raw:      # a block list: the first `- item` line under the key
                item = re.search(r"(?m)^superseded_by:[ \t]*\n[ \t]*-[ \t]+(.*?)\s*$", fm)
                raw = item.group(1).strip() if item else ""
            has_by = raw.strip("\"' ").lower() not in _EMPTY_MARK
            if has_by or (st and st.group(1).strip("\"' ").lower() == "superseded"):
                info = {"by": _clean_slug(raw) if has_by else ""}
    except Exception:  # noqa: BLE001  never an error: the note is simply treated as current
        info = None
    _SUPERSEDED[path] = info
    return info


def status_of(path):
    if path not in _STATUS:
        _STATUS[path] = recall_rank.status(text_of(path))
    return _STATUS[path]


def _sink_superseded(files):
    """Current notes first, superseded after; the order inside each group is kept."""
    return [f for f in files if not superseded_info(f)] + [f for f in files if superseded_info(f)]


def _settle(query, files):
    """The last word on the order. An archived note goes below every current note that holds the query's words as well as it does,
    and no further: when only the archive knows, it stays where it was. A note asked for by its exact name comes first."""
    quality, share, out = _QUALITY.get(query, {}), recall_rank.SHARE.get(query, {}), list(files)
    old = set(f for f in files if superseded_info(f) or status_of(f).get("archived"))
    for a in reversed([f for f in files if status_of(f).get("archived") and share.get(f)]):
        last = max((i for i, f in enumerate(out) if f not in old and share.get(f, 0) >= share[a]
                    and quality.get(f, 0) >= min(quality.get(a, 0), 3)), default=-1)
        if last > out.index(a):
            out.remove(a)
            out.insert(last, a)
    named = [f for f in out if quality.get(f, 0) >= (5 if f in old else 4)]
    return named + [f for f in out if f not in named]


def _mark(info):
    return "" if not info else ("  [SUPERSEDED by %s]" % defuse_inline(info["by"]) if info["by"] else "  [SUPERSEDED]")


def link_menu(path, include_hubs=None):
    """-> {"links": [{slug, path, type, description, inbound, hub}], "hubs_skipped": [{slug, inbound}], "unresolved": [raw]}.
    In order of first appearance, one entry per linked note; the note's own name is skipped."""
    idx = load_inbound(corpus_files(), text_of)
    include_hubs = INCLUDE_HUBS if include_hubs is None else include_hubs
    me = os.path.splitext(os.path.basename(path))[0].lower()
    links, hubs, unresolved, seen = [], [], [], set()
    for raw in _LINK_RE.findall(text_of(path)):
        slug = link_slug(raw)
        if not slug or slug == me or slug in seen:
            continue
        seen.add(slug)
        rel = idx["paths"].get(slug)
        if not rel:
            unresolved.append(defuse_inline(raw.split("|")[0].split("#")[0].strip()))
            continue
        n = idx["counts"].get(slug, 0)
        is_hub = n >= idx["threshold"]
        if is_hub and not include_hubs:
            hubs.append({"slug": defuse_inline(slug), "inbound": n})
            continue
        typ, desc = note_card(os.path.join(ROOT, rel))
        shown = defuse_inline(rel)       # a file name is note-derived text too
        entry = {"slug": defuse_inline(slug), "path": shown, "type": typ, "description": desc, "inbound": n, "hub": is_hub}
        if shown != rel:
            entry["file_altered"] = True
        sup = superseded_info(os.path.join(ROOT, rel))
        if sup:
            entry["superseded_by"] = defuse_inline(sup["by"])
        links.append(entry)
    hubs.sort(key=lambda h: -h["inbound"])
    return {"links": links, "hubs_skipped": hubs, "unresolved": unresolved}


def format_menu(menu, cap=MENU_MAX):
    """The menu as text lines (no indent)."""
    out = []
    for e in menu["links"][:cap]:
        d = defuse_inline(e["description"])
        d = d if len(d) <= DESC_MAX else d[:DESC_MAX - 3].rstrip() + "..."
        out.append("%s (%s)%s -- %s" % (defuse_inline(e["slug"]), defuse_inline(e["type"]) or "?", ("  [hub]" if e["hub"] else "") + (_mark({"by": e["superseded_by"]}) if "superseded_by" in e else ""), d or "(no description)"))
    if len(menu["links"]) > cap:
        out.append("(+%d more)" % (len(menu["links"]) - cap))
    if menu["unresolved"]:
        u = menu["unresolved"]
        out.append("unresolved: " + ", ".join(u[:8]) + (" (+%d more)" % (len(u) - 8) if len(u) > 8 else ""))
    if menu["hubs_skipped"]:
        h = menu["hubs_skipped"]
        out.append("skipped %d hubs: " % len(h) + ", ".join("%s (in %d)" % (x["slug"], x["inbound"]) for x in h[:8])
                   + (" (+%d more)" % (len(h) - 8) if len(h) > 8 else ""))
    return out


# ------------------------------------------------------------------------------------ gap leads, and when rerank runs by itself
# (the pure decision is scripts/memory/rerank_when.py)


def note_gap(query, cov, results, sem_ok):
    """Save a weak or empty search as a lead for the dream cycle (gap_log.py). Silent: prints nothing, never changes the
    results or their order, and a broken log never breaks a search."""
    try:
        sys.path.insert(0, HERE)
        import gap_log
        gap_log.log_search(query, cov, results, sem_ok)
    except BaseException:
        pass


def probe_seconds():
    """Seconds one COLD rerank took here (a fresh worker: start, load the models, rerank 15, exit: what a plain recall.py
    run pays), from .index/rerank-time.json as written by `mem_rerank.py --probe`. None when the file is missing, unreadable,
    or has no cold_seconds (an older install: only a warm time, which says nothing about the cold start)."""
    try:
        with open(RERANK_TIME_FILE) as fh:
            v = float(json.load(fh)["cold_seconds"])
    except Exception:  # noqa: BLE001
        return None
    return v if 0 <= v < float("inf") else None


def rerank_gate():
    """-> (ok, reason): may a question be reranked by default on this computer? reason is the text for the 'off' line."""
    try:
        import mem_rerank
        have = mem_rerank.installed()
    except Exception:  # noqa: BLE001
        have = False
    if not have:
        return False, "model not installed"
    secs = probe_seconds()
    if secs is None:
        return False, "no timing yet"
    if not secs < RERANK_MAX_SECONDS:
        return False, "it took %.1f s" % secs
    return True, "measured %.1f s" % secs


def note_rerank_off(reason):
    """Once a day, on stderr: reranking is not running by itself on this computer, and why."""
    if once_a_day(RERANK_NOTE_FILE):
        print("reranking is off on this computer (%s); use --rerank to force it" % reason, file=sys.stderr)


def _rerank(query, fused, methods, sem_state):
    """Cross-encoder re-sort of the top RERANK_TOP files. Fail soft: any problem leaves the order alone, and info["error"]
    says why (that is what the degraded warning prints). Nothing to reorder is not an error."""
    info = {"applied": False}
    RERANK_INFO[query] = info
    if len(fused) < 2:
        info["why"] = "fewer than two results"
        return fused
    if sem_state not in ("live", "stale"):
        info["why"] = "needs the semantic search stack (bash scripts/memory/setup.sh)"
        info["error"] = info["why"]
        return fused
    t0 = time.time()
    try:
        sys.path.insert(0, os.path.join(HERE, "memory"))
        import mem_rerank
        if not mem_rerank.installed():
            info["why"] = "the reranker model is not downloaded (bash scripts/memory/setup.sh --rerank)"
            info["error"] = info["why"]
            return fused
        head = fused[:RERANK_TOP]
        new, sc = mem_rerank.rerank(query, head)
        if sc is None:
            info["error"] = mem_rerank.LAST_ERROR or "the reranker did not run"
            info["why"] = "the reranker failed (%s); normal order" % info["error"]
            return fused
        before = {f: i for i, f in enumerate(head, 1)}
        for f in new:
            methods[f].add("rerank")
        info.update(applied=True, n=len(head), moved=sum(before[f] != i for i, f in enumerate(new, 1)), seconds=round(time.time() - t0, 1))
        return new + fused[RERANK_TOP:]
    except Exception as e:  # noqa: BLE001
        info["error"] = "%s: %s" % (type(e).__name__, e)
        info["why"] = info["error"]
        return fused


def search_one(query, k, expand, sem_hits, sem_err, sem_state, rerank=False, lex=None):
    if lex is None:
        lex = lexical_rank(query)
    sem, chunks = ([], {})
    if sem_state in ("live", "stale") and sem_err is None:
        sem, chunks = semantic_rank(sem_hits)
    arms = [(lex, W_LEXICAL, "lexical"), (sem, W_SEMANTIC, "semantic")]
    in_corpus = lambda rel: corpus.is_indexable(rel, corpus.corpus_dirs(ROOT), ROOT)  # noqa: E731
    ent = recall_entity.entity_rank(query, ROOT, corpus_files(), text_of, link_slug, in_corpus, corpus.WIKI, lex) if W_ENTITY > 0 else []
    if ent:     # a named entity's own note, then the notes that link to it: a third list, tagged `entity`
        arms.append((ent, W_ENTITY, "entity"))
    score, methods = rrf(arms, {"lexical": recall_rank.share_scale(query)})
    for f in score:     # recency nudge: up to +15%, halving every 90 days of the date the note is about (absolute age)
        score[f] *= recall_rank.recency(f, text_of(f))
    factor = superseded_factor()
    for f in score:     # a note marked as replaced stays findable but sinks, before the cut to the top results
        if superseded_info(f):
            score[f] *= factor
    fused = sorted(score, key=lambda f: (-score[f], f))
    if rerank:
        fused = _rerank(query, fused, methods, sem_state)
        if RERANK_INFO.get(query, {}).get("applied"):
            n = RERANK_INFO[query]["n"]     # the head the reranker really re-sorted; the tail keeps its order
            fused = _sink_superseded(fused[:n]) + fused[n:]
    fused = _settle(query, fused)
    results = []
    for f in fused[:k]:
        ch = chunks.get(f)
        real = os.path.relpath(f, ROOT)
        excerpt, corrected = passage(f, query, ch["text"] if ch else "")
        if not excerpt and _QUALITY.get(query, {}).get(f, 0) >= 4:
            excerpt = first_line(f)
        row = {"file": defuse_inline(real), "_real": real, "via": sorted(methods[f]), "snippet": defuse(excerpt),
               "links": links_of(f) if expand else None}
        sup = superseded_info(f)
        if sup:
            row.update(superseded=True, superseded_by=defuse_inline(sup["by"]))
        d, basis = recall_rank.event_time(f, text_of(f))
        row.update(event_date=d.isoformat() if d else None, date_basis=basis, origin=recall_rank.origin(real.replace(os.sep, "/")))
        row.update(status_of(f))
        if corrected:
            row["corrected"] = True
        if row["file"] != real:
            row["file_altered"] = True       # the printed name is cleaned: it may no longer be a real file name
        if expand:
            row["link_menu"] = link_menu(f)
        if ch:
            shown = excerpt if corrected and ch["text"] else ch["text"]
            row.update(heading=defuse_inline(ch["heading"]), chunk=defuse(shown)[:400], chunk_score=ch["score"], line=line_of(f, shown))
        results.append(row)
    return results


# --------------------------------------------------------------------------- coverage and diagnosis
def coverage(query, results):
    """What came back, described and never reordered (the rules are in recall_rank.coverage)."""
    return recall_rank.coverage(set(terms(query)), results, text_of, ROOT)


def _public(rows):
    """Result rows as printed: without the internal real file name (kept only so files can still be opened by it)."""
    return [{k: v for k, v in r.items() if k != "_real"} for r in rows]


def control_term():
    """A term that MUST exist in a non-empty corpus: the H1 of wiki/me.md, else the familiar's name from CLAUDE.md."""
    for path, rx in ((os.path.join(corpus.WIKI, "me.md"), r"^#\s+(.+)$"), (os.path.join(ROOT, "CLAUDE.md"), r"\*\*Name:\*\*\s*(.+)$")):
        try:
            with open(path, encoding="utf-8", errors="replace") as fh:
                m = re.search(rx, fh.read(), re.M)
            if m:
                ts = terms(m.group(1))
                if ts:
                    return ts[0]
        except OSError:
            pass
    return "index"


def diagnose_empty(sem_state):
    """Run only on an empty or weak answer. -> (verdict, lines). verdict: broken | stale | empty."""
    files = corpus_files()
    if not files:
        return "broken", ["the corpus is EMPTY: no markdown under wiki/, memory/ or .learnings/ (excluding examples).",
                          "there is nothing to search yet; that is not evidence of absence."]
    ct = control_term()
    if not lexical_rank(ct):
        return "broken", ['positive control "%s" ALSO matched nothing.' % defuse_inline(ct),
                          "the search path is degraded: do NOT report this as 'nothing recorded'."]
    lines = ['positive control "%s" matched: the lexical search path works.' % defuse_inline(ct)]
    if sem_state == "stale":
        return "stale", lines + ["the semantic index is more than %dh old: recent notes are not in it. Refresh: "
                                 "%s %s" % (STALE_HOURS, venv_python(), os.path.join(HERE, "memory", "mem_index.py"))]
    return "empty", lines


def empty_verdict(queries, sem_state):
    """The --json / --batch verdict for the queries that returned nothing. `queries` were searched and matched nothing;
    `no_usable_word` could not be searched by keyword at all, so their zero says nothing about the notes."""
    unusable = [q for q in queries if not terms(q)]
    verdict, why = diagnose_empty(sem_state)
    if verdict != "broken" and len(unusable) == len(queries):
        verdict, why = "no-usable-word", NO_USABLE_WORD + (why[1:] if verdict == "stale" else [])
    out = {"verdict": verdict, "why": why, "queries": [q for q in queries if q not in unusable]}
    if unusable:
        out["no_usable_word"] = unusable
    return out


NO_USABLE_WORD = ["keyword search skips one-letter words and common words such as 'what', 'is' and 'it', and this query has no others.",
                  "Add a name or a more specific word and search again. Do not tell the user 'nothing recorded'."]
BANNERS = {"broken": "SEARCH DEGRADED -- this is NOT evidence of absence",
           "stale": "INDEX STALE -- recent material is not searchable semantically yet"}


SEM_WARNING = ("WARNING: MEANING SEARCH IS DOWN. These results come from keyword search only and can miss notes "
               "that use other words. Reason: %s. Diagnose: %s")
RR_WARNING = "NOTE: RERANKER DID NOT RUN (%s). Results are in normal order, not reranked. Reason: %s. Diagnose: %s"


def degraded_info(state, sem_err, decision, rr_info):
    """-> None when healthy, else {"semantic": {...}, "rerank": {...}} with only the parts that failed. A semantic search that
    is simply not set up (not installed, no index) is the opt-in state, not a failure; one that was tried and failed is.
    A rerank that was wanted (forced, or by default) and did not run is; one with nothing to reorder is not."""
    d = {}
    if state == "unavailable":
        d["semantic"] = {"reason": sem_err or "unknown",
                         "diagnose": "%s %s --top-k 3 test" % (venv_python(), MEM_SEARCH)}
    if decision.get("on") and rr_info.get("applied") is False and rr_info.get("error"):
        d["rerank"] = {"requested": decision["why"], "reason": rr_info["error"],
                       "diagnose": "bash scripts/memory/setup.sh --rerank   (and: %s %s --probe <agent folder> --force)"
                                   % (venv_python(), os.path.join(HERE, "memory", "mem_rerank.py"))}
    return d or None


def degraded_lines(deg):
    out = []
    if deg and "semantic" in deg:
        out.append(SEM_WARNING % (deg["semantic"]["reason"], deg["semantic"]["diagnose"]))
    if deg and "rerank" in deg:
        x = deg["rerank"]
        out.append(RR_WARNING % (x["requested"], x["reason"], x["diagnose"]))
    return out


def merge_degraded(per_query):
    """{query: degraded-or-None} -> one object: the first reason per part, plus the queries it hit."""
    agg = {}
    for q, d in per_query.items():
        for part, x in (d or {}).items():
            agg.setdefault(part, dict(x, queries=[]))["queries"].append(q)
    return agg or None


def run_queries(queries, k, expand, force=None):
    """-> (results per query, semantic state, status text, extra) where extra = {"decisions", "degraded", "behind": not_indexed()}.
    The keyword arm runs in a thread while the semantic subprocess answers; the thread opens nothing the other side uses."""
    lex_by_q, lex_err = {}, []

    def _lex():
        try:
            for q in queries:
                lex_by_q[q] = lexical_rank(q)
        except Exception as e:  # noqa: BLE001  re-raised below, on the main thread
            lex_err.append(e)

    th = threading.Thread(target=_lex, daemon=True)
    th.start()
    state, status_text = semantic_status()
    sem_by_q, sem_err, behind = {}, None, []
    if state in ("live", "stale"):
        sem_by_q, sem_err = _semantic_call(queries, k)
        if sem_err is not None:
            state, status_text = "unavailable", "UNAVAILABLE: lexical only (%s)" % sem_err
    th.join()
    if lex_err:
        raise lex_err[0]
    if state in ("live", "stale"):      # after the thread: both read the notes
        behind = not_indexed()
        if behind:
            status_text += "; %d note%s new or changed since the last index; the changed parts are found by words only" % (len(behind), "" if len(behind) == 1 else "s")
    gate = rerank_gate() if any(force is None and is_question_shaped(q) for q in queries) else (False, "")
    decisions, degraded, off_notes = {}, {}, []
    out = {}
    for q in queries:
        dec = rerank_decision(q, force, state, gate)
        decisions[q] = dec
        if dec["off_note"]:
            off_notes.append(dec["off_note"])
        out[q] = search_one(q, k, expand, sem_by_q.get(q, []), sem_err, state, dec["on"], lex_by_q.get(q))
        degraded[q] = degraded_info(state, sem_err, dec, RERANK_INFO.get(q, {}) if dec["on"] else {})
    if off_notes:
        note_rerank_off(off_notes[0])
    return out, state, status_text, {"decisions": decisions, "degraded": degraded, "behind": behind}


def main(argv):
    if not argv or argv[0] in ("-h", "--help"):
        print(__doc__)
        return 0 if argv else 2
    k = 8
    argv = list(argv)
    if "-k" in argv:
        i = argv.index("-k")
        try:
            k = int(argv[i + 1])
            if k < 1:
                raise ValueError
        except (IndexError, ValueError):
            print("recall: -k needs a positive number, e.g. -k 8", file=sys.stderr)
            return 2
        del argv[i:i + 2]
    global INCLUDE_HUBS
    FLAGS = ("--expand", "--json", "--batch", "--rerank", "--no-rerank", "--hubs")
    force = rerank_force(argv)
    INCLUDE_HUBS = "--hubs" in argv
    expand = "--expand" in argv
    as_json = "--json" in argv
    batch = "--batch" in argv
    global QUIET_NOTES
    QUIET_NOTES = as_json or batch
    # only the known flags are flags: a query word that starts with "-" ("-5 degrees", "--legacy") is part of the query
    positional = [a for a in argv if a not in FLAGS]
    if batch:
        queries = positional
    else:
        queries = [" ".join(positional)]
    queries = [q for q in queries if q.strip()]
    if not queries:
        print('usage: recall.py "<query>" [-k N] [--expand] [--json]  |  recall.py --batch "q1" "q2" ...', file=sys.stderr)
        return 2

    lock = recall_lock.take(os.path.join(ROOT, ".index"), recall_lock.wait_seconds(recall_rank._num))   # searches take turns; never hangs
    try:
        results, state, status_text, extra = run_queries(queries, k, expand, force)
        decisions, per_q_degraded = extra["decisions"], extra["degraded"]
        deg = merge_degraded(per_q_degraded)
        rerank = any(d["on"] for d in decisions.values())
        if rerank:
            try:
                import mem_rerank
                mem_rerank.close()
            except Exception:
                pass
    finally:
        recall_lock.release(lock)
    behind = [defuse_inline(f) for f in extra["behind"]]
    if behind:
        refresh_index()

    if batch or as_json:
        cov = {q: coverage(q, results[q]) for q in queries}
        for q in queries:
            note_gap(q, cov[q], results[q], state == "live")
        payload = {"semantic": state, "semantic_status": status_text, "today": recall_rank.today().isoformat(), "coverage": cov}
        if rerank:
            payload["rerank"] = {q: RERANK_INFO.get(q, {"applied": False}) if decisions[q]["on"] else {"applied": False} for q in queries}
        if behind:
            payload["not_indexed_yet"] = behind[:5]
        if deg:
            payload["degraded"] = deg
        zero = [q for q in queries if not results[q]]
        if zero:
            payload["empty_verdict"] = empty_verdict(zero, state)
        if batch:
            payload["batch"] = {q: _public(results[q]) for q in queries}
        else:
            payload.update(query=queries[0], results=_public(results[queries[0]]))
        print(json.dumps(payload, indent=2))
        return 0

    q = queries[0]
    res = results[q]
    rr_txt = ""
    warn = degraded_lines(deg)
    for line in warn:
        print(line)
    if decisions[q]["on"]:
        rr = RERANK_INFO.get(q, {})
        rr_txt = ("   (rerank: applied to the top %s, %s moved, %ss)" % (rr.get("n"), rr.get("moved"), rr.get("seconds"))
                  if rr.get("applied") else "   (rerank: requested but NOT applied: %s)" % rr.get("why", "unavailable"))
    print('recall: "%s"   (semantic: %s)%s\ntoday: %s\n' % (q, status_text, rr_txt, recall_rank.today().isoformat()))
    for i, r in enumerate(res, 1):
        print("%d. [%-16s] %s%s" % (i, "+".join(r["via"]), r["file"], _mark({"by": r["superseded_by"]}) if r.get("superseded") else ""))
        print("      " + recall_rank.meta_line(r))
        if r.get("heading") or r.get("line"):
            loc = ":%s" % r["line"] if r.get("line") else ""
            print("      @ %s%s%s" % (r["file"], loc, ("  (%s)" % r["heading"]) if r.get("heading") else ""))
        if r.get("chunk"):
            print("      > %s" % " ".join(r["chunk"].split())[:220])
        elif r["snippet"]:
            print("      > %s" % r["snippet"])
        if expand and r["links"]:
            print("      links:")
            for line in format_menu(r["link_menu"]):
                print("        %s" % line)
    if behind:
        print("\nNot fully in the search by meaning yet, newest first: %s. Open one that could hold the answer." % ", ".join(behind[:5]))
    cov = coverage(q, res)
    note_gap(q, cov, res, state == "live")
    if (not res) or cov.get("confidence") in ("none", "low"):
        if res:
            verdict, why = diagnose_empty(state)
        else:
            v = empty_verdict([q], state)
            verdict, why = v["verdict"], v["why"]
        if verdict == "no-usable-word":
            banner = "NO USABLE WORD -- nothing in this query can be looked up, so this is NOT evidence of absence"
        elif verdict == "empty":
            banner = "NO RESULTS -- search verified working, nothing matched" if not res else \
                "WEAK MATCH -- search verified working, but nothing scored well"
        else:
            banner = BANNERS[verdict]
        print("\n%s" % banner)
        for line in why:
            print("    %s" % line)
        if verdict == "empty":
            print("    Absence is a claim about the QUERY, not the world: try other phrasings before concluding it is not recorded.")
        elif verdict != "no-usable-word":
            print("    Do not tell the user 'nothing recorded'. Say the search is degraded and name the cause above.")
    if cov["gaps"] or cov.get("notes"):
        print("\n  confidence: %s" % cov["confidence"])
        for g in cov["gaps"]:
            print("      gap: %s" % g)
        for n in cov.get("notes", []):
            print("      note: %s" % n)
    if warn:
        print()
        for line in warn:
            print(line)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
