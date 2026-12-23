#!/usr/bin/env python3
"""check-vault.py: PreToolUse. Ask before text from a private vault is written somewhere work-visible.

Only matters if you adopted a personal vault (`./install.sh --with-vault DIR`; see optional/personal/). Inert
otherwise, and inert if you have not written any guard terms.

HOW IT WORKS. You keep a list of terms that only appear in your private life (a family member's name, a clinic, a
hometown, an account nickname) in <vault>/_guard-terms.txt, one per line, `#` for comments. THAT FILE LIVES IN
THE VAULT, NEVER IN THIS KIT, and the kit ships none. When the agent writes or edits a file OUTSIDE the vault and
the text it is about to write contains one of your terms, the write pauses and asks you first. The vault location
is read from ~/.config/talos/vault-dir (written by the installer).

HONEST SCOPE. A tripwire at the Write/Edit/MultiEdit tools, not a fence. It does not see `cat > file` through the
shell, a chat message, or an MCP call, and it only knows the terms you listed. It catches carelessness, which is
the usual case; it does not stop a determined leak. Matching is case-insensitive on whole words, and a term is found when the
text wraps it over two lines (also inside a `#` or `//` comment), writes its apostrophe or hyphen another way, spells an accent as
two characters or leaves out one you listed, or sets it in _italics_. A line of the list may be a bullet or in quotes.
On anything unexpected it fails OPEN in a live session and CLOSED (deny) in an unattended run; an `ask` becomes a
deny when nobody is there to answer. Kill switch: check-vault.off
"""
import json
import os
import re
import sys
import unicodedata

try:
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import _talos_common as C  # noqa: E402
except Exception as _e:        # the shared helpers will not load: fail open in a live session, CLOSED when unattended
    if os.environ.get("CHRONOS_RUN") == "1" or os.environ.get("TALOS_UNATTENDED") == "1":
        _out, _code = json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny",
              "permissionDecisionReason": "Talos check-vault could not load hooks/_talos_common.py (" + type(_e).__name__ + ": " + str(_e)[:120] + ") and this run is unattended, so the action is blocked rather than allowed unchecked."}}), 2
    else:
        _out, _code = "{}", 0
    try:                       # write and flush now; a closed stdout must not become exit 120 (non-blocking) at exit
        sys.stdout.write(_out + "\n")
        sys.stdout.flush()
    except Exception:
        os._exit(_code)
    sys.exit(0)

KILL_NAME = "check-vault.off"


def vault_dir():
    cfg = os.path.join(os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config"), "talos", "vault-dir")
    try:
        with open(cfg, encoding="utf-8") as fh:
            v = fh.readline().strip()
        return os.path.realpath(os.path.expanduser(v)) if v else ""
    except OSError:
        return ""


def load_terms(vault):
    try:
        with open(os.path.join(vault, "_guard-terms.txt"), encoding="utf-8-sig") as fh:
            return [t for t in map(clean_term, fh) if t]
    except FileNotFoundError:
        return []                 # no terms file: nothing to guard (this is configuration, not an error)
    # any OTHER failure (permissions, an I/O error) propagates: guard_failed() allows it in a live session and blocks it unattended


def strings(v):
    if isinstance(v, str):
        return [v]
    if isinstance(v, list):
        return [x for i in v for x in strings(i)]
    if isinstance(v, dict):
        return [x for i in v.values() for x in strings(i)]
    return []


# ---- one block, the same in hooks/check-vault.py and scripts/dream/common.py (hooks stay standalone); test_vault_guard_spellings.py compares them
_LATIN = {"\u00f8": "o", "\u0142": "l", "\u0111": "d", "\u0131": "i", "\u00e6": "ae", "\u0153": "oe", "\u00df": "ss"}    # letters with no accent to take off
# Ordinary words that some accented names turn into without the accent. A term made only of these is found with its accents and no other way.
_ORDINARY = set("""a an the i me my he him his she her we us our it its you your they them this that these those who what when where why how
    and or but nor so if then than as at by for from in into of off on onto out over to too under up with be am is are was were been do does
    did done go goes gone went has had have can could may might must shall will would no not yes ha hi oh ah one two ten all any each few more
    most some such own same now here there again once only very just also ago ban bin bat bar ban bay bed bet big bit boy bus buy can cap car
    cat cong cow cup cut dad dan day den did die dig dim din doe dog dot dry due dung ear eat egg end era eve eye fan far fat fin fit fix fly
    fun gas get got gun guy hall ham hang hat hen hip hit hog hole home hop hot hue hung ice ill ink jam jar jet job joy key kid kin lab lad
    lag lame lane lap law lay led leg let lie lime line ling lip lit log long lose lot low mad male man map mark mat mate maze mean men met
    mine mix mom moral mud mug name nap net new nil nine none note nun nut oat odd oil old pad pal pan par pass past pat pate pay pen pet pie
    pig pile pin pit pole pop pot pro put quay rain ran rat raw ray red rib rid rim rip rob rod role rose rot row rub rug rule run sad sage
    sake sale sang sat saw say sea see set sin sit six ski sky son song sort sun table tan tang tap tax tea tell ten thin thing tie time tin
    tip toe tom ton tone top toy try tub tune van via wall wan war way web wet win won year yet zone attache blase cliche expose fiance forte
    lapse melee puree resume risque saute touche january february march april june july august september october november december""".split())
_LIST_MARK = re.compile(r"(?:[\u2022\u2023\u25e6]\s*|>\s*|(?:[-*+\u00b7\u2013\u2014]|\d{1,3}[.)])(?:\s+|$))(?:\[[ xX]?\](?:\s+|$))?")
_QUOTE_PAIRS = ('""', "''", "``", "\u201c\u201d", "\u2018\u2019", "\u201e\u201c", "\u00ab\u00bb", "**", "__")
_LINE_BREAK = r"[^\S\n]*\n[^\S\n]*(?:>[^\S\n]*)*"
_COMMENT = r"(#+(?=\s|$)|//[/!]?)"
_EMPHASIS = re.compile(r"(?P<stop>\n[^\S\n]*(?=\n)|[={}]|;(?=[^\S\n]*(?:\n|$)))|(?P<line>\n)|(?P<up>[(\[])|(?P<down>[)\]])"
                       r"|(?<!\w|[.`$/\\])(?P<open>_{1,3})(?=[^\W_]|[\"'\u201c\u2018*(\[])|(?<=[^\s_])(?P<close>_{1,3})(?!\w|[`(=])")


def clean_term(line):
    """The term on one line of _guard-terms.txt, without what a list is written with: a mark in front (`- `, `* `, `1. `, `- [ ] `, `> `),
    a pair of quotes, `*` or `_` around it, a comma or semicolon after it. '' for a line that holds no term: blank, a `#` comment, or
    only marks."""
    term, before = line.strip(), None
    if term.startswith("#") or re.fullmatch(r"[-*_=~>`\"'\s]*", term):
        return ""
    while term != before:
        before = term
        term = _LIST_MARK.sub("", term, count=1) if _LIST_MARK.match(term) else term
        term = term.rstrip(",; \t")
        if len(term) > 1 and term[0] + term[-1] in _QUOTE_PAIRS:
            term = term[1:-1].strip()
    return term


def without_accent(c):
    """The plain letter or letters people type for one accented Latin letter; any other character as it is."""
    first = unicodedata.normalize("NFD", c)[0]
    base = _LATIN.get(first.lower(), first)
    return base if base.isascii() and base.isalpha() else c


def term_pattern(term):
    """A term as a regular expression that finds it however ordinary text spells it: any one line break or run of spaces (and a quote
    mark `>` at the start of the next line) for a space, with the `_` or `*` of emphasis beside it; a curly or a straight apostrophe; any
    hyphen, also at the end of a line; and the plain letter for a listed accented one. Only that way round: a term listed without an accent
    finds no accented letter. Search every text of search_texts() with it."""
    words = unicodedata.normalize("NFC", term).split()
    fold = any("".join(without_accent(c) for c in w).lower() not in _ORDINARY for w in words)
    out = []
    for word in words:
        w = ""
        for c in word:
            plain = without_accent(c)
            if c in "'\u2019\u2018\u02bc":
                w += "['\u2019\u2018\u02bc]"
            elif c in "-\u2010\u2011\u2013\u2212":
                w += "[-\u2010\u2011\u2013\u2212](?:%s)?" % _LINE_BREAK
            elif fold and w and "\u0300" <= c <= "\u036f":        # an accent on the letter before it, with no one-character form
                w += c + "?"
            elif fold and plain != c:
                w += "(?:%s|%s)" % (c, plain)
            else:
                w += re.escape(c)
        out.append(w)
    found = (r"[_*]{0,3}(?:[^\S\n]+|%s)[_*]{0,3}" % _LINE_BREAK).join(out)
    return found if unicodedata.is_normalized("NFC", term) else "(?:%s|%s)" % (found, re.escape(term))


def without_marks(text):
    """The text with a space for each mark that can stand inside or against a name without being part of it: the `#` or `//` of a comment
    line that carries on the comment of the line above, and a pair of underscores for italics. Same length, same lines. A lone heading,
    an identifier (`my_name`, `_name`) and list items stay as they are. Two underscores are no pair when code lies between them (`=`, a
    brace, a `;` that ends a line, a bracket only opened or only closed) or more than one line break."""
    lines = text.split("\n")
    for n in range(len(lines) - 1, 0, -1):        # from the end, so the line above is still as written
        m = re.match(r"[ \t>]*" + _COMMENT, lines[n])
        if m and m.group(1) in re.findall(r"(?:^|(?<=[\s>]))" + _COMMENT, lines[n - 1]):
            lines[n] = lines[n][:m.start(1)] + " " * len(m.group(1)) + lines[n][m.end(1):]
    text = "\n".join(lines)
    chars, opened, depth, line = list(text), [], 0, 0        # opened: (start, end, bracket depth, line) of each `_` that may start italics
    for m in _EMPHASIS.finditer(text):
        kind = m.lastgroup
        if kind == "stop":
            opened = []
            line += m.group(0).count("\n")
        elif kind == "line":
            line += 1
        elif kind == "up":
            depth += 1
        elif kind == "down":
            depth -= 1
            while opened and opened[-1][2] > depth:
                opened.pop()
        elif kind == "open":
            opened.append((m.start(), m.end(), depth, line))
        else:
            left = m.end() - m.start()
            while left > 0 and opened and opened[-1][2] == depth and line - opened[-1][3] <= 1:
                a, b = opened.pop()[:2]
                chars[a:b] = " " * (b - a)
                chars[m.start():m.end()] = " " * (m.end() - m.start())
                left -= b - a
    return "".join(chars)


def search_texts(text):
    """The spellings of a text to look for a term in, all with the same lines: with each accent joined to its letter, and as written (a
    name listed without an accent is found when the accent is a character of its own); each with its marks and without them."""
    out = []
    for t in (unicodedata.normalize("NFC", text), text):
        if t not in out:
            out += [b for b in dict.fromkeys((t, without_marks(t))) if b not in out]
    return out
# ---- end of the shared block


def main():
    C.arm_guard_timeout("check-vault")
    if C.killed(KILL_NAME):
        C.allow()
        return
    vault = vault_dir()
    if not vault and not C.killed(KILL_NAME):
        # A vault the installer made carries a .talos-vault marker. If one sits in the usual place but nothing records it, this
        # guard is silently doing nothing: say so once per call, on stderr (the hook's answer on stdout stays valid JSON).
        guess = os.path.join(os.path.expanduser("~"), "private-agent-vault")
        if os.path.isfile(os.path.join(guess, ".talos-vault")):
            sys.stderr.write("check-vault: %s looks like your vault but ~/.config/talos/vault-dir does not name it, so nothing is guarded. "
                             "Re-run ./install.sh --with-vault %s to record it.\n" % (guess, guess))
    if not vault or not os.path.isdir(vault):
        C.allow()
        return
    terms = load_terms(vault)
    if not terms:
        C.allow()
        return
    d = C.read_stdin()
    ti = d.get("tool_input") or {}
    path = ti.get("file_path") or ti.get("path") or ti.get("notebook_path") or ""
    if not isinstance(path, str) or not path:
        C.allow()
        return
    full = os.path.realpath(path if os.path.isabs(path) else os.path.join(os.getcwd(), os.path.expanduser(path)))
    if full == vault or full.startswith(vault + os.sep):
        C.allow()                 # writing inside the vault is the point of the vault
        return
    payload = {k: v for k, v in ti.items() if k not in ("file_path", "path", "notebook_path", "old_string")}
    texts = search_texts("\n\n".join(strings(payload)))     # content, new_string, edits[].new_string, ...: every string, whole
    hits = []
    for t in terms:
        # `_` may touch a term of two or more words on either side; one word needs the same on both, else it is an identifier (`_mark`)
        near, after = ("_{0,3}", "_{0,3}") if len(t.split()) > 1 else ("(_{0,3})", r"\1")
        rx = re.compile(r"(?<!\w)" + near + term_pattern(t) + after + r"(?!\w)", re.I)
        if any(rx.search(x) for x in texts):
            hits.append(t)
    if not hits:
        C.allow()
        return
    C.log_jsonl("vault-guard.jsonl", {"event": "ask", "target": os.path.relpath(full, C.ROOT) if full.startswith(C.ROOT + os.sep) else "(outside agent folder)", "n": len(hits)})
    C.say(C.pretool_json("ask", (
        "This write contains %d term%s from your personal vault's guard list (%s) and its destination is outside "
        "the vault:\n  %s\n\nPersonal-vault content may be used as context but must never be copied into work notes, "
        "commits, documents or messages. Allow it only if you are sure this text is not private."
        % (len(hits), "" if len(hits) == 1 else "s", ", ".join(hits[:5]), path))), True)


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        C.guard_failed("check-vault", e)
