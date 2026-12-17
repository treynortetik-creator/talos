#!/usr/bin/env python3
"""dream/verify_corrections.py: checks proposed prose corrections. NO LLM. A correction is one exact replacement in one wiki note:

  {id, target_path, old, new, evidence_quote, evidence_path, evidence_date, confidence: high|medium, reason}

A correction KEEPS HISTORY: `old` stays word for word inside `new` (the fix is added next to it, dated), and nothing `old` carried
(a date, a number, a [[link]], a URL) is lost. A date or number that is new in `new` has to be in the evidence. Every correction
that breaks a rule is dropped with its reason:
  - a required field is missing, or the confidence is not high or medium
  - the evidence quote is not verbatim in the evidence file (at most one "...", each piece 20+ characters, gap under 200)
  - the target is not a plain wiki note in an allowed target folder (never personal, `_` files, index, README, the archive, a link,
    a daily log), or it is frozen (see common.is_frozen)
  - the evidence is not in an allowed evidence folder, is personal, or its file name carries a different date than evidence_date
  - `old` is not in the target exactly once, `new` is already there, or the pair was applied or reverted by an earlier night
  - the edit touches the frontmatter, the timeline section, or the text after the timeline marker
  - `new` adds a URL or [[link]] the evidence quote does not carry, the timeline marker, a heading or `---` line, or more than
    `corrections.max_added` (400) characters
  - a field has the wrong type (old, new, the evidence and the file must be text)
  - it overlaps another correction on the same note, or repeats an id
  - it names a person from the optional private vault
Folders come from the settings file (common.dream_config); the defaults are the wiki for targets, the wiki and daily logs for evidence.
Writes corrections-verified.json, corrections-dropped.json and corrections-verify-summary.json in the run dir (the file apply.py
reads is only a convenience: apply.py checks every correction again, against the notes as they are then).

  python3 scripts/dream/verify_corrections.py [memory/dream/2026-10-28]
"""
import argparse
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import common as C  # noqa: E402
import verify_quotes as vq  # noqa: E402

REQUIRED = ("id", "target_path", "old", "new", "evidence_quote", "evidence_path", "evidence_date", "confidence", "reason")
DATE_RE = re.compile(r"\d{4}-\d{2}-\d{2}")
LINK_RE = re.compile(r"\[\[[^\]]+\]\]")
MDLINK_RE = re.compile(r"\]\(\s*<?([^)\s>]+)")                       # the target of a markdown link, whatever its scheme
URL_RE = re.compile(r"https?://[^\s)>\]]+")
NUM_RE = re.compile(r"[$€£]?[A-Za-z]*\d\w*(?:[.,]\d\w*)*%?")      # any token holding a digit: 404, $1.5M, Q4, 3.5%, v2
MIN_PIECE, MAX_GAP = 20, 200


def numbers(t):
    return {x.lower() for x in NUM_RE.findall(DATE_RE.sub(" ", t))}


def target_folders():
    f = C.dream_config()["corrections"]["target_folders"]
    return [x for x in (f or [C.WIKI_REL]) if x.rstrip("/") == C.WIKI_REL or x.startswith(C.WIKI_REL + "/")]   # never outside the wiki


def evidence_folders():
    f = C.dream_config()["corrections"]["evidence_folders"]
    return f or [C.WIKI_REL, "memory"]


def strict_quote(quote, text):
    """Verbatim (whitespace and quote style evened out). At most ONE "..."; each piece 20+ characters; the gap at most 200."""
    parts = re.split(r"\.\.\.|…", quote or "")
    segs = [C.norm(x) for x in parts]
    if len(parts) > 2 or any(len(x) < MIN_PIECE for x in segs):
        return False
    nt = C.norm(text)
    if len(segs) == 1:
        return segs[0] in nt
    i = nt.find(segs[0])
    while i >= 0:
        end = i + len(segs[0])
        j = nt.find(segs[1], end)
        if j >= 0 and j - end <= MAX_GAP:
            return True
        i = nt.find(segs[0], i + 1)
    return False


def resolve_target(p):
    """-> ((full path, relative path), "") or (None, why). Only a plain wiki note in an allowed target folder."""
    r = str(p or "").replace(os.sep, "/")
    if not r:
        return None, "no-target"
    if r.startswith("/") or ".." in r.split("/"):
        return None, "target-bad-path"
    if C.is_personal_path(os.path.join(C.ROOT, r)):
        return None, "target-personal"
    if not r.endswith(".md"):
        return None, "target-not-md"
    if not any(r.startswith(f.rstrip("/") + "/") for f in target_folders()):
        return None, "target-wrong-folder"
    if C.archived_status_only(r):
        return None, "target-frozen"          # `status: archived` is a frozen target, as it was before it also became private
    if not C.allowed_input(r):
        return None, "target-not-allowed"
    full = C.plain_note_path(r, target_folders())
    if not full:
        return None, "target-missing" if not os.path.lexists(os.path.join(C.ROOT, r)) else "target-symlink-or-odd"
    return (full, r), ""


def resolve_evidence(p):
    """-> ((full path, relative path), "") or (None, why). The quote rule's own resolver, then no `_` file, no archive, allowed folder."""
    res, why = vq.resolve(str(p or ""))
    if not res:
        return None, "evidence-" + why
    real, r = res
    if os.path.basename(r).startswith("_") or "_archive" in r.split("/"):
        return None, "evidence-not-allowed"
    if not any(r.startswith(f.rstrip("/") + "/") for f in evidence_folders()):
        return None, "evidence-wrong-folder"
    return res, ""


def frontmatter_end(s):
    m = re.match(r"---[ \t]*\n.*?\n---[ \t]*(\n|$)", s, re.S) if s.startswith("---") else None
    return m.end() if m else 0


def in_timeline(s, a, b):
    """True when [a, b) is inside a section whose heading starts with "Timeline" (any heading level; sub-headings belong to it),
    or covers such a heading."""
    stack = []
    for m in re.finditer(r"(?m)^(#{1,6})[ \t]+(.*?)[ \t]*$", s):
        level, tl = len(m.group(1)), m.group(2).strip().lower().startswith("timeline")
        if m.start() < a:
            while stack and stack[-1][0] >= level:
                stack.pop()
            stack.append((level, tl))
        elif m.start() < b and tl:
            return True
    return any(t for _, t in stack)


def lost(old, new, rx):
    return bool(set(rx.findall(old)) - set(rx.findall(new)))


HEADING_RE = re.compile(r"^[ \t]*#")
RULE_RE = re.compile(r"^[ \t]*---+[ \t]*$")


def added_text_problem(s, old, new, quote):
    """Why what `new` ADDS is not allowed, else "". Every URL and [[link]] it adds has to be in the evidence quote; it may not add the timeline
    marker, a heading line or a `---` line (those change what the note is); and it may add at most `corrections.max_added` characters."""
    if len(new) - len(old) > C.dream_config()["corrections"]["max_added"]:
        return "adds-too-much-text"
    for rx in (URL_RE, LINK_RE, MDLINK_RE):
        for x in set(rx.findall(new)) - set(rx.findall(old)):
            if C.norm(x) not in quote:
                return "adds-source-not-in-evidence"
    if C.TIMELINE_MARK in new and C.TIMELINE_MARK not in old:
        return "adds-timeline-marker"
    before = {}
    for ln in s.split("\n"):
        before[ln] = before.get(ln, 0) + 1
    for ln in s.replace(old, new, 1).split("\n"):
        if before.get(ln, 0) > 0:
            before[ln] -= 1
        elif HEADING_RE.match(ln):
            return "adds-heading"
        elif RULE_RE.match(ln):
            return "adds-rule-line"
    return ""


def verify_one(c, nf, earlier=frozenset()):
    """-> (the correction with its resolved paths and line, "") or (None, reason). Reads the note as it is now."""
    if not isinstance(c, dict):
        return None, "not-an-object"
    for k in REQUIRED:
        if not str(c.get(k, "")).strip():
            return None, "missing-%s" % k
    for k in ("target_path", "old", "new", "evidence_quote", "evidence_path", "evidence_date", "confidence"):
        if not isinstance(c[k], str):             # a number or list here would only fail later, half way through an edit
            return None, "bad-type-%s" % k
    if c["confidence"] not in ("high", "medium"):
        return None, "bad-confidence"
    edate = str(c["evidence_date"]).strip()
    if not DATE_RE.fullmatch(edate):
        return None, "bad-evidence_date"
    old, new = str(c["old"]).replace("\r\n", "\n"), str(c["new"]).replace("\r\n", "\n")
    if "\r" in new or "\r" in old:          # a lone CR is a line break to most editors: it could slip in a heading or rule line
        return None, "bare-carriage-return"
    if old == new:
        return None, "no-change"
    if nf.hits(" ".join(str(c.get(k, "")) for k in ("old", "new", "evidence_quote", "reason"))):
        return None, "personal-name"
    t, why = resolve_target(c["target_path"])
    if not t:
        return None, why
    ev, why = resolve_evidence(c["evidence_path"])
    if not ev:
        return None, why
    m = DATE_RE.search(os.path.basename(ev[1]))
    if m and m.group(0) != edate:
        return None, "evidence-date-mismatch"
    if not strict_quote(c["evidence_quote"], C.read(ev[0])):
        return None, "evidence-quote-not-verbatim"
    quote = C.norm(c["evidence_quote"])
    if quote in C.norm(old):
        return None, "evidence-is-the-old-text"
    raw = C.read_exact(t[0])
    if raw is None:
        return None, "target-unreadable"
    if C.is_frozen(t[1], raw):
        return None, "target-frozen"
    s = raw.replace("\r\n", "\n")
    n = s.count(old)
    if n == 0:
        return None, "old-not-found"
    if n > 1:
        return None, "old-not-unique"
    if new in s:
        return None, "new-already-present"
    if C.same_correction(C.corr_key(t[1], old), earlier):
        return None, "already-applied-earlier-run"
    a = s.index(old)
    b = a + len(old)
    if a < frontmatter_end(s) or new.lstrip().startswith("---"):
        return None, "touches-frontmatter"
    mark = s.find(C.TIMELINE_MARK)
    if (mark >= 0 and b > mark) or in_timeline(s, a, b):
        return None, "touches-timeline"
    if lost(old, new, DATE_RE):
        return None, "removes-date"
    if lost(old, new, LINK_RE) or lost(old, new, URL_RE):
        return None, "removes-source"
    if numbers(old) - numbers(new):
        return None, "removes-number"
    if old not in new:
        return None, "history-not-kept"
    why = added_text_problem(s, old, new, quote)
    if why:
        return None, why
    # the evidence's own file name may carry the date that justifies a new date
    qdates = set(DATE_RE.findall(quote)) | ({edate} if m else set())
    if (set(DATE_RE.findall(new)) - set(DATE_RE.findall(old))) - qdates:
        return None, "new-date-not-in-evidence"
    if (numbers(new) - numbers(old)) - numbers(quote):
        return None, "new-number-not-in-evidence"
    out = dict(c)
    out["target_path"], out["evidence_path"] = t[1], ev[1]
    out["line"] = s.count("\n", 0, a) + 1
    return out, ""


def verify_all(items, earlier=frozenset()):
    """-> (kept, dropped [{id, drop_reason, target_path}]). Also drops a repeated id and any correction whose `old` overlaps another
    kept one on the same note (each was unique alone; this keeps the order of edits from mattering)."""
    nf = C.NameFilter()
    ok, dropped, seen = [], [], set()
    for i, c in enumerate(items if isinstance(items, list) else []):
        cid = str(c.get("id") or "c-%04d" % (i + 1)) if isinstance(c, dict) else "c-%04d" % (i + 1)
        try:
            res, why = verify_one(c, nf, earlier)
        except Exception as e:                 # one malformed proposal never stops the rest
            res, why = None, "check-error-%s" % type(e).__name__
        if res is not None and cid in seen:
            res, why = None, "duplicate-id"
        if res is None:
            dropped.append({"id": cid, "drop_reason": why, "target_path": c.get("target_path") if isinstance(c, dict) else None})
            continue
        seen.add(cid)
        ok.append(res)
    keep, spans = [], {}
    for c in ok:
        s = (C.read_exact(os.path.join(C.ROOT, c["target_path"])) or "").replace("\r\n", "\n")
        a = s.find(str(c["old"]).replace("\r\n", "\n"))
        b = a + len(str(c["old"]).replace("\r\n", "\n"))
        if any(a < y and x < b for x, y in spans.get(c["target_path"], [])):
            dropped.append({"id": c["id"], "drop_reason": "overlaps-another-correction", "target_path": c["target_path"]})
            continue
        spans.setdefault(c["target_path"], []).append((a, b))
        keep.append(c)
    return keep, dropped


def load_items(run):
    d = C.jload(os.path.join(run, "corrections.json"), [])
    return d.get("corrections", []) if isinstance(d, dict) else d


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("run_dir", nargs="?", default=None)
    a = ap.parse_args(argv)
    run = os.path.abspath(a.run_dir) if a.run_dir else C.run_dir()
    items = load_items(run)
    keep, dropped = verify_all(items, C.earlier_corrections(run))
    C.jdump(keep, os.path.join(run, "corrections-verified.json"))
    C.jdump(dropped, os.path.join(run, "corrections-dropped.json"))
    n = len(items) if isinstance(items, list) else 0
    C.jdump({"total": n, "verified": len(keep), "dropped": len(dropped)}, os.path.join(run, "corrections-verify-summary.json"))
    print("verify_corrections: %d verified, %d dropped of %d" % (len(keep), len(dropped), n))
    return 0


if __name__ == "__main__":
    sys.exit(main())
