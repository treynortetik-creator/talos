"""_notepriv.py: the privacy rule for scripts. A thin loader for hooks/_talos_noteprivacy.py, so a script never copies the rule.

    import _notepriv as NPV            # scripts/ is on sys.path (a script in scripts/dream/ adds its parent first)
    NPV.is_private_file(path)          # True: a confidential or archived note (or one that cannot be judged): leave it out
    NPV.is_private_text(text)          # the same for text already read (cannot see a UTF-16 file: prefer the path form)
    NPV.splitter(text)                 # (frontmatter text, body) with a BOM, CRLF and spaces after the fence accepted
    NPV.front_of(text)                 # just the frontmatter text

A confidential or archived note is never brought up unasked. A script that pushes a note's name, path or words into a
conversation, a brief, a report or a notification on its own calls this and skips the note. A script that answers a direct
question (recall.py, wiki-search, wiki-index, mem_index) does not: it keeps finding such notes on purpose.

The rule FAILS CLOSED. When hooks/_talos_noteprivacy.py cannot be found next to this release, every note counts as private, so a
broken install shows nothing instead of everything. A file that cannot be read counts as private; a path that does not exist
does not (there is nothing to leak), unless the caller passes missing=True. Python 3.9, standard library only.
"""
import importlib.util
import os
import re
import sys

_HERE = os.path.dirname(os.path.realpath(__file__))
_MODULE = None
_TRIED = False


def module():
    """The rule's module, loaded once from <release>/hooks/_talos_noteprivacy.py, or None when it is not there."""
    global _MODULE, _TRIED
    if _TRIED:
        return _MODULE
    _TRIED = True
    if "_talos_noteprivacy" in sys.modules:
        _MODULE = sys.modules["_talos_noteprivacy"]
        return _MODULE
    path = os.path.join(_HERE, "..", "hooks", "_talos_noteprivacy.py")
    try:
        spec = importlib.util.spec_from_file_location("_talos_noteprivacy", path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        sys.modules["_talos_noteprivacy"] = mod
        _MODULE = mod
    except Exception:           # missing, unreadable or broken: fail closed below
        _MODULE = None
    return _MODULE


RULE_MISSING = "talos: note-privacy rule missing (hooks/_talos_noteprivacy.py); private-note filtering failed closed; reinstall the kit"


def rule_missing():
    """True when the privacy rule's module cannot be loaded: every note then counts as private (fail closed). An entry point that
    would otherwise show an empty answer says so with RULE_MISSING, on stderr, and exits non-zero where its caller can show that."""
    return module() is None


def _pick(mod, status):
    # status=True: the full rule; False: confidential/archived/undecidable only; "archived": that plus `status: archived`
    return mod.is_private if status is True else (mod.is_withheld if status == "archived" else mod.is_marked)


def is_private_file(path, missing=False, status=True):
    """Is the note at `path` one to keep out? `missing` is the answer for a path with nothing at it. `status=False` leaves out the
    `status: superseded|archived` rule and asks only about `confidential:`, `archived:` and an undecidable note;
    `status="archived"` adds `status: archived` to that (the dream cycle: `status: superseded` stays a frozen input there)."""
    mod = module()
    if mod is None:
        return True
    if not os.path.lexists(path):
        return missing
    fields, ok = mod.read_fields(path)
    return True if not ok else bool(_pick(mod, status)(fields))


def is_private_text(text, status=True):
    """The same question for a note's text (already decoded). Text with no opening fence has no privacy field: not private."""
    mod = module()
    if mod is None:
        return True
    try:
        return bool(_pick(mod, status)(mod.fields_from_text(text or "")))
    except Exception:
        return True


_FALLBACK = re.compile(r"\A(?:[ \t]*\r?\n)*---[ \t]*\r?\n(.*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|\Z)", re.S)


def splitter(text):
    """(frontmatter text, body) for a note's text; ("", text) when there is no opening fence or no closing one. The fence may follow
    a BOM and blank lines, may be followed by spaces or tabs, and lines may end in CRLF: hooks/_talos_noteprivacy.split_frontmatter,
    the one splitter. Without that module the same shapes are read by an equivalent pattern (this is for dates, statuses and titles,
    where a broken install must not stop a search; privacy never takes this route)."""
    text = text or ""
    mod = module()
    if mod is not None:
        return mod.split_frontmatter(text)
    t = text.lstrip("\ufeff")
    m = _FALLBACK.match(t)
    return (m.group(1), t[m.end():]) if m else ("", text)


def front_of(text):
    """Just the frontmatter text of a note ('' when it has none): splitter(text)[0]."""
    return splitter(text)[0]


def name_key(text):
    """A note name in the form wiki-lint --hide-private compares: Unicode-folded (NFKC, case), any run of spaces, underscores and dash
    variants as one dash, no `.md`, no folder. [[Secret Plan]], [[SECRET_PLAN]] and secret\u2013plan.md all become `secret-plan`."""
    import unicodedata
    t = unicodedata.normalize("NFKC", str(text)).strip().replace("\\", "/").split("/")[-1].casefold()
    t = re.sub(r"[\s_\-\u2010-\u2015\u2212\ufe58\ufe63\uff0d]+", "-", t).strip("-")
    return t[:-3].strip("-") if t.endswith(".md") else t


def name_keys(path):
    """name_key() of everything that names the note at `path`: its file name, its title, its aliases. A title or alias is one name, so
    a comma stays in it (`Budget, 2026`); only the bracket list form read from a line (`aliases: [a, b]`) is split."""
    keys = {name_key(os.path.basename(path))}
    mod = module()
    names = []
    try:
        with open(path, "rb") as fh:
            text = mod.decode(fh.read(mod.READ_LIMIT))
        lines = mod.split_frontmatter(text)[0].splitlines()
        for k, v in mod.fields_from_text(text).items():
            if str(k).lower() in ("title", "alias", "aliases"):
                names += [str(x) for x in (v if isinstance(v, (list, tuple)) else [v]) if x is not None]
        for i, ln in enumerate(lines):          # the line reader too: no PyYAML, or a block that did not parse
            m = re.match(r"^[ \t]*[\"']?(title|alias|aliases)[\"']?[ \t]*:[ \t]*(.*?)[ \t]*$", ln, re.I)
            if not m:
                continue
            val = m.group(2)
            if val.startswith("[") and val.endswith("]"):
                names += val[1:-1].split(",")
            elif val:
                names.append(val)
            for nxt in lines[i + 1:]:
                b = re.match(r"^[ \t]*-[ \t]+(.*?)[ \t]*$", nxt)
                if not b:
                    break
                names.append(b.group(1))
    except Exception:
        return keys
    for n in names:
        n = n.split(" #")[0].strip().strip("\"'").strip()
        if n:
            keys.add(name_key(n))
    keys.discard("")
    return keys


def status_starts(value, words):
    """Does a `status:` value start with one of `words` (a whole word, any case; quotes, punctuation and odd Unicode forms ignored)?
    `superseded by [[x]]`, `Superseded.` and `archived, living` all do. The one matcher for the privacy rule and the dream cycle's
    frozen rule. Without the rule's module a plain version of the same test runs."""
    mod = module()
    if mod is not None:
        return mod.status_starts(value, words)
    alt = "|".join(re.escape(str(w).lower()) for w in words)
    return bool(alt) and re.match(r"[\W_]*(?:%s)\b" % alt, str(value).strip().strip("\"'").strip().lower()) is not None


def top_status_words(text):
    """The words of every top-level `status:` in a note's header (after it, on the next line, in a list), quote-aware; never a nested key
    or text inside a quoted value. [] without the rule's module."""
    mod = module()
    return list(mod.top_status_words(text or "")) if mod is not None else []
