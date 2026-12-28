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
changed. A note with many aliases takes several lines. Nothing is cut off (a note, or an alias, that the brief cannot see makes it
file a duplicate stub), unless --max N asks for the first N notes only.
Claude Code cuts a long Bash result (about 30,000 characters) in the middle, so a list over INLINE_BYTES is not printed: it is
written to <agent folder>/.index/brief-notes.txt, and what is printed names that file and the offset and limit of each page to Read.
The file holds only what a short list would print, is readable by the owner alone, and is written again or removed on every run, so
a note made private since the last run does not stay in it. When it cannot be written the first line says NOT COMPLETE.
--name (for the owner and other tools; a restricted job may run only exact commands, so the brief searches the full list instead) matches a title, a file name or an alias (any letter case, spaces and dashes alike) among the readable notes only, so a private
note answers exactly like a note that does not exist.
When the privacy rule's module is missing nothing can be judged: the script says so on stderr AND as the first line of its output, and
exits 3 (a quiet "0 listed" would pass for an empty wiki). A personal/ folder, `_` files, README, index files, examples and hidden files are never
listed. It changes no note: that one list file is all it writes. Python 3.9, standard library only.
"""
import argparse
import datetime
import json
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
LIST_FILE = (".index", "brief-notes.txt")      # .index/ is derived data: never committed, never searched as notes
INLINE_BYTES = 24000        # printed whole up to this size: safely under the 30,000 characters Claude Code keeps of a Bash result
PAGE_BYTES = 24000          # one page of the file: under the Read tool's 25,000 tokens, even at a token a byte
COLUMNS = "path | title | type | aliases"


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


def alias_cells(names, width=300):
    """The aliases, comma-separated, in as many cells of about `width` characters as they need (one empty cell for none)."""
    cells = [""]
    for name in filter(None, (clean(n, width) for n in names)):
        if cells[-1] and len(cells[-1]) + 2 + len(name) > width:
            cells.append("")
        cells[-1] += (", " if cells[-1] else "") + name
    return cells


def listed(root, wiki):
    """[(sort key, line(s), text --name searches)] for each note the brief may read; paths are relative to the agent folder `root`."""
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
            line = "\n".join("%s | %s | %s | %s" % (rel, clean(title, 300), clean(typ, 20), cell) for cell in alias_cells(aliases(fm)))
            hay = " ".join([fn[:-3], title] + aliases(fm)).lower().replace("-", " ").replace("_", " ")
            rows.append(((0 if typ in ENTITY_TYPES else 1, -mtime, rel), line, hay))
    rows.sort(key=lambda r: r[0])
    return rows


def size(line):
    return len(line.encode("utf-8", "surrogateescape")) + 1


def list_path(root):
    """Where the long list goes, or None when .index leads out of the agent folder (nothing is written or removed there)."""
    folder = os.path.join(root, LIST_FILE[0])
    if os.path.realpath(folder) != os.path.join(os.path.realpath(root), LIST_FILE[0]):
        return None
    return os.path.join(folder, LIST_FILE[1])


def remove_list(root):
    path = list_path(root)
    if path:
        try:
            os.unlink(path)
        except OSError:           # usually: there is none
            pass


def write_list(root, lines):
    """Write the lines for the brief to read in pages. The file's path, or None when it could not be written."""
    path = list_path(root)
    if path is None:
        return None
    tmp = "%s.%d.tmp" % (path, os.getpid())
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            with os.fdopen(fd, "w", encoding="utf-8", errors="surrogateescape", newline="\n") as fh:
                fh.write("\n".join(lines) + "\n")
            os.replace(tmp, path)
        except OSError:
            os.unlink(tmp)
            raise
    except OSError:
        return None
    return path


def pages(lines):
    """[(offset, limit)] for the Read tool: every line once, each page at most PAGE_BYTES."""
    out, start, used = [], 0, 0
    for i, line in enumerate(lines):
        if used and used + size(line) > PAGE_BYTES:
            out.append((start + 1, i - start))
            start, used = i, 0
        used += size(line)
    out.append((start + 1, len(lines) - start))
    return out


def show(root, shown):
    """Print the list, or, when a Bash result could not carry it, where to read it."""
    lines = [ln for _k, line, _h in shown for ln in line.split("\n")]
    rule = "A note that is not on this list is not for the brief: do not open it, name it or quote it."
    if sum(size(ln) for ln in lines) <= INLINE_BYTES:
        remove_list(root)
        print("Wiki notes the brief may read (%d listed). %s" % (len(shown), rule))
        print(COLUMNS)
        for line in lines:
            print(line)
        return
    path = write_list(root, lines)
    if path:
        print("Wiki notes the brief may read (%d listed). The list is too long to print here, so it is in this file: %s" % (len(shown), path))
        print(rule)
        print("One line in it is: " + COLUMNS)
        print("To look up a name, Grep that file (its full path, any letter case) for each word of the name on its own, and read the lines "
              "that match. Without Grep, or when unsure, Read every page of it:")
        for offset, limit in pages(lines):
            print("  offset %d, limit %d" % (offset, limit))
        print("Say a note does not exist only after such a look-up finds nothing.")
        return
    remove_list(root)
    print("NOT COMPLETE: only the first of the %d wiki notes the brief may read fit here, and the full list could not be written to %s. "
          "File no stub in this run, because the note may exist already, and say in the brief that the note list was cut short. "
          "To fix it, make sure %s is an ordinary folder inside the agent folder that can be written to."
          % (len(shown), "/".join(LIST_FILE), LIST_FILE[0]))
    print(rule)
    print(COLUMNS)
    used = 0
    for line in lines:
        used += size(line)
        if used > INLINE_BYTES:
            break
        print(line)


def changed_notes(root, day, visible):
    path = os.path.join(root, "memory", "dream", day, "applied.json")
    try:
        if os.path.realpath(path) != path or not os.path.isfile(path):
            return set()
        with open(path, encoding="utf-8") as fh:
            ledger = json.loads(fh.read(1_000_000))
        return {e["file"] for e in ledger.get("applied", []) + ledger.get("corrections", [])
                if not e.get("reverted") and not e.get("left_as_is") and e["file"] in visible}
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return set()


def overnight(root, rows):
    """Count only notes still on the brief's list. No text from the ledger reaches the brief."""
    today = datetime.date.today()
    visible = {key[2] for key, _, _ in rows}
    changed, undo = set(), []
    root = os.path.realpath(root)
    for offset in range(7):
        day = (today - datetime.timedelta(days=offset)).isoformat()
        brief = os.path.join(root, "memory", "briefs", day + ".md")
        if offset and os.path.realpath(brief) == brief and os.path.isfile(brief):
            break
        notes = changed_notes(root, day, visible)
        if notes:
            changed.update(notes)
            undo.append("“Undo note changes for %s.”" % day)
    if changed:
        print("I updated %d %s overnight. Say %s" %
              (len(changed), "note" if len(changed) == 1 else "notes", " or ".join(undo)))


def main(argv=None):
    ap = argparse.ArgumentParser(description="List the wiki notes the morning brief may read (private ones left out).")
    ap.add_argument("--wiki", default=None)
    ap.add_argument("--max", type=int, default=None, help="list only the first N notes (default: all of them)")
    ap.add_argument("--name", default=None, help="print the readable note(s) matching this title, file name or alias")
    a = ap.parse_args(argv)
    if NPV is None or NPV.rule_missing():
        line = "talos: note-privacy rule missing (hooks/_talos_noteprivacy.py); private-note filtering failed closed; reinstall the kit"
        print(line, file=sys.stderr)
        print(line)
        try:
            remove_list(agent_and_wiki(a.wiki)[0])      # an earlier list cannot be judged any more either
        except SystemExit:                              # no agent folder: nothing of ours to remove
            pass
        return 3
    root, wiki = agent_and_wiki(a.wiki)
    if not os.path.isdir(wiki):
        remove_list(root)
        print("brief-notes: no wiki folder here (%s): write a wiki-only brief without notes" % os.path.basename(wiki))
        return 0
    rows = listed(root, wiki)
    if a.name is not None:
        needle = re.sub(r"[\s_-]+", " ", a.name).strip().lower()
        hits = [r for r in rows if needle and needle in r[2]]
        if not hits:
            print("No readable note matches that name.")
            return 0
        print(COLUMNS)
        for _k, line, _h in hits[:20]:
            print(line)
        return 0
    shown = rows if a.max is None else rows[:max(a.max, 0)]
    show(root, shown)
    overnight(root, shown)
    if len(rows) > len(shown):
        print("(%d more readable notes are not listed here; look one up by name with --name)" % (len(rows) - len(shown)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
