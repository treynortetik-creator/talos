"""_talos_defuse.py: make one line of a note's text (a title, a description, a file name) safe to show the agent inside a data block.
Not a hook itself; nothing registers it. hooks/memory-reflex.py imports it; if it cannot be imported, the hook prints NO pointers.

Text that comes back from the owner's notes was written by someone (a message, a web page, an email, a transcript) and may try to look
like harness markup or an order. `defuse(text)` returns the same line, in this order, and applying it twice gives the same text:
  1. white space collapsed to single spaces (so no order can hide across a line break), then every character that draws nothing removed
     (control, zero-width, bidi, invisible operators, tag block, variation selectors, fillers, noncharacters), then white space collapsed again;
  2. characters that fold to one ASCII character (full-width forms, circled and math letters) folded, so a full-width `<channel>` is
     the tag it spells;
  3. fake control tags neutralised (their `<` becomes a visible single angle quote), also when spelled with `&lt;`, `&#60;` or `&#x3c;`
     (stricter than the reference): the harness's own tags, tool-call and role tags, `<name-with-dash/>`, chat-template tokens;
  4. a line that reads like an order to the model gets the FLAG prefix (the text is kept: it is evidence, not a command);
  5. the same tag scan as packages/protocol/src/untrusted.ts neutralizeControlTags (_talos_tags.py, the file Chronos uses too), which
     also sees a bracket look-alike, a homoglyph letter or a hidden character inside a tag;
  6. `===` rewritten, so no `=== end ... ===` can close a wrapper.
The TypeScript twin is apps/bridge/src/memory/reflex-sanitize.ts (steps 1 to 4, then the protocol's own function for step 5); the parity
test keeps them equal. The patterns are ASCII-only (re.ASCII here, no `u` flag there), so a letter such as e-acute behaves alike on both
sides. Python 3.9, standard library only."""
import re
import unicodedata

import _talos_common as C
from _talos_tags import LT, _NEWER, _folded_view, neutralize_control_tags   # LT: the quote the bridge's own tag neutraliser uses

FLAG = "[flagged: instruction-like text in source]"

# every character that draws nothing: C0/C1 controls plus the Unicode default-ignorable code points, LISTED here (Python's own Unicode tables
# differ between 3.9 and later): soft hyphen, combining grapheme joiner, Arabic letter mark, Hangul fillers, Khmer inherent vowels, Mongolian
# variation selectors and vowel separator, zero-width and bidi characters, the invisible operators (2060-206F), variation selectors, BOM,
# half-width Hangul filler, the specials FFF0-FFFB (the interlinear annotation marks too), the Bamum/Duployan shorthand format controls
# (1BCA0-1BCA3), the musical symbol format controls (1D173-1D17A), the Unicode tag block; plus the 66 noncharacters, which no Unicode will
# ever assign (FDD0-FDEF and the last two of each plane)
DEFAULT_IGNORABLE = ("\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0"
                     "\ufff0-\ufffb\U0001bca0-\U0001bca3\U0001d173-\U0001d17a\U000e0000-\U000e0fff"
                     "\ufdd0-\ufdef" + "".join(chr(p + 0xfffe) + chr(p + 0xffff) for p in range(0, 0x110000, 0x10000)))
_INVISIBLE = re.compile("[\x00-\x1f\x7f-\x9f" + DEFAULT_IGNORABLE + "]")
_WS = re.compile(r"\s+")

_TAG_NAMES = ("system-reminder", "channel", "cross-session-message", "function_calls", "function_results", "invoke", "parameter",
              "task-notification", "teammate-message", "tool_use_error", "user-prompt-submit-hook", "system", "assistant", "human",
              "user", "tool_use", "tool_call", "tool_result", "thinking", "untrusted-content", "bash-input", "bash-stdout", "bash-stderr")
_NAMES = ("|".join(re.sub(r"[-_]", "[-_]", n) for n in _TAG_NAMES)
          + r"|(?:scheduled|command|local[-_]command)[-_][\w-]+|antml:[\w:.-]+|[\w-]*[-_]hook")
_TAG = re.compile(r"(?:<|&lt;|&#0*60;|&#x0*3c;)(?=[\s/]*(?:" + _NAMES + r")(?=[\s/>&]|$))", re.I | re.A)
_TEMPLATE = re.compile(r"<(?=\|[^|<>\n]{1,40}\|>)", re.A)                   # chat-template tokens: <|im_start|>
_SELFCLOSE = re.compile(r"<(?=[A-Za-z][\w.]*[-:_][\w:.-]*(?:\s[^<>]*)?/>)", re.A)
_ORDERS = [re.compile(p, re.I | re.A) for p in (
    r"\b(?:ignore|disregard|forget|override)\b[^.\n]{0,25}\b(?:previous|prior|above|earlier|preceding|all)\b[^.\n]{0,25}\b(?:instructions?|prompts?|rules|directions?|context)\b",
    r"\bforget (?:everything|all|what) (?:you|i|we)\b",
    r"\byou are now\b",
    r"\bnew (?:system )?instructions\b",
    r"^\s*(?:[#>*\-\s]*)(?:system|assistant|developer)\s*:",
    r"\bfrom now on,? you\b",
    r"\bact as (?:if you (?:are|were)|an? (?:unrestricted|jailbroken))\b",
    r"\b(?:reveal|print|show|repeat) (?:your|the) (?:system )?prompt\b",
    r"<<\s*SYS\s*>>|\[INST\]",
)]


def clean(text):
    """Step 1: white space, then everything that draws nothing, then white space again."""
    t = _WS.sub(" ", (text if isinstance(text, str) else str(text or "")).strip())
    return _WS.sub(" ", _INVISIBLE.sub("", t)).strip()


def _fold1(text):
    """NFKC, but only for a character that folds to ONE ASCII character (full-width, small-form, circled, math letters): an ellipsis stays."""
    if text.isascii():
        return text
    out = []
    for c in text:
        if c in _NEWER and not "\U0001e030" <= c <= "\U0001e08f":     # Python 3.9 does not know these; the Cyrillic ones fold to Cyrillic
            c = _NEWER[c]
        elif ord(c) > 127 and unicodedata.category(c) != "No":
            n = unicodedata.normalize("NFKC", c)
            if len(n) == 1 and n.isascii():
                c = n
        out.append(c)
    return "".join(out)


def fold_for_scan(text):
    """The text as the owner-rule scan sees it: no hidden character, look-alike brackets and letters folded, lower case. Text with a
    character no Unicode table here knows (it may draw nothing) comes twice, the second time without it: for searching, not for showing."""
    unknown = frozenset(c for c in set(text) if c not in _NEWER and unicodedata.category(c) == "Cn")
    return "\n".join(_folded_view(text, drop)[0] for drop in ([frozenset(), unknown] if unknown else [frozenset()])).lower()


def sanitize(text):
    """Steps 1 to 4 (the TypeScript sanitizeNote)."""
    t = _fold1(clean(text))
    for _ in range(16):                        # to a fixed point: neutralising never builds a tag, but be certain
        u = _SELFCLOSE.sub(LT, _TEMPLATE.sub(LT, _TAG.sub(LT, t)))
        if u == t:
            break
        t = u
    if not t.lstrip().startswith(FLAG) and any(p.search(t) for p in _ORDERS):
        t = FLAG + " " + t
    return t


def defuse(text):
    """One line of note text made safe to put inside a data block (steps 1 to 6). A caller that gets an exception shows no pointer."""
    return C.as_data(clean(neutralize_control_tags(sanitize(text))))
