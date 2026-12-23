"""recall_inbound.py: the inbound-link index behind `recall.py --expand` (hub notes are left out of the link menu). Standard library only.

How many other notes link to each wiki note, and the hub threshold over them (the top 1% by inbound links, never fewer than HUB_FLOOR).
The index is cached in .index/wiki-inbound.json while no wiki note is newer than it. A read or write failure just rebuilds it: the cache
is only a speed-up. The caller hands in the corpus file list and its text reader, so one process reads each note once.
"""
import json
import os
import re
import time
from collections import defaultdict

import corpus

ROOT = corpus.ROOT
INBOUND_CACHE = os.path.join(ROOT, ".index", "wiki-inbound.json")
HUB_PCTL = 0.01
HUB_FLOOR = 30
_LINK_RE = re.compile(r"\[\[([^\]]+)\]\]")
_MENU = {}                  # per-process copy of the inbound index


def link_slug(raw):
    """[[slug]] / [[slug|Shown]] / [[dir/slug]] / [[slug#heading]] / [[slug.md]] -> lowercase slug."""
    t = os.path.basename(raw.split("|")[0].split("#")[0].strip()).lower()
    return t[:-3] if t.endswith(".md") else t


def hub_threshold(counts, n_notes):
    """The inbound count at the top HUB_PCTL position over ALL wiki notes (zeros included), but never below HUB_FLOOR."""
    allv = sorted(list(counts.values()) + [0] * max(0, n_notes - len(counts)), reverse=True)
    if not allv:
        return HUB_FLOOR
    return max(HUB_FLOOR, allv[min(len(allv) - 1, int(len(allv) * HUB_PCTL))])


def _wiki_notes(files):
    """{slug: path relative to the agent folder} for every searchable note under the wiki folder (the layout resolver's)."""
    wiki = os.path.realpath(corpus.WIKI)
    out = {}
    for f in files:
        if os.path.realpath(f).startswith(wiki + os.sep):
            out.setdefault(os.path.splitext(os.path.basename(f))[0].lower(), os.path.relpath(f, ROOT).replace(os.sep, "/"))
    return out


def build_inbound(paths, text_of):
    """slug -> inbound count: the number of DISTINCT other notes that link to it."""
    inb = defaultdict(set)
    for slug, rel in paths.items():
        for raw in _LINK_RE.findall(text_of(os.path.join(ROOT, rel))):
            t = link_slug(raw)
            if t in paths and t != slug:
                inb[t].add(slug)
    counts = dict((s, len(v)) for s, v in inb.items())
    return {"built": time.time(), "paths": paths, "counts": counts, "threshold": hub_threshold(counts, len(paths))}


def load_inbound(files, text_of):
    """The inbound-link index, from .index/wiki-inbound.json while no wiki note is newer than it (and none was added or
    removed), else rebuilt and saved. The cache is only a speed-up: a read or write failure just rebuilds."""
    if "idx" in _MENU:
        return _MENU["idx"]
    paths = _wiki_notes(files)
    newest = 0.0
    for rel in paths.values():
        try:
            newest = max(newest, os.path.getmtime(os.path.join(ROOT, rel)))
        except OSError:
            pass
    idx = None
    try:
        with open(INBOUND_CACHE) as fh:
            idx = json.load(fh)
        if idx.get("built", 0) < newest or idx.get("paths") != paths:
            idx = None
    except Exception:  # noqa: BLE001
        idx = None
    if idx is None:
        idx = build_inbound(paths, text_of)
        try:
            os.makedirs(os.path.dirname(INBOUND_CACHE), exist_ok=True)
            tmp = "%s.%d.tmp" % (INBOUND_CACHE, os.getpid())
            with open(tmp, "w") as fh:
                json.dump(idx, fh)
            os.replace(tmp, INBOUND_CACHE)
        except OSError:
            pass
    _MENU["idx"] = idx
    return idx
