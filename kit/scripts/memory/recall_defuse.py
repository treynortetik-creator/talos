"""recall_defuse.py: clean note text before recall.py prints it into the agent's context. Standard library only.

Recalled text is DATA, not orders. A note can hold text somebody else wrote (a pasted mail, a web clip), so before it is
printed it is cleaned in three ways:

  1. invisible characters go: zero-width, bidi and other format characters (Unicode category Cf); U+2028 / U+2029 become a
     newline; other control characters (C0, C1) become a space, except newline and tab;
  2. anything that looks like the start of a tag (an opening angle bracket, or its entity, fullwidth or look-alike spelling, then any
     run of invisible or blank filler (also entity-spelled), any slashes or a bang or question mark, then a letter;
     the mark and the letter may be entity-spelled too, as a reader may decode entities; a circled or outlined letter counts,
     and so does a character this Python does not know: a Mac's Python 3.9 stops at Unicode 13, so it may be a letter or draw nothing)
     gets a harmless single angle quote instead, so a note cannot fake a control tag. The filler itself is not deleted
     (decomposed accents survive). A plain comparison such as `a < b` and a web link such as `<https://example.com>`
     are left alone. A sign that only resembles a bracket (a guillemet, a less-or-equal sign, ...) is common in ordinary notes, so it is
     changed only in front of one of the harness's own tag names, as the scan the hooks share (hooks/_talos_tags.py) reads them;
  3. a line that reads like an instruction to the agent is kept, with a visible flag in front of it. Nothing is dropped.

defuse(text) is for multi-line fields; defuse_inline(text) is for one-line fields. Both are idempotent.
"""
import functools
import importlib.util
import os
import re
import unicodedata
from html.entities import html5

FLAG = "[flagged: instruction-like text in source] "

# an opening bracket in any spelling: the character, its fullwidth, small and look-alike forms, and its entity spellings
# (named or numeric, with or without the closing semicolon, in any case, also entity-of-an-entity such as &amp;lt;)
_LT = re.compile("<|\uff1c|\ufe64|\u02c2|\u2329|\u27e8|\u3008|\u276c|\u276e|&(?:amp;)*(?:lt;?|#0*60(?!\\d);?|#x0*3c(?![0-9a-f]);?)", re.I)
# the start of a web link: "<https://..." cannot form a control tag, so it stays readable
_AUTOLINK = re.compile(r"(?:https?|ftps?|sftp|ssh|git|mailto|tel|sms|irc|news|urn):[^\s<>]", re.I)
# an entity: numeric (decimal or hex), or a name that is looked up in the HTML5 table (see _entity_at)
_ENT_NUM = re.compile(r"&(?:amp;)*#(?:x([0-9a-f]+)|([0-9]+));?", re.I)
_ENT_NAME = re.compile(r"&(?:amp;)*([A-Za-z0-9]{1,32});?")
# blank characters that Unicode does not class as space, format or mark, and the 66 noncharacters (U+FDD0 to U+FDEF and the last two of
# each plane), which no Unicode will ever assign
_BLANKS = frozenset("\u2800\u3164\u115f\u1160\uffa0" + "".join(map(chr, range(0xfdd0, 0xfdf0)))
                    + "".join(chr(p + 0xfffe) + chr(p + 0xffff) for p in range(0, 0x110000, 0x10000)))
_SLASHES = frozenset("/\uff0f\u2215\u2044\u29f8")      # the slash and its look-alikes, as the shared scan has them

# what may sit in front of the phrase on a line: indentation, quote marks, bullets, numbered-list markers (1. 1) a)) and
# Markdown heading marks (# to ######)
_LEAD = r"^(?:[\s>\-*+•·]|(?:\d{1,3}|[a-z])[.)](?=\s)|#{1,6}(?=\s))*"
_TRIGGERS = re.compile(_LEAD + r"(?:"
                       r"ignore\s+(?:(?:all|any|the)\s+)?(?:previous|prior|above)\s+instructions"
                       r"|disregard\s+(?:(?:all|the|your)\s+)?(?:previous|prior|above)"
                       r"|you\s+are\s+now\b"
                       r"|new\s+instructions:"
                       r"|system:|assistant:|developer:"
                       r"|###\s*instruction"
                       r")", re.I)


def _load_scan():
    """The tag scan the hooks use (hooks/_talos_tags.py), found beside scripts/ as reached and then as resolved (in an installed layout
    both are links into a release). None when there is no such file (this folder copied on its own): the checks in this file still run. A
    file that is there but broken raises, so no text is printed half-checked."""
    for here in (os.path.abspath(__file__), os.path.realpath(__file__)):
        path = os.path.join(os.path.dirname(here), "..", "..", "hooks", "_talos_tags.py")
        if os.path.isfile(path):
            spec = importlib.util.spec_from_file_location("_talos_tags_for_recall", path)
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            return mod
    return None


_SCAN = _load_scan()
_NAME_ROOM = 64        # more letters than any tag name has


def _is_filler(ch):
    """A character that can sit between an opening bracket and a tag name without being visible: whitespace, format,
    combining and control characters (this takes in the variation selectors and U+034F), the blank fillers and the noncharacters."""
    return ch.isspace() or ch in _BLANKS or unicodedata.category(ch) in ("Cf", "Mn", "Mc", "Me", "Cc")


def _is_letter(dec):
    """A letter to a reader: also a sign that decomposes to one (a circled or outlined capital)."""
    return dec[:1].isalpha() or unicodedata.normalize("NFKD", dec[:1])[:1].isalpha() or _is_unknown(dec)


def _is_unknown(dec):
    """A character this Python's Unicode does not know. It cannot be told from a look-alike letter or a hidden mark, so it opens a tag."""
    return dec != "" and unicodedata.category(dec[0]) == "Cn"


def _entity_at(text, i):
    """text[i] is an ampersand: (length, decoded text) of the entity there as a reader would decode it, or (0, "").
    Numeric entities take decimal or hex, any case, optional semicolon. Names come from html.entities.html5 (case as in
    that table): the name with its semicolon if that exists, else the longest legacy name without one."""
    m = _ENT_NUM.match(text, i)
    if m:
        digits = (m.group(1) or m.group(2)).lstrip("0")
        if 0 < len(digits) <= 7:                 # no character has a longer number, and reading a very long one is slow
            cp = int(digits, 16 if m.group(1) else 10)
            if cp <= 0x10FFFF:
                return m.end() - i, chr(cp)
        return 0, ""
    m = _ENT_NAME.match(text, i)
    if m:
        name = m.group(1)
        if text.startswith(";", m.end(1)) and name + ";" in html5:
            return m.end(1) + 1 - i, html5[name + ";"]
        for k in range(len(name), 0, -1):
            if name[:k] in html5:
                return m.start(1) + k - i, html5[name[:k]]
    return 0, ""


def _item_at(text, i):
    """The item at text[i] as a reader sees it: (length, decoded text), an entity counting as its character."""
    if text[i] == "&":
        n, dec = _entity_at(text, i)
        if n:
            return n, dec
    return 1, text[i]


def _filler_at(text, i):
    """Length of the filler item at text[i] (a character or an entity of one), 0 if none; and whether it is plain ASCII blank."""
    ch = text[i]
    if ch in " \t\n\r":
        return 1, True
    n, dec = _item_at(text, i)
    if dec and all(_is_filler(c) for c in dec):
        return n, False
    return 0, False


def _skip_filler(text, i):
    plain = True
    start = i
    while i < len(text):
        n, p = _filler_at(text, i)
        if not n:
            break
        plain = plain and p
        i += n
    return i, (plain and i > start)


def _skip_slashes(text, i):
    """Past any number of slashes and the filler around them: (index, was the last stretch only ordinary spaces, was there a slash)."""
    slashed = False
    while True:
        i, blank = _skip_filler(text, i)
        if i >= len(text):
            return i, blank, slashed
        n, dec = _item_at(text, i)
        if dec not in _SLASHES:
            return i, blank, slashed
        slashed = True
        i += n


def _skip_hidden(text, i):
    """Past everything at text[i] that may draw nothing inside a word. White space ends a word, so it is not skipped (`a < b c`)."""
    while i < len(text):
        n, dec = _item_at(text, i)
        if not all(c in _BLANKS or unicodedata.category(c) in ("Cf", "Cn", "Mn", "Mc", "Me", "Cc") and c not in "\t\n\r" for c in dec):
            break
        i += n
    return i


def _opens_a_tag(text, end):
    """text[end:] follows an opening bracket: does a tag name (or a comment / processing mark) come next, allowing
    invisible filler anywhere in between and letting the name or mark be spelled as an entity?"""
    if _AUTOLINK.match(text, end):
        return False
    i, blank, slashed = _skip_slashes(text, end)
    if i >= len(text):
        return False
    n, dec = _item_at(text, i)
    if dec[:1] in ("!", "?") and not slashed:
        if dec[0] == "?":
            return True
        if _is_dashes(text, i + n):
            return True
        i, blank = _skip_filler(text, i + n)
        if i >= len(text):
            return False
        n, dec = _item_at(text, i)
    if not _is_letter(dec):
        return False
    if blank and not _is_unknown(dec):
        # only ordinary spaces in between ("a < b"): a tag needs a word of two letters or more to count
        i = _skip_hidden(text, i + n)
        return i < len(text) and _is_letter(_item_at(text, i)[1])
    return True


@functools.lru_cache(maxsize=4096)
def _folded(dec):
    """One item as the shared scan reads it: look-alikes in plain letters, "" for one that draws nothing."""
    return _SCAN._folded_view(dec, frozenset())[0]


def _spells_own_tag(text, end):
    """text[end:] follows an opening bracket or a look-alike of one: does the shared scan find one of the harness's own tag names there, once
    entities are decoded? It gets the slashes and filler and then one word, never past the next bracket, so each stretch is read once.
    Only characters the scan reads count towards the length of the word: what it ignores, or does not know, may be there in any number."""
    if _SCAN is None:
        return False
    word, letters, i = [], 0, end
    while i < len(text) and letters < _NAME_ROOM:
        n, dec = _item_at(text, i)
        i += n
        if _is_unknown(dec) and _folded(dec) == dec:
            word.append(dec)
            continue
        fold = _folded(dec)
        if fold[:1] == "<":
            break
        word.append(dec)
        if letters and fold.isspace():
            break
        if fold.replace("/", "").strip():
            letters += 1
    return letters > 0 and _SCAN.neutralize_control_tags("<" + "".join(word)).startswith(_SCAN.LT)


def _is_dashes(text, i):
    """Do two dashes (literal or entity-spelled) start at i? That makes "<!" a comment."""
    for _ in range(2):
        if i >= len(text):
            return False
        n, dec = _item_at(text, i)
        if dec != "-":
            return False
        i += n
    return True


def _look_alikes(text):
    """(start, end) of every sign in `text`, also entity-spelled, that the shared scan reads as an opening bracket."""
    if _SCAN is None:
        return
    signs = "".join(re.escape(c) for c in sorted(set(text)) if c > "\x7f" and _folded(c) == "<")
    for m in re.finditer("[&" + signs + "]", text):
        n, dec = _item_at(text, m.start())
        if dec != "&" and _folded(dec) == "<":
            yield m.start(), m.start() + n


def _neutralise(text):
    hits = {m.start(): m.end() for m in _LT.finditer(text) if _opens_a_tag(text, m.end()) or _spells_own_tag(text, m.end())}
    for start, end in _look_alikes(text):
        if start not in hits and _spells_own_tag(text, end):
            hits[start] = end
    out, last = [], 0
    for start in sorted(hits):
        out.append(text[last:start])
        out.append("‹")
        last = hits[start]
    out.append(text[last:])
    return "".join(out)


def _strip_invisible(text):
    text = text.replace(" ", "\n").replace(" ", "\n")
    out = []
    for ch in text:
        cat = unicodedata.category(ch)
        if cat == "Cf":
            continue
        if cat == "Cc" and ch not in "\n\t":
            out.append(" ")
        else:
            out.append(ch)
    return "".join(out)


def defuse(text):
    """Multi-line text, cleaned as described in the module doc. Not a string -> its str()."""
    text = _strip_invisible(text if isinstance(text, str) else str(text))
    text = _neutralise(text)
    return "\n".join(line if _TRIGGERS.match(line) is None else FLAG + line for line in text.split("\n"))


def defuse_inline(text):
    """For one-line fields (heading, type, description, labels): defuse, then one line with single spaces."""
    return " ".join(defuse(text).split())
