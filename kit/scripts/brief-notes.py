#!/usr/bin/env python3
"""brief-notes.py: the wiki notes the morning brief may read, with every confidential or archived note already left out.

    python3 scripts/brief-notes.py [--wiki DIR] [--max N]        (the brief runs it through scripts/talos-py.sh)
    python3 scripts/brief-notes.py --name TEXT                   does a readable note match this name? prints its line(s)

The brief is delivered to the owner unasked, so it must not bring up a note marked `confidential:` or `archived:` (any truthy
value, `status: superseded|archived`, or a note whose frontmatter cannot be judged: hooks/_talos_noteprivacy.py, loaded through
scripts/_notepriv.py). This script is the brief's only door into the wiki: one line per note it may read, and nothing else about
the notes it may not. A private note is not named, not counted and not hinted at: the answer for "is there a note about X" is the
same whether the note is missing or private. Anything the wiki's own `_index.md` lists is NOT safe by that route, because the
index names every note, which is why the brief reads this list in its place.

A line is `path | title | type | aliases`, entity notes (people, orgs, projects, partners, accounts) first, then the most recently
changed, at most --max lines (default 5000: a list that cuts a real note off makes the brief file a duplicate stub).
--name (for the owner and other tools; a restricted job may run only exact commands, so the brief searches the full list instead) matches a title, a file name or an alias (any letter case, spaces and dashes alike) among the readable notes only, so a private
note answers exactly like a note that does not exist.
When the privacy rule's module is missing nothing can be judged: the script says so on stderr AND as the first line of its output, and
exits 3 (a quiet "0 listed" would pass for an empty wiki). A personal/ folder, `_` files, README, index files, examples and hidden files are never
listed. Read-only; Python 3.9, standard library only.
"""
import argparse
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
try:
    import _notepriv as NPV
except ImportError:           # a lone copy with no helper beside it: nothing can be judged, so nothing is listed
    NPV = None

ENTITY_TYPES = {"person", "org", "project", "partner", "vendor", "account", "competitor", "team", "system"}
SKIP_NAMES = {"index.md", "readme.md", "claude.md", "contributing.md"}
SKIP_DIRS = {"examples", "personal", "_archive", "node_modules"}


def agent_and_wiki(explicit):
    """(agent folder, wiki folder). --wiki names the wiki; the agent folder is then the one above it."""
    if explicit:
        wiki = os.path.abspath(explicit)
        return os.path.dirname(wiki), wiki
    try:
        from _agent_root import agent_root
        root = agent_root(__file__, 1)
    except Exception:
        root = os.path.dirname(HERE)
    try:
        from _talos_layout import paths
        return root, paths(root)["wiki"]
    except Exception:
        return root, os.path.join(root, "wiki")


def clean(s, n=80):
    """One short printable line: control characters and the list separator are removed, so a title cannot add lines or columns."""
    s = re.sub(r"[\x00-\x1f\x7f|]+", " ", str(s or ""))
    return re.sub(r"\s+", " ", s).strip()[:n]


def field(fm, key):
    m = re.search(r"(?mi)^%s[ \t]*:[ \t]*(.*?)[ \t\r]*$" % re.escape(key), fm)
    return m.group(1).strip().strip("\"'") if m else ""


def aliases(fm):
    raw = field(fm, "aliases")
    if raw.startswith("["):
        return [a.strip().strip("\"'") for a in raw.strip("[]").split(",") if a.strip()]
    if raw:
        return [raw]
    m = re.search(r"(?mi)^aliases[ \t]*:[ \t]*\r?\n((?:[ \t]*-[ \t]+.*\r?\n?)+)", fm)
    return [re.sub(r"^[ \t]*-[ \t]+", "", ln).strip().strip("\"'") for ln in m.group(1).splitlines()] if m else []


def listed(root, wiki):
    """[(sort key, line)] for each note the brief may read; paths are relative to the agent folder `root`."""
    rows = []
    for dp, dn, fns in os.walk(wiki):
        dn[:] = sorted(d for d in dn if not d.startswith(".") and d.lower() not in SKIP_DIRS)
        for fn in sorted(fns):
            if not fn.endswith(".md") or fn.startswith((".", "_")) or fn.lower() in SKIP_NAMES:
                continue
            full = os.path.join(dp, fn)
            if os.path.islink(full) or not os.path.isfile(full):
                continue
            if NPV is None or NPV.is_private_file(full):
                continue
            try:
                with open(full, "rb") as fh:
                    head = fh.read(65536)
                fm, _body = NPV.splitter(NPV.module().decode(head))
                mtime = os.path.getmtime(full)
            except (OSError, AttributeError):
                continue
            typ = field(fm, "type").lower()
            title = field(fm, "title") or fn[:-3]
            rel = os.path.relpath(full, root).replace(os.sep, "/")
            line = "%s | %s | %s | %s" % (rel, clean(title), clean(typ, 20), clean(", ".join(aliases(fm)), 120))
            hay = " ".join([fn[:-3], title] + aliases(fm)).lower().replace("-", " ").replace("_", " ")
            rows.append(((0 if typ in ENTITY_TYPES else 1, -mtime, rel), line, hay))
    rows.sort(key=lambda r: r[0])
    return rows


def main(argv=None):
    ap = argparse.ArgumentParser(description="List the wiki notes the morning brief may read (private ones left out).")
    ap.add_argument("--wiki", default=None)
    ap.add_argument("--max", type=int, default=5000)
    ap.add_argument("--name", default=None, help="print the readable note(s) matching this title, file name or alias")
    a = ap.parse_args(argv)
    if NPV is None or NPV.rule_missing():
        line = "talos: note-privacy rule missing (hooks/_talos_noteprivacy.py); private-note filtering failed closed; reinstall the kit"
        print(line, file=sys.stderr)
        print(line)
        return 3
    root, wiki = agent_and_wiki(a.wiki)
    if not os.path.isdir(wiki):
        print("brief-notes: no wiki folder here (%s): write a wiki-only brief without notes" % os.path.basename(wiki))
        return 0
    rows = listed(root, wiki)
    if a.name is not None:
        needle = re.sub(r"[\s_-]+", " ", a.name).strip().lower()
        hits = [r for r in rows if needle and needle in r[2]]
        if not hits:
            print("No readable note matches that name.")
            return 0
        print("path | title | type | aliases")
        for _k, line, _h in hits[:20]:
            print(line)
        return 0
    shown = rows[:max(a.max, 0)]
    print("Wiki notes the brief may read (%d listed). A note that is not on this list is not for the brief: do not open it, name it or quote it." % len(shown))
    print("path | title | type | aliases")
    for _k, line, _h in shown:
        print(line)
    if len(rows) > len(shown):
        print("(%d more readable notes are not listed here; look one up by name with --name)" % (len(rows) - len(shown)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
