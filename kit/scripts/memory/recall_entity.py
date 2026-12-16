"""recall_entity.py: the entity arm of scripts/recall.py. Standard library only (python 3.9).

When the query names a person, project or organisation the gazetteer knows, this arm returns that entity's own note first,
then the wiki notes that [[link]] to it (most links first; indexes, READMEs and daily logs are not linkers). recall.py fuses the list as a third arm tagged `entity`, at weight 0.8
(RECALL_ENTITY_WEIGHT). It is NEVER corroboration: the confidence rules count only the keyword and meaning arms.

The names are resolved by the memory reflex's own functions (hooks/memory-reflex.py: tokenize, resolve, add_loose), loaded from
that file and never edited, so the two cannot disagree about what a name is and an ambiguous name is dropped here too. The
gazetteer is the reflex's (<state folder>/gazetteer.json, built by scripts/wiki-gazetteer.py).

Fail soft and silent: no gazetteer, a stale entry, a gazetteer for another folder, a reflex that will not load, or any error at
all returns [] and the other arms answer exactly as they would with this arm off. A note the reflex would refuse (its name is
not clean, it is outside the agent folder or behind a link) or the corpus leaves out (a private vault, examples) is never returned.

RECALL_ENTITY=0 switches the arm off."""
import importlib.util
import io
import json
import os
import re
import sys

import recall_rank

MAX_NAMES = 3          # entities per query, as many as the reflex points at
MAX_OUT = 20           # entity notes plus linkers
_WIKILINK = re.compile(r"\[\[([^\]]+)\]\]")
_REFLEX = []           # [module or None], loaded once per process
_LINKS = {}            # wiki folder -> {path: {slug: count}}, built once per process
_SKIP_NAMES = ("index.md", "readme.md", "claude.md")      # a hub or an index lists everything: never a linker
_FILLER = frozenset("s a an and are about at did do does for how i in is it me of on or please show tell the to was were what when where which who why with".split())


def enabled():
    return os.environ.get("RECALL_ENTITY", "1").strip().lower() not in ("0", "false", "no", "off")


def _hook_paths(here):
    """The reflex as REACHED from this file (in an installed layout hooks/ is a link into a release), then as resolved."""
    agent = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(here))))
    real = os.path.dirname(os.path.dirname(os.path.dirname(os.path.realpath(here))))
    return [os.path.join(agent, "hooks", "memory-reflex.py"), os.path.join(real, "hooks", "memory-reflex.py")]


def reflex(here=__file__):
    """The reflex hook as a module, or None. Importing it may print or exit when the agent folder cannot be found, so stdout is
    held back and SystemExit is caught, as gap_log.py does for the hooks' helper. A reflex that did not finish loading its helpers
    (C, D or N is None) is no reflex."""
    if not _REFLEX:
        mod = None
        real_out = sys.stdout
        try:
            for path in _hook_paths(here):
                if not os.path.isfile(path):
                    continue
                sys.stdout = io.StringIO()
                spec = importlib.util.spec_from_file_location("memory_reflex_for_recall", path)
                mod = importlib.util.module_from_spec(spec)
                spec.loader.exec_module(mod)
                if mod.C is None or mod.D is None or mod.N is None:
                    mod = None
                break
        except BaseException:
            mod = None
        finally:
            sys.stdout = real_out
        _REFLEX.append(mod)
    return _REFLEX[0]


def _name_words(s):
    return [w for part in recall_rank.words(s) for w in part.split("-") if w]


def _entity_paths(query, rx, root, ok_rel):
    """-> (up to MAX_NAMES absolute note paths the reflex resolves from `query`, best first, each one the reflex would show,
    the set of lowercase words the matched names are made of)."""
    with open(rx.GAZ, encoding="utf-8") as fh:
        g = json.load(fh)
    notes = g["notes"]
    toks = rx.tokenize(query)
    if not toks:
        return [], set()
    ranked, _dropped = rx.resolve(toks, g)
    rx.add_loose(query, g, ranked, _dropped)
    ranked.sort(key=lambda r: (r["arm"], -r["len"], 0 if notes[r["idx"]].get("e") else 1, r["pos"]))
    out, words = [], set()
    for r in ranked:
        p = notes[r["idx"]]["p"]
        if not isinstance(p, str):
            continue
        full = os.path.join(root, p)
        if rx.D.defuse(p) != p or not rx.C.contained(full) or not os.path.isfile(full):
            continue                                   # a ghost, a link out of the folder, or a name the reflex would not show
        if not ok_rel(p.replace(os.sep, "/")) or full in out:
            continue
        out.append(full)
        words.update(_name_words(str(r.get("name", "")) + " " + os.path.splitext(os.path.basename(p))[0]))
        if len(out) >= MAX_NAMES:
            break
    return out, words


def _linker_map(wiki, files, text_of, slug_of):
    """{path: {slug: count}} for the wiki notes only (not daily logs, learnings, indexes or READMEs), built once per process."""
    key = os.path.realpath(wiki)
    if key not in _LINKS:
        base = key + os.sep
        m = {}
        for f in files:
            name = os.path.basename(f).lower()
            if name.startswith("_") or name in _SKIP_NAMES or not os.path.realpath(f).startswith(base):
                continue
            c = {}
            for raw in _WIKILINK.findall(text_of(f)):
                s = slug_of(raw)
                c[s] = c.get(s, 0) + 1
            if c:
                m[f] = c
        _LINKS[key] = m
    return _LINKS[key]


def _extra_words(query, names):
    """True when the query has words beyond the entity's name (and plain question filler)."""
    return any(w not in names and w not in _FILLER for w in _name_words(query))


def entity_rank(query, root, files, text_of, slug_of, ok_rel, wiki=None, skip=()):
    """-> absolute paths: the entity notes the query names, then the corpus notes linking to them (most links first, then path).
    root: the agent folder. files: the corpus. text_of(path) -> text. slug_of(raw link) -> lowercase slug.
    ok_rel(rel path) -> True when the corpus holds that note (a private or personal note is never one). wiki: the wiki folder
    (linkers come from there only). skip: notes the keyword arm already found; they are not added as linkers again, so a
    name is not counted twice. A query with words beyond the name gets the entity notes only. [] on any trouble."""
    try:
        if not enabled() or not (query or "").strip():
            return []
        rx = reflex()
        if rx is None or os.path.realpath(rx.C.ROOT) != os.path.realpath(root):
            return []                                  # no reflex, or it serves another agent folder: its gazetteer is not ours
        ents, names = _entity_paths(query, rx, root, ok_rel)
        if not ents:
            return []
        if _extra_words(query, names):
            return ents                                # a question about the entity: its note, not every note that mentions it
        slugs = set(os.path.splitext(os.path.basename(p))[0].lower() for p in ents)
        skip = set(skip)
        linkers = {}
        for f, c in _linker_map(wiki or os.path.join(root, "wiki"), files, text_of, slug_of).items():
            n = sum(v for k, v in c.items() if k in slugs)
            if n and f not in ents and f not in skip:
                linkers[f] = n
        return (ents + sorted(linkers, key=lambda p: (-linkers[p], p)))[:MAX_OUT]
    except BaseException as e:                         # noqa: BLE001  fail soft: the other arms answer as if this arm were off
        if isinstance(e, KeyboardInterrupt):
            raise
        return []
