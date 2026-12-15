#!/usr/bin/env python3
"""dream/stale_check.py: the wiki notes past their own `stale_after:` date, listed with their `verified:` date when they have
one. NO model, and it only reads. collect.py puts the list in shard 01, so the night run sees it before it reasons about anything.

The rule is wiki-lint's: this file loads wiki-lint.py from the release it sits in and uses its frontmatter pattern, its `stale_after` pattern, its
strict date parser and its stub rule, so the lint report and this list can never disagree. "Today" is the local date;
TALOS_RECALL_TODAY=YYYY-MM-DD fixes it (the same switch memory search uses), for tests and replays.

A private or personal note, an example, a `_` file or an index is never opened (common.readable_text).
Standard library only, Python 3.9.
"""
import datetime
import importlib.util
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import common as C  # noqa: E402

VERIFIED_RE = re.compile(r"^verified:\s*(\d{4}-\d{2}-\d{2})\s*$", re.M)


def today():
    raw = os.environ.get("TALOS_RECALL_TODAY", "").strip()
    try:
        return datetime.date.fromisoformat(raw) if re.match(r"^\d{4}-\d{2}-\d{2}$", raw) else datetime.date.today()
    except ValueError:
        return datetime.date.today()


def _lint():
    path = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "wiki-lint.py")   # the release, not the data folder
    spec = importlib.util.spec_from_file_location("wiki_lint_rules", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def stale_notes(now=None, limit=40):
    """-> [{path, slug, stale_after, days_over, verified}] for wiki notes whose declared stale_after is before `now`, longest
    overdue first (at most `limit`). Raises when wiki-lint.py is missing: the caller records that and goes on without a list."""
    lint = _lint()
    now = now or today()
    rows = []
    for root, dirs, files in os.walk(C.WIKI):
        dirs[:] = sorted(d for d in dirs if not d.startswith("."))
        for fn in sorted(files):
            if not fn.endswith(".md"):
                continue
            rel = C.rel(os.path.join(root, fn))
            text = C.readable_text(rel, wiki_only=True)
            if text is None:
                continue
            m = lint.FM_RE.match(text.lstrip("﻿"))
            if not m or lint.STUB_RE.search(text):
                continue
            decl = lint.STALE_AFTER_RE.search(m.group(1))
            if not decl:
                continue
            try:
                over = (now - lint._iso_date(decl.group(1))).days
            except ValueError:
                continue
            if over > 0:
                v = VERIFIED_RE.search(m.group(1))
                rows.append({"path": rel, "slug": fn[:-3], "stale_after": decl.group(1), "days_over": over,
                             "verified": v.group(1) if v else None})
    rows.sort(key=lambda r: (-r["days_over"], r["path"]))
    return rows[:limit] if limit else rows


def main(argv=None):
    try:
        rows = stale_notes(limit=0)
    except Exception as e:
        print("stale_check: %s: %s" % (type(e).__name__, str(e)[:120]))
        return 1
    for r in rows:
        print("%s: %dd past stale_after %s%s" % (r["path"], r["days_over"], r["stale_after"],
                                                 ", verified " + r["verified"] if r["verified"] else ", no verified date"))
    print("%d note%s past stale_after" % (len(rows), "" if len(rows) == 1 else "s"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
