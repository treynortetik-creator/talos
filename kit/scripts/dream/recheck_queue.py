#!/usr/bin/env python3
"""dream/recheck_queue.py: looks again at the OPEN items already waiting in memory/dream/QUEUE.md. NO model. It only ever DROPS
items from the queue; it never writes a note.

An open `- [ ]` item leaves the queue (its text goes to memory/dream/QUEUE-cleared-<date>.md with the reason; its `dq:` key stays
in QUEUE.md so the same finding is not queued again) when:
  - its target note is now frozen (common.is_frozen: a status, or the configured folders and ages)         -> AUTO-REJECTED
  - a note it names is now confidential or archived (never brought up unasked: the item, with its quotes, leaves the queue)  -> AUTO-REJECTED
  - its target note, its quoted text, its `old:` text (when the item has one), or for a link item the note it was to
    be added to, is gone, or the link is already there                            -> AUTO-RESOLVED
  - it repeats an earlier open item with the same `dq:` key                       -> DEDUPED (the earlier one stays)
An item it cannot judge (a quote too short to check, a private or odd path) stays open. Ticked `[x]` items are never touched.
The item format is the one apply.py writes; this file only reads it.

  python3 scripts/dream/recheck_queue.py [--date YYYY-MM-DD] [--dry-run]       (apply.py runs it before it queues anything)
"""
import argparse
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import common as C  # noqa: E402
import verify_quotes as vq  # noqa: E402

ITEM_RE = re.compile(r"^- \[ \] \*\*([a-z\-]+)\*\* \(([^,)]+), ([0-9-]+)\)")
KEY_RE = re.compile(r"<!--\s*dq:([0-9a-f]+)\s*-->")
QUOTE_RE = re.compile(r'^  - quote ([AB]) \((.+?):[^:)]*\): "(.*)"\s*$')
OLD_RE = re.compile(r'^  - old: "(.*)"\s*$')
FROM_RE = re.compile(r"^  - from: \[\[([^\]]+)\]\](?: -> \[\[([^\]]+)\]\])?")
CLEARED_NOTE = "cleared-dedup-keys"
PRIVATE_WORDS = "now private"


def split_items(lines):
    """-> [(start, end)] line ranges of open items (end exclusive)."""
    out, i = [], 0
    while i < len(lines):
        if ITEM_RE.match(lines[i]):
            j = i + 1
            while j < len(lines) and lines[j].startswith("  "):
                j += 1
            out.append((i, j))
            i = j
        else:
            i += 1
    return out


def checkable(quote):
    """True when a quote is long enough to be checked against a note (a short one proves nothing, so it never drops or holds an item)."""
    segs = vq.segments(quote)
    return bool(segs) and sum(len(s) for s in segs) >= vq.MIN_Q and all(len(s) >= 8 for s in segs)


def check_item(block, slugs):
    """block = the item's lines. -> None (keep it open) or (verdict, reason)."""
    import apply as ap          # a late import: apply.py imports this file too
    typ = ITEM_RE.match(block[0]).group(1)
    quotes, old, frm, to = [], None, None, None
    for ln in block[1:]:
        m = QUOTE_RE.match(ln)
        if m:
            quotes.append((m.group(1), m.group(2), m.group(3)))
            continue
        m = OLD_RE.match(ln)
        if m:
            old = m.group(1)
            continue
        m = FROM_RE.match(ln)
        if m:
            frm, to = m.group(1), m.group(2)
    if typ == "link":
        paths = slugs.get(frm, [])
        if frm and not paths:
            return "AUTO-RESOLVED", "already fixed: the note the link was to go in no longer exists"
        if len(paths) != 1 or not to:
            return None
        if C.is_private_note(paths[0]):
            return "AUTO-REJECTED", "target is %s (confidential or archived)" % PRIVATE_WORDS
        text = C.readable_text(C.rel(paths[0]), wiki_only=True)
        if text is None:
            return None
        if C.is_frozen(C.rel(paths[0]), text):
            return "AUTO-REJECTED", "target is now frozen"
        if ap.has_link(text, to):
            return "AUTO-RESOLVED", "already fixed: the link now exists"
        return None
    for which, f, q in quotes:
        rel = f.replace(os.sep, "/")
        if rel.startswith(C.WIKI_REL + "/") and rel.endswith(".md") and not C.is_personal_path(os.path.join(C.ROOT, rel)) and C.is_private_note(rel):
            return "AUTO-REJECTED", "target is %s (confidential or archived)" % PRIVATE_WORDS
        if not C.allowed_input(rel):                         # private, odd or outside: never opened, the item stays
            return None
        text = C.readable_text(rel)
        if text is None:
            if os.path.exists(os.path.join(C.ROOT, rel)):
                return None
            return "AUTO-RESOLVED", "already fixed: the target note no longer exists"
        if which == "A" and C.is_frozen(rel, text):
            return "AUTO-REJECTED", "target is now frozen"
        if which == "A" and old and C.norm(old) and C.norm(old) not in C.norm(text):
            return "AUTO-RESOLVED", "already fixed: the `old` text is no longer in the target"
        if checkable(q) and not vq.find_quote(q, text)[0]:
            return "AUTO-RESOLVED", "already fixed: the quoted text is no longer in the target"
    return None


def recheck_text(qtext):
    """-> (new queue text, cleared [dicts]). A pure function: nothing is read from the queue file or written here."""
    lines = qtext.split("\n")
    slugs = C.wiki_slugs()
    drop, cleared, seen = set(), [], set()
    for s, e in split_items(lines):
        m = ITEM_RE.match(lines[s])
        k = KEY_RE.search(lines[s])
        key = k.group(1) if k else ""
        if key and key in seen:
            r = ("DEDUPED", "repeats an earlier open item (the earlier one is kept)")
        else:
            r = check_item(lines[s:e], slugs)
        if key:
            seen.add(key)
        if not r:
            continue
        text = "\n".join(lines[s:e])
        if PRIVATE_WORDS in r[1]:          # the log keeps no quote or claim from a note that is now confidential or archived
            text = "%s: (the note is now confidential or archived; the details are not kept)%s" % (m.group(0), "  <!-- dq:%s -->" % key if key else "")
        cleared.append({"run": m.group(3), "id": m.group(2), "type": m.group(1), "verdict": r[0], "reason": r[1],
                        "key": "" if r[0] == "DEDUPED" else key, "text": text})
        drop.update(range(s, e))
    if not cleared:
        return qtext, []
    kept = [ln for i, ln in enumerate(lines) if i not in drop]
    out = []
    for i, ln in enumerate(kept):        # a `## date` heading left with no item under it goes too
        if re.match(r"^## \d{4}-\d{2}-\d{2}\s*$", ln):
            nxt = next((x for x in kept[i + 1:] if x.strip()), "")
            if not nxt.startswith("- ["):
                continue
        out.append(ln)
    text = "\n".join(out)
    keys = [c["key"] for c in cleared if c["key"]]
    if keys:
        text = text.rstrip("\n") + "\n\n<!-- %s\n%s\n-->\n" % (CLEARED_NOTE, "\n".join("dq:" + k for k in keys))
    return text, cleared


def recheck_file(qpath, date, dry=False, lock=None):
    """Recheck the open items of one queue file. -> the cleared items. Writes only the queue file and the cleared log beside it.
    The queue lock is held across the whole recheck (`lock`: the caller's, already taken; none: this call takes its own). Right
    before the rewrite the queue is read again: when it is no longer the text this recheck started from (an editor or a sync client
    changed it meanwhile) nothing is written tonight, one line says so, and the same items are found again next night."""
    own = lock is None and not dry
    if own:
        lock = C.QueueLock(qpath)
        lock.take()
    try:
        return _recheck_locked(qpath, date, dry)
    finally:
        if own:
            lock.release()


def _recheck_locked(qpath, date, dry):
    qtext = C.read(qpath)
    if not qtext:
        return []
    new, cleared = recheck_text(qtext)
    if not cleared or dry:
        return cleared
    if C.read(qpath) != qtext:
        print("recheck_queue: QUEUE.md changed while the recheck ran, so it was not rewritten tonight (%d item(s) will be looked at again tomorrow)" % len(cleared))
        return []
    cp = os.path.join(os.path.dirname(qpath), "QUEUE-cleared-%s.md" % date)
    old = C.read(cp)
    rows = "\n".join("| %s | %s | %s | **%s** | %s | %s |" % (c["run"], c["id"], c["type"], c["verdict"], c["reason"], c["key"])
                     for c in cleared)
    body = ("\n\n" if old else "# Dream QUEUE cleared %s\n\n" % date) + \
        "## Cleared by recheck_queue (%s)\n\n| Run | Item | Type | Verdict | Reason | dq key |\n|---|---|---|---|---|---|\n%s\n" % (date, rows)
    body += "\n" + "\n".join(c["text"].replace("- [ ]", "- [x]", 1) for c in cleared) + "\n"
    C.write(cp, old + body)                  # the log first: an item is never dropped without its record
    if C.read(qpath) != qtext:               # once more, as the last step before the swap (an editor never takes the lock)
        print("recheck_queue: QUEUE.md changed while the recheck ran, so it was not rewritten tonight (%d item(s) will be looked at again tomorrow)" % len(cleared))
        return []
    C.write(qpath, new)
    return cleared


def main(argv=None):
    ap_ = argparse.ArgumentParser()
    ap_.add_argument("--date", default=None)
    ap_.add_argument("--dry-run", action="store_true")
    a = ap_.parse_args(argv)
    cleared = recheck_file(C.QUEUE, a.date or C.today(), a.dry_run)
    for c in cleared:
        print("%s%s %s %s %s: %s" % ("WOULD " if a.dry_run else "", c["verdict"], c["run"], c["id"], c["type"], c["reason"]))
    if not cleared:
        print("recheck_queue: nothing to clear")
    return 0


if __name__ == "__main__":
    sys.exit(main())
