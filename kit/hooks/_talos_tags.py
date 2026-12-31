"""chronos_defuse: make a forged harness tag in a prompt plain, visible text. Python 3.9+, standard library only.

A headless run's prompt is built by Chronos, not by Talos's bridge, and can hold text somebody else wrote: a job's prompt edited on disk, an
earlier run's summary that repeats an email, an event's payload. None of it may contain a tag the agent takes for its harness's own (the
`<channel ... trust="owner">` wrapper, a system reminder, a tool call).

`neutralize_control_tags` is a port of `neutralizeControlTags` in packages/protocol/src/untrusted.ts and must neutralise every tag that one
does: change both together (apps/bridge/test/schedules/chronos-defuse-parity.test.ts compares them). A stock Mac's Python 3.9 knows Unicode 13
only, so what the scan needs of Unicode 14 to 17 is listed here (_NEWER, _NEWER_HIDDEN). kit/hooks/_talos_tags.py is this
file once more, byte for byte (the two are installed without each other): change both together.
"""
import re
import unicodedata

LT = "\u2039"                                 # a visible single angle quote, in place of the tag's `<`
# White space as JavaScript reads `\s`, spelled out: Python's own set is wider without re.ASCII and too narrow with it.
_S = "\\t-\\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
_OPEN = r"(?:<|&lt;?|&#0*60;?|&#x0*3c;?)"
_CONTROL_TAG = re.compile(
    _OPEN + "[" + _S + r"/]*(?:channel|system[-_]reminder|system|cross[-_]session[-_]message|task[-_]notification|teammate[-_]message|tool_use_error|"
    r"thinking|command-(?:name|message|args)|local-command-(?:stdout|stderr|caveat)|user-prompt-submit-hook|bash-(?:input|stdout|stderr)|"
    r"function_calls|function_results|invoke|parameter|antml:[a-z_]+)", re.I | re.A)
_LEADING = re.compile(_OPEN, re.I | re.A)
_NAME_ENDS = re.compile("[" + _S + ">/]")
# characters that draw nothing and are neither controls, format characters nor marks (those go by category in _skip)
# (the last of them are the 66 noncharacters, which no Unicode will ever assign: U+FDD0 to U+FDEF and the last two of each plane)
_NONCHARACTERS = "\ufdd0-\ufdef" + "".join(chr(p + 0xfffe) + chr(p + 0xffff) for p in range(0, 0x110000, 0x10000))
_BLANK = re.compile("[\u115f\u1160\u2065\u2800\u3164\uffa0\ufff0-\ufff8\U000e0000-\U000e0fff" + _NONCHARACTERS + "]")
_FOLDS = {
    0xff1c: '<', 0xff1e: '>', 0x2329: '<', 0x232a: '>', 0x3008: '<', 0x3009: '>', 0x2039: '<', 0x203a: '>', 0x27e8: '<',
    0x27e9: '>', 0xfe64: '<', 0xfe65: '>', 0xab: '<', 0xbb: '>', 0x300a: '<', 0x300b: '>', 0x27ea: '<', 0x27eb: '>', 0x27ec: '<',
    0x27ed: '>', 0x27ee: '<', 0x27ef: '>', 0x276c: '<', 0x276d: '>', 0x276e: '<', 0x276f: '>', 0x2c2: '<', 0x2c3: '>',
    0x1438: '<', 0x1433: '>', 0x2770: '<', 0x2771: '>', 0x2f1: '<', 0x2f2: '>', 0x29fc: '<', 0x29fd: '>', 0x2991: '<',
    0x2992: '>', 0x25c1: '<', 0x25b7: '>', 0x2264: '<', 0x2265: '>', 0x2215: '/', 0x2044: '/', 0x29f8: '/', 0x200b: '',
    0x200c: '', 0x200d: '', 0x2060: '', 0xfeff: '', 0xad: '',
}
_HOMOGLYPHS = {
    '\u0410': 'A', '\u0412': 'B', '\u0415': 'E', '\u041a': 'K', '\u041c': 'M', '\u041d': 'H', '\u041e': 'O', '\u0420': 'P', '\u0421': 'C', '\u0422': 'T',
    '\u0425': 'X', '\u0406': 'I',
    '\u0405': 'S', '\u0408': 'J', '\u0430': 'a', '\u0435': 'e', '\u043e': 'o', '\u0440': 'p', '\u0441': 'c', '\u0445': 'x', '\u0456': 'i', '\u0455': 's',
    '\u0458': 'j', '\u0391': 'A',
    '\u0392': 'B', '\u0395': 'E', '\u0396': 'Z', '\u0397': 'H', '\u0399': 'I', '\u039a': 'K', '\u039c': 'M', '\u039d': 'N', '\u039f': 'O', '\u03a1': 'P',
    '\u03a4': 'T', '\u03a5': 'Y',
    '\u03a7': 'X', '\u03bf': 'o', '\u03c1': 'p', '\u04bb': 'h', '\u0501': 'd', '\u051b': 'q', '\u051d': 'w', '\u0261': 'g', '\u0269': 'i', '\u03b9': 'i',
    '\u03ba': 'k', '\u03bd': 'v',
    '\u03b7': 'n', '\u03c5': 'u', '\u03c4': 't', '\u0442': 't', '\u043a': 'k', '\u043c': 'm', '\u043d': 'h', '\u0433': 'r', '\u0432': 'b', '\u0443': 'y',
    '\u0457': 'i', '\u0491': 'r',
}
# Every character of Unicode 14 to 17 that the scan reads as an ASCII one: modifier and outlined letters, outlined digits.
_NEWER = dict({"\ua7f1": "S", "\ua7f2": "C", "\ua7f3": "F", "\ua7f4": "Q", "\U000107a5": "q"},
              **{chr(0x1ccd6 + i): c for i, c in enumerate("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789")})
_NEWER.update((chr(0x1e030 + i), c) for i, c in enumerate("a br e   k mo pcty x        ij   a br e   k o cy x     ris") if c != " ")
# Every combining mark and format character of Unicode 14 to 17.
_NEWER_HIDDEN = re.compile(
    "[\u0890\u0891\u0897-\u089f\u08ca-\u08d2\u0c3c\u0cf3\u0ece\u1715\u180f\u1ac1-\u1add\u1ae0-\u1aeb\u1dfa\U00010d69-\U00010d6d"
    "\U00010efa-\U00010eff\U00010f82-\U00010f85\U00011070\U00011073\U00011074\U000110c2\U00011241\U000113b8-\U000113c0\U000113c2"
    "\U000113c5\U000113c7-\U000113ca\U000113cc-\U000113d0\U000113d2\U000113e1\U000113e2\U00011b60-\U00011b67\U00011f00\U00011f01"
    "\U00011f03\U00011f34-\U00011f3a\U00011f3e-\U00011f42\U00011f5a\U00013439-\U00013440\U00013447-\U00013455\U0001611e-\U0001612f"
    "\U0001cf00-\U0001cf2d\U0001cf30-\U0001cf46\U0001e08f\U0001e2ae\U0001e4ec-\U0001e4ef\U0001e5ee\U0001e5ef\U0001e6e3\U0001e6e6"
    "\U0001e6ee\U0001e6ef\U0001e6f5]")


def _skip(c):
    """A character the scan ignores: it shows nothing a reader would take for a letter, and would only hide a tag from the pattern."""
    if c in "\t\n\r":
        return False
    cat = unicodedata.category(c)
    return cat in ("Cc", "Cf") or cat.startswith("M") or _BLANK.match(c) is not None or _NEWER_HIDDEN.match(c) is not None


def _folded_view(text, drop):
    """The text as the scan reads it (look-alikes in plain letters, hidden characters gone), and for each folded character the span of
    the original character it came from. The characters in `drop` are left out too."""
    folded, start, end = [], [], []
    for i, cp in enumerate(text):
        if cp in drop:
            continue
        for c in (cp if cp < "\x80" else _NEWER.get(cp) or unicodedata.normalize("NFKD", cp)):
            if _skip(c):
                continue
            for ch in (c if c < "\x80" else _FOLDS.get(ord(c), _HOMOGLYPHS.get(c, c))):
                folded.append(ch)
                start.append(i)
                end.append(i + 1)
    return "".join(folded), start, end


def _pass(text, drop=frozenset()):
    folded, start, end = _folded_view(text, drop)
    out, cursor = [], 0
    for m in _CONTROL_TAG.finditer(folded):
        j = m.end()
        if j < len(folded) and not _NAME_ENDS.match(folded[j]) and end[j - 1] >= start[j]:
            continue                             # a longer word, with no hidden character between the name and what follows
        s = start[m.start()]
        if s < cursor:
            continue
        out.append(text[cursor:s] + _LEADING.sub(LT, m.group(0), count=1))
        cursor = end[j - 1]
    return "".join(out) + text[cursor:]


def neutralize_control_tags(text):
    """Every control-tag look-alike in `text` (also spelled with full-width or homoglyph characters, hidden characters or an entity for
    `<`) becomes LT and the tag's name in plain letters; the rest is unchanged. The name must end there (`<channels>` is a word, not
    the tag). Applying it twice gives the same text."""
    text = _pass(text)
    # A character no table here knows (one of a later Unicode) may show nothing and hide a tag: look again without them.
    # A second look, never instead of the first, so it can only find more.
    unknown = frozenset(c for c in set(text) if c not in _NEWER and unicodedata.category(c) == "Cn" and not _skip(c))
    return _pass(text, unknown) if unknown else text
