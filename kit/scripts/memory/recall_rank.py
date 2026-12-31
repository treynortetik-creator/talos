"""recall_rank.py: the ranking and confidence rules behind scripts/recall.py. Standard library only (python 3.9).

  dating       event_time(): a note is dated by what it is ABOUT, never by when the file was last touched, in this order:
               1. a daily-log file name (YYYY-MM-DD.md)      basis "daily-filename"
               2. a date inside the file name                basis "filename"
               3. the later of `verified:` and `updated:`, else `created:`   basis "frontmatter"
               4. the file's modification time               basis "mtime"   (last resort: a bulk copy or sync touches many files at once)
               A future date in the file name (2) is a deadline and is skipped; any other date after today counts as today;
               an impossible date (month 13) is skipped.
  recency      recency_factor(): the nudge for a recent note is up to +15%, and it halves every RECALL_HALFLIFE_DAYS (90).
               RECALL_RECENCY=legacy brings back the older rule (file mtime, fading linearly to nothing at 180 days).
  keywords     keyword_shares(): the share of the query's idf weight a note holds. The keyword arm's rank for a note counts in
               full at RECALL_KW_SHARE_FULL (0.5) or more and in proportion below it; 0 switches this off. Rank-only fusion would
               let a note that shares one common word with the query outrank a note that holds the query's rare word.
  confidence   coverage(): what came back, described and never reordered. A top note that holds under 70% of the query's words
               AND a semantic top chunk score under 0.70 is `low` with a "likely not recorded" note (never in keyword-only search, which
               has no score) (RECALL_ABSTAIN_COVERAGE,
               RECALL_ABSTAIN_SCORE; coverage 0 switches it off); a top score under 0.55 is weak (RECALL_WEAK_SCORE). Each arm
               that contributed nothing says so on its own line.

TALOS_RECALL_TODAY=YYYY-MM-DD fixes "today" (tests and replays); otherwise it is the local date.
"""
import datetime
import math
import os
import re
import sys
import time
import unicodedata
from collections import defaultdict

DAILY_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})\.md$")
NAME_RE = re.compile(r"(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)")
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
try:
    from _notepriv import front_of, name_key  # noqa: E402
except ImportError:       # a lone copy of this file: the same shapes, by pattern (ranking must keep working)
    def name_key(text):
        return re.sub(r"[\s_–—-]+", "-", os.path.basename(text).casefold().removesuffix(".md"))

    def front_of(text):
        m = re.match(r"^\ufeff?(?:[ \t]*\r?\n)*---[ \t]*\r?\n(.*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)", text or "", re.S)
        return m.group(1) if m else ""
_CACHE = {}          # path -> (date, basis)
SHARE = {}           # query -> {path: share of the query's idf weight}, filled by the keyword arm


def _num(name, default, lo=0.0, hi=None, lo_open=False):
    """A float from the environment, or the default when it is unset, not a number, or out of range."""
    try:
        v = float(os.environ.get(name, ""))
    except ValueError:
        return default
    if v != v or v in (float("inf"), float("-inf")) or v < lo or (lo_open and v == lo) or (hi is not None and v > hi):
        return default
    return v


def today():
    """The date every age is counted from: TALOS_RECALL_TODAY when it is a real YYYY-MM-DD, else the local date."""
    raw = os.environ.get("TALOS_RECALL_TODAY", "").strip()
    try:
        return datetime.date.fromisoformat(raw) if re.match(r"^\d{4}-\d{2}-\d{2}$", raw) else datetime.date.today()
    except ValueError:
        return datetime.date.today()


def _date(y, m, d, now):
    try:
        return min(datetime.date(int(y), int(m), int(d)), now)
    except ValueError:
        return None


def event_time(path, text, now=None):
    """-> (date, basis). basis: daily-filename | filename | frontmatter | mtime | none (nothing readable: date is None)."""
    now = now or today()
    key = (path, now)
    if key in _CACHE:
        return _CACHE[key]
    base, out = os.path.basename(path), None
    m = DAILY_RE.match(base)
    d = _date(*m.groups(), now) if m else None
    if d:
        out = (d, "daily-filename")
    if out is None:
        m = NAME_RE.search(base)
        d = _date(*m.groups(), datetime.date.max) if m else None
        if d and d <= now:  # a future date in a name is a deadline, not when the note was written: fall through
            out = (d, "filename")
    if out is None:
        fm = front_of(text[:4000])
        for fields in (("verified|updated", "created") if fm else ()):
            found = re.findall(r"(?m)^(?:%s):[ \t]*[\"']?(\d{4})-(\d{2})-(\d{2})" % fields, fm)
            days = [d for d in (_date(*m, now) for m in found) if d]
            if days:
                out = (max(days), "frontmatter")
                break
    if out is None:
        try:
            out = (min(datetime.date.fromtimestamp(os.path.getmtime(path)), now), "mtime")
        except (OSError, ValueError, OverflowError):
            out = (None, "none")
    _CACHE[key] = out
    return out


def fold(s):
    """The one spelling both sides of a keyword match use: casefolded, accents on Latin letters dropped (Zoë = zoe), composed
    again so a decomposed file reads like a composed query. Marks on other scripts (й, が, Hindi vowels) are kept."""
    if s.isascii():
        return s.lower()
    d = unicodedata.normalize("NFD", s.casefold())
    return unicodedata.normalize("NFC", re.sub("(?<=[\\x00-\\u024f])[\\u0300-\\u036f]+", "", d))


def words(s):
    """The folded words of `s`: runs of letters, digits, combining marks and inner hyphens, in any script."""
    kept = "".join(c if c == "-" or unicodedata.category(c)[0] in "LNM" else " " for c in fold(s))
    return [w for w in (x.strip("-") for x in kept.split()) if w]


# Chinese, Japanese and Korean are written without spaces, so a two-character word there matches inside a longer run.
_NO_SPACES = re.compile("[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]")


def is_short(word):
    """True for a word of one or two characters outside Chinese, Japanese and Korean (HR, QA, Q3). A note may well spell it out
    or leave it out, so its absence is listed but is never a reason to call a note a poor match."""
    return len(word) <= 2 and not _NO_SPACES.search(word)


def _in_word(c):
    return unicodedata.category(c)[0] in "LNM"


def variants(word):
    """Regular English singular/plural alternatives. Only count these as whole words."""
    if not re.fullmatch("[a-z]{3,}", word):
        return []
    if re.search("[^aeiou]ies$", word):
        return [word[:-3] + "y", word[:-1]]
    if re.search("(ch|sh|[sxz])es$", word):
        return [word[:-2], word[:-1]]
    if word.endswith("s") and not word.endswith(("ss", "us", "is")):
        return [word[:-1]]
    if re.search("[^aeiou]y$", word):
        return [word[:-1] + "ies"]
    return [word + ("es" if word.endswith(("ch", "sh", "s", "x", "z")) else "s")]


def whole_at(word, low):
    """Keep short numbers out of dates, even though a dash normally ends a word."""
    i = low.find(word)
    while i >= 0:
        before, after = low[max(0, i - 2):i], low[i + len(word):i + len(word) + 2]
        dated = is_short(word) and word.isdigit() and (re.match(r"\d-", before) or re.match(r"-\d", after))
        if not dated and not (before and _in_word(before[-1])) and not (after and _in_word(after[0])):
            return i
        i = low.find(word, i + 1)
    return -1


def match(word, low):
    """(quality, position). A part of a longer word still counts, but least; in a script without spaces it is the word itself."""
    at = whole_at(word, low)
    if at >= 0:
        return 3, at
    for v in variants(word):
        at = whole_at(v, low)
        if at >= 0:
            return 2, at
    at = -1 if is_short(word) else low.find(word)
    return (0 if at < 0 else 3 if _NO_SPACES.search(word) else 1), at


def holds(word, low):
    return match(word, low)[0] > 0


def title_of(low):
    m = re.search(r"^title:[ \t]*(.+)$", low, re.M)
    return m.group(1).strip("\"' ") if m else ""


def status(text):
    """Labels for direct searches only. An archived note remains a result."""
    fm = front_of(text[:65536])
    out = {}
    if re.search(r"""(?im)^(?:status:[ \t]*["']?archived?|archived?:[ \t]*["']?(?:true|1|yes|on))\b""", fm):
        out["archived"] = True
    for field, value in re.findall(r"""(?m)^(verified|stale_after):[ \t]*["']?(\d{4}-\d\d-\d\d)""", fm):
        try:
            d = datetime.date.fromisoformat(value)
        except ValueError:
            continue
        if field == "verified":
            out[field] = value
        elif d < today():
            out["stale"] = True
    return out


def origin(rel):
    """Where a note lives, from its folder alone: transcript | wiki | memory | learnings | notes."""
    parts = [p.lower() for p in rel.replace("\\", "/").split("/")]
    if "transcripts" in parts[:-1]:
        return "transcript"
    if parts[0] == "wiki" or parts[:2] == ["memory", "wiki"]:
        return "wiki"
    return {"memory": "memory", ".learnings": "learnings"}.get(parts[0], "notes")


def age_days(d, now=None):
    return 365.0 if d is None else float(max(0, ((now or today()) - d).days))


def recency_factor(days):
    """1.15 for a note dated today, halving the extra every RECALL_HALFLIFE_DAYS (default 90)."""
    half = _num("RECALL_HALFLIFE_DAYS", 90.0, lo_open=True)
    return 1.0 + 0.15 * 0.5 ** (days / half)


def recency(path, text):
    """-> the score multiplier for one note."""
    d, _ = event_time(path, text)
    if os.environ.get("RECALL_RECENCY", "").strip().lower() == "legacy":
        try:
            days = max(0.0, (time.time() - os.path.getmtime(path)) / 86400.0)
        except OSError:
            days = 180.0
        return 1.0 + 0.15 * max(0.0, 1.0 - days / 180.0)
    return recency_factor(age_days(d))


def keyword_shares(words, held, n_docs):
    """{path: share of the query's idf weight the note holds}. held = {word: set of paths containing it}. idf for a word in
    df of n notes is ln(1 + (n - df + .5) / (df + .5)). A word found nowhere still counts in the total, so a query with an
    unmatched word lowers every note's share, unless it is short (is_short). A repeated query word counts once."""
    uniq = [w for w in dict.fromkeys(words) if held.get(w) or not is_short(w)]
    n = max(n_docs, max((len(held.get(w, ())) for w in uniq), default=0), 1)
    idf = dict((w, math.log(1 + (n - len(held.get(w, ())) + 0.5) / (len(held.get(w, ())) + 0.5))) for w in uniq)
    total, got = sum(idf.values()), defaultdict(float)
    for w in uniq:
        for f in held.get(w, ()):
            got[f] += idf[w]
    return dict((f, v / total) for f, v in got.items()) if total > 0 else {}


def share_scale(query):
    """{path: factor on that note's keyword-arm rank score}, or {} when RECALL_KW_SHARE_FULL=0."""
    full = _num("RECALL_KW_SHARE_FULL", 0.5)
    return dict((f, min(1.0, v / full)) for f, v in SHARE.get(query, {}).items()) if full else {}


def meta_line(row):
    flags = "".join("[%s] " % key.upper() for key in ("archived", "stale") if row.get(key))
    date = "verified: " + row["verified"] if row.get("verified") else "date: %s (%s)" % (
        row.get("event_date") or "unknown", row.get("date_basis") or "none")
    return flags + date + " | origin: " + (row.get("origin") or "notes")


def term_coverage(qterms, text):
    low = fold(text)
    return sum(holds(t, low) for t in qterms) / float(len(qterms)) if qterms and low else None


def coverage(qterms, results, text_of, root, now=None):
    """Describes what came back (never reorders it): corroboration drives confidence, and a top note that holds little of
    the query while scoring weakly is reported as likely not recorded."""
    if not results and not qterms:
        return {"confidence": "none", "unmatched_terms": [],
                "gaps": ["No word in the query could be looked up, so this says nothing about what is recorded."]}
    if not results:
        return {"confidence": "none", "unmatched_terms": sorted(qterms),
                "gaps": ["Nothing matched. Absence here is a claim about the query and the index, NOT about the "
                         "world: re-query before concluding it is not recorded."]}
    covered = set()
    for r in results:
        blob = " ".join(str(r.get(x) or "") for x in ("file", "heading", "chunk", "snippet"))
        if r.get("corrected"):  # the corrected sentence need not repeat the subject of the original
            blob += "\n" + text_of(os.path.join(root, r.get("_real", r["file"])))
        blob = fold(blob)
        covered |= set(t for t in qterms if holds(t, blob))
    missing = sorted(qterms - covered)
    # corroborated = found by BOTH search arms; "rerank" only reorders, so it is never a second arm
    both = sum(1 for r in results if set(("lexical", "semantic")) <= set(r.get("via") or []))
    sem_backed = sum(1 for r in results if "semantic" in (r.get("via") or []))
    gaps, notes, top = [], [], results[0]
    full = set(t for t in qterms if not is_short(t))      # a short word can make a match better, never worse
    if missing and len(missing) > len(qterms) * 0.6 and (not full or len(full - covered) > len(full) * 0.6):
        gaps.append("Most query terms appear nowhere in the results (%s): the match is fuzzy, so confirm it answers "
                    "the question." % ", ".join(missing[:6]))
    if sem_backed == 0:
        gaps.append("Semantic search contributed nothing; this is a keyword match only.")
    if both == 0:
        gaps.append("No result was found by BOTH arms; single-arm hits are weaker evidence.")
    score = top.get("chunk_score")
    if score is not None and score < _num("RECALL_WEAK_SCORE", 0.55):
        gaps.append("Weak top score (%.2f): treat as a lead, not an answer." % score)
    now = now or today()
    old = []
    for r in results[:3]:
        try:
            if (now - datetime.date.fromisoformat(r["event_date"])).days > 90:
                old.append(r["file"])
        except (KeyError, TypeError, ValueError):
            pass
    if old:
        notes.append("Top hits older than 90 days: " + ", ".join(old))
    conf = "high" if both >= 2 else ("low" if both == 0 else "medium")
    top_text = os.path.basename(top["file"]) + "\n" + text_of(os.path.join(root, top.get("_real", top["file"])))
    top_cov, full_cov = term_coverage(qterms, top_text), term_coverage(full, top_text)
    # Only with a real semantic score: keyword-only, coverage alone would call an answerable question whose words differ
    # from the note "not recorded" (it stays low through the keyword-only gap instead).
    # A query of short words alone (full_cov is None) never abstains: HR may be written "human resources".
    abstain = (score is not None and full_cov is not None and max(top_cov, full_cov) < _num("RECALL_ABSTAIN_COVERAGE", 0.70)
               and score < _num("RECALL_ABSTAIN_SCORE", 0.70))
    if abstain:
        conf = "low"
        gaps.append("Top note holds only %.0f%% of the query's terms and scored weakly (%.2f): likely NOT recorded. Say so "
                    "rather than answer from the nearest neighbor." % (top_cov * 100, score))
    return {"confidence": conf, "gaps": gaps, "notes": notes, "unmatched_terms": missing, "corroborated_hits": both,
            "semantic_hits": sem_backed, "top_term_coverage": top_cov, "likely_not_recorded": abstain}
