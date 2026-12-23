"""recall_defuse.py: clean note text before recall.py prints it into the agent's context. Standard library only.

Recalled text is DATA, not orders. A note can hold text somebody else wrote (a pasted mail, a web clip), so before it is
printed it is cleaned in three ways:

  1. invisible characters go: zero-width, bidi and other format characters (Unicode category Cf); U+2028 / U+2029 become a
     newline; other control characters (C0, C1) become a space, except newline and tab;
  2. anything that looks like the start of a tag (an opening angle bracket, or its entity, fullwidth or look-alike spelling, then any
     run of invisible or blank filler (also entity-spelled), an optional slash, bang or question mark, then a letter;
     the mark and the letter may be entity-spelled too, as a reader may decode entities)
     gets a harmless single angle quote instead, so a note cannot fake a control tag. The filler itself is not deleted
     (decomposed accents survive). A plain comparison such as `a < b` and a web link such as `<https://example.com>`
     are left alone;
  3. a line that reads like an instruction to the agent is kept, with a visible flag in front of it. Nothing is dropped.

defuse(text) is for multi-line fields; defuse_inline(text) is for one-line fields. Both are idempotent.
"""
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


def _is_filler(ch):
    """A character that can sit between an opening bracket and a tag name without being visible: whitespace, format,
    combining and control characters (this takes in the variation selectors and U+034F), the blank fillers and the noncharacters."""
    return ch.isspace() or ch in _BLANKS or unicodedata.category(ch) in ("Cf", "Mn", "Me", "Cc")


def _entity_at(text, i):
    """text[i] is an ampersand: (length, decoded text) of the entity there as a reader would decode it, or (0, "").
    Numeric entities take decimal or hex, any case, optional semicolon. Names come from html.entities.html5 (case as in
    that table): the name with its semicolon if that exists, else the longest legacy name without one."""
    m = _ENT_NUM.match(text, i)
    if m:
        try:
            cp = int(m.group(1), 16) if m.group(1) else int(m.group(2))
            if 0 < cp <= 0x10FFFF:
                return m.end() - i, chr(cp)
        except ValueError:
            pass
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


def _opens_a_tag(text, end):
    """text[end:] follows an opening bracket: does a tag name (or a comment / processing mark) come next, allowing
    invisible filler anywhere in between and letting the name or mark be spelled as an entity?"""
    if _AUTOLINK.match(text, end):
        return False
    i, blank = _skip_filler(text, end)
    if i >= len(text):
        return False
    n, dec = _item_at(text, i)
    if dec[:1] in ("/", "!", "?"):
        if dec[0] == "?":
            return True
        if dec[0] == "!" and _is_dashes(text, i + n):
            return True
        i, blank = _skip_filler(text, i + n)
        if i >= len(text):
            return False
        n, dec = _item_at(text, i)
    if not dec[:1].isalpha():
        return False
    if blank:
        # only ordinary spaces in between ("a < b"): a tag needs a word of two letters or more to count
        return i + n < len(text) and _item_at(text, i + n)[1][:1].isalpha()
    return True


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


def _neutralise(text):
    out, last = [], 0
    for m in _LT.finditer(text):
        if _opens_a_tag(text, m.end()):
            out.append(text[last:m.start()])
            out.append("‹")
            last = m.end()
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
