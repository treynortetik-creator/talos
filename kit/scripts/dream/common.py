"""Shared helpers for the nightly dream cycle (collect / verify_quotes / apply / revert / digest / budget).

The dream cycle CONNECTS and FLAGS; it never rewrites. Only `## Related` links are ever applied automatically;
everything else goes to memory/dream/QUEUE.md for a human to decide. Exception, OFF unless a switch file exists: up to a few checked, high
confidence prose corrections a night (see is_frozen / dream_config below, apply.process_corrections). See setup/dream-cycle.md.

The agent folder is derived from this file's location (<agent>/scripts/dream/common.py); there is no environment
variable that can point it somewhere else. Standard library only, Python 3.9 compatible.
"""
import datetime
import errno
import fnmatch
import hashlib
import hmac
import json
import os
import re
import shutil
import stat
import sys
import time
import unicodedata

try:        # the agent folder, not the folder above this file (that is a plugin release in the plugin layout)
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    from _agent_root import agent_root
    ROOT = agent_root(__file__, 2)
except ImportError:        # a lone copy of this file with no helper beside it: the old rule
    ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.realpath(__file__))))
try:        # the one privacy rule for notes (scripts/_notepriv.py loads hooks/_talos_noteprivacy.py): confidential, archived, undecidable
    import _notepriv as NPV
except ImportError:        # a lone copy with no helper beside it: every note counts as private (fail closed)
    NPV = None
MEM = os.path.join(ROOT, "memory")
try:        # where the wiki is: wiki/, or memory/wiki/ on a layout-2 agent (one resolver, scripts/_talos_layout.py)
    from _talos_layout import paths as _layout_paths
    WIKI = _layout_paths(ROOT)["wiki"]
except ImportError:        # a lone copy with no helper beside it: the old rule
    WIKI = os.path.join(ROOT, "wiki")
WIKI_REL = os.path.relpath(WIKI, ROOT).replace(os.sep, "/")        # "wiki", or "memory/wiki" on a layout-2 agent
# the folders whose changes the nightly cycle looks at (a layout-2 wiki is inside memory/, which is one already)
TOPS = ("memory",) if WIKI_REL.startswith("memory/") else (WIKI_REL, "memory")
DREAM = os.path.join(MEM, "dream")
QUEUE = os.path.join(DREAM, "QUEUE.md")
QUEUE_ONLY = os.path.join(DREAM, "QUEUE-ONLY")
TIMELINE_MARK = "<!-- TIMELINE:APPEND-ONLY -->"

DAILY_RE = re.compile(r"^memory/\d{4}-\d{2}-\d{2}\.md$")
SKIP_BASENAMES = {"index.md", "readme.md", "claude.md", "contributing.md"}
SKIP_DIR_PARTS = {"examples", "_archive", ".git", "node_modules"}


def today():
    """The LOCAL calendar date (the machine's clock), as YYYY-MM-DD."""
    return datetime.date.today().isoformat()


def run_dir(date=None):
    return os.path.join(DREAM, date or today())


def rel(path):
    return os.path.relpath(path, ROOT).replace(os.sep, "/")


def is_personal_path(path):
    """True if ANY component of the path (or of its realpath) is 'personal'. Hard exclude, case-insensitive."""
    for p in (path, os.path.realpath(path)):
        if "personal" in re.split(r"[\\/]+", p.lower()):
            return True
    return False


def is_env_path(path):
    return os.path.basename(path).lower().startswith(".env")


def front_of(text):
    """The frontmatter text of a note ('' when it has none), read by the one splitter (a BOM, CRLF, spaces or tabs after the fence)."""
    if NPV is None:
        m = re.match(r"^\ufeff?---[ \t]*\r?\n(.*?)\r?\n---[ \t]*(?:\r?\n|$)", text or "", re.S)
        return m.group(1) if m else ""
    return NPV.front_of(text)


def marked_folder(path):
    """A folder mark hides the whole branch, even when the mark is a broken link."""
    folder = os.path.dirname(os.path.abspath(path))
    while True:
        if os.path.lexists(os.path.join(folder, ".talos-private")):
            return True
        parent = os.path.dirname(folder)
        if folder == ROOT or parent == folder:
            return False
        folder = parent


def is_private_note(path):
    """True when the note at `path` (full, or agent-relative) says `confidential:` or `archived:` (any truthy value) or cannot be
    judged, or says `status: archived`: the one rule in hooks/_talos_noteprivacy.py. `status: superseded` is NOT part of this: it
    stays a readable input and the configurable frozen rule (is_frozen) keeps its own verdicts for it. A confidential or archived note
    is never brought up unasked, so the nightly cycle neither reads it into a shard nor lists, links, quotes or queues it. A path with
    no file at it is not private (there is nothing to leak). Without the rule's module every note counts as private."""
    if NPV is None:
        return True
    full = path if os.path.isabs(path) else os.path.join(ROOT, path)
    return marked_folder(full) or NPV.is_private_file(full, status="archived")


def archived_status_only(path):
    """True for a note that is private ONLY because its status says archived (not confidential, not an `archived:` field): the frozen
    verdicts keep calling that one frozen."""
    if NPV is None:
        return False
    full = path if os.path.isabs(path) else os.path.join(ROOT, path)
    return NPV.is_private_file(full, status="archived") and not NPV.is_private_file(full, status=False)


def allowed_input(relpath):
    """relpath is agent-folder-relative. True only for wiki notes and memory/YYYY-MM-DD.md daily logs, and for a wiki note only when it
    is not private (is_private_note). A daily log has no frontmatter and no privacy field."""
    r = relpath.replace(os.sep, "/")
    if is_personal_path(os.path.join(ROOT, r)) or is_env_path(r):
        return False
    base = os.path.basename(r).lower()
    if DAILY_RE.match(r):
        return not marked_folder(os.path.join(ROOT, r))
    if not r.startswith(WIKI_REL + "/") or not base.endswith(".md"):
        return False
    if base.startswith("_") or base in SKIP_BASENAMES:
        return False
    if set(r.lower().split("/")[:-1]) & SKIP_DIR_PARTS:
        return False
    return not is_private_note(r)


def readable_text(rel, wiki_only=False):
    """The text of an agent-relative note, or None when the dream cycle may not read it: not an allowed input, a private or
    personal path (also through a link), a `..` part, a path outside the agent folder, or no such file. `wiki_only` leaves out
    daily logs. Every check that opens a note for a verdict, a list or a recheck goes through here."""
    r = str(rel or "").replace(os.sep, "/")
    if not r or r.startswith("/") or ".." in r.split("/") or not allowed_input(r):
        return None
    if wiki_only and not r.startswith(WIKI_REL + "/"):
        return None
    full = os.path.join(ROOT, r)
    real = os.path.realpath(full)
    if not real.startswith(os.path.realpath(ROOT) + os.sep) or is_personal_path(full) or not os.path.isfile(real):
        return None
    return read(full)


def kind_of(relpath):
    return "daily-log" if DAILY_RE.match(relpath.replace(os.sep, "/")) else "wiki"


# ---------- text normalisation (quote matching) ----------
_QUOTES = {"‘": "'", "’": "'", "“": '"', "”": '"', "–": "-", "—": "-", "−": "-"}


def norm(s):
    s = unicodedata.normalize("NFKC", s or "")
    for a, b in _QUOTES.items():
        s = s.replace(a, b)
    return re.sub(r"\s+", " ", s).strip()


# ---------- personal-name filter (built from an OPTIONAL private vault; never reads vault note contents) ----------
_STOP = {"and", "the", "of", "a", "an"}
_COMMON = {"monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
           "january", "february", "march", "april", "may", "june", "july", "august", "september", "october",
           "november", "december"}                  # a first name that is also a weekday or month: possessive form only


def vault_dir():
    """The optional private vault, from <config>/talos/vault-dir. '' when none is configured (the usual case)."""
    cfg = os.path.join(os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config"), "talos", "vault-dir")
    try:
        with open(cfg, encoding="utf-8") as fh:
            v = fh.readline().strip()
        v = os.path.realpath(os.path.expanduser(v)) if v else ""
        return v if v and os.path.isdir(v) else ""
    except OSError:
        return ""


def name_terms(vault=None):
    """Lower-cased terms to keep out of the model's view: the FILENAMES under <vault>/people/ plus the lines of
    <vault>/_guard-terms.txt. Nothing inside a vault note is ever opened. No vault configured -> []."""
    vault = vault_dir() if vault is None else vault
    if not vault:
        return []
    terms = set()
    try:
        names = os.listdir(os.path.join(vault, "people"))
    except OSError:
        names = []
    for fn in names:
        if not fn.endswith(".md") or fn.startswith("_") or fn.lower() in ("index.md", "readme.md"):
            continue
        for chunk in fn[:-3].split("-and-"):
            toks = [t for t in chunk.split("-") if t and t not in _STOP]
            if not toks:
                continue
            if len(toks) >= 2:
                terms.add(" ".join(toks))
            if len(toks[0]) >= 3:
                terms.add(toks[0])
    try:
        with open(os.path.join(vault, "_guard-terms.txt"), encoding="utf-8-sig") as fh:
            for ln in fh:
                term = clean_term(ln)
                if term:
                    terms.add(term)
    except OSError:
        pass
    return sorted({t.lower() for t in terms})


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


def build_name_regex(terms):
    parts = []
    for t in sorted(terms, key=len, reverse=True):
        if t in _COMMON:
            parts.append(term_pattern(t) + r"(?:'s|’s)")
        else:
            parts.append(term_pattern(t))
    if not parts:
        return None
    return re.compile(r"(?<![A-Za-z])(?:" + "|".join(parts) + r")(?![A-Za-z])", re.I)


class NameFilter:
    def __init__(self, terms=None):
        self.terms = terms if terms is not None else name_terms()
        self.rx = build_name_regex(self.terms)

    def hits(self, line):
        if "memory/personal" in line or "personal vault" in line.lower():
            return True
        return bool(self.rx and any(self.rx.search(x) for x in search_texts(line)))

    def filter_text(self, text):
        """(kept_text, dropped_line_count). A term wrapped over two lines drops both."""
        kept, dropped = [], 0
        lines = text.splitlines()
        wrapped = set()
        if self.rx:
            for body in search_texts("\n".join(lines)):        # the same lines in each
                first = seen = 0
                m = self.rx.search(body)
                while m:
                    first += body.count("\n", seen, m.start())
                    seen = m.start()
                    wrapped.update(range(first, first + m.group(0).count("\n") + 1))
                    m = self.rx.search(body, m.start() + 1)        # not from its end: two terms may share a word
        for n, ln in enumerate(lines):
            if n in wrapped or self.hits(ln):
                dropped += 1
            else:
                kept.append(ln)
        return "\n".join(kept), dropped


# ---------- io ----------
NOT_UTF8 = "cannot be read as UTF-8 text"


def read(path):
    """The text to LOOK at: bytes that are not UTF-8 are replaced and line endings become LF, so a file is never written back from it
    (read_exact is for that)."""
    try:
        with open(path, encoding="utf-8", errors="replace") as fh:
            return fh.read()
    except OSError:
        return ""


def write(path, text):
    """Atomic: the text goes to a temp file in the same folder, is flushed to disk, and only then replaces `path`. A full disk or a
    crash part way leaves the old file whole (or no file), never a cut-short one."""
    if os.path.islink(path):
        path = os.path.realpath(path)
    d = os.path.dirname(path)
    os.makedirs(d, exist_ok=True)
    tmp = os.path.join(d, ".%s.tmp-%d" % (os.path.basename(path), os.getpid()))
    try:
        with open(tmp, "w", encoding="utf-8", newline="") as fh:
            fh.write(text)
            fh.flush()
            os.fsync(fh.fileno())
        if os.path.exists(path):
            shutil.copymode(path, tmp)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise


class QueueLock(object):
    """An exclusive flock on `.<name>.lock` beside the queue file (QUEUE.md), held while the night run rechecks the queue and appends
    to it, so two dream runs never rewrite it together. It does NOT stop an editor or a sync client, which never take it: the
    recheck also re-reads the queue right before it rewrites it (recheck_queue.recheck_file). The wait is bounded; a lock that
    cannot be used (a link there, not a plain file, a read-only folder, the wait ran out) is said in one line on stdout and the
    run goes on without it. The file is 0600, a link is never followed, and the descriptor is not inherited by child processes."""

    def __init__(self, qpath, wait=20.0):
        self.path = os.path.join(os.path.dirname(qpath), ".%s.lock" % os.path.basename(qpath))
        self.wait = wait
        self.fd = None

    def take(self):
        fd = None
        try:
            import fcntl
            os.makedirs(os.path.dirname(self.path), exist_ok=True)
            fd = os.open(self.path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0), 0o600)
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                raise OSError(errno.EINVAL, "not a regular file")
            end = time.monotonic() + self.wait
            while True:
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except (BlockingIOError, PermissionError):
                    if time.monotonic() >= end:
                        raise OSError(errno.EAGAIN, "another run holds it")
                    time.sleep(0.1)
            self.fd = fd
            return True
        except (OSError, ImportError) as e:
            if fd is not None:
                try:
                    os.close(fd)
                except OSError:
                    pass
            print("queue lock not used (%s); the queue is still re-read before it is rewritten" % (getattr(e, "strerror", None) or type(e).__name__))
            return False

    def release(self):
        if self.fd is not None:
            try:
                os.close(self.fd)              # closing the descriptor drops the flock
            except OSError:
                pass
            self.fd = None


def jload(path, default=None):
    try:
        with open(path, encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:
        return default


def jdump(obj, path):
    write(path, json.dumps(obj, indent=1, ensure_ascii=False))


def wiki_slugs():
    """slug -> [paths] for every md under wiki/ (underscore files included, for link resolution). A personal/ folder is never walked."""
    out = {}
    for root, dirs, files in os.walk(WIKI):
        dirs[:] = [d for d in dirs if not d.startswith(".") and d.lower() != "personal"]
        for fn in files:
            if fn.endswith(".md"):
                out.setdefault(fn[:-3], []).append(os.path.join(root, fn))
    return out


def fold_endings(text):
    """The text with every line ending (CRLF, or a lone CR) as LF: what the rules that look at lines work on."""
    return text.replace("\r\n", "\n").replace("\r", "\n")


def edit_lines(raw, edit):
    """`raw` (read_exact) with the one change `edit` makes to its LF form. Only the changed stretch is written, in the line ending the
    text uses most; every other character, line endings included, stays as it was."""
    old = fold_endings(raw)
    new = edit(old)
    if raw == old or new == old:
        return new if new != old else raw
    a = len(os.path.commonprefix([old, new]))
    room = min(len(old), len(new)) - a
    b = len(os.path.commonprefix([old[::-1][:room], new[::-1][:room]]))
    pairs = [m.start() - i for i, m in enumerate(re.finditer("\r\n", raw))]      # where each CRLF is in the LF form
    at = lambda k: k + sum(1 for p in pairs if p < k)                            # noqa: E731  a place in the LF form -> the same place in raw
    n = {"\r\n": len(pairs), "\n": raw.count("\n") - len(pairs), "\r": raw.count("\r") - len(pairs)}
    nl = max(n, key=n.get)
    return raw[:at(a)] + new[a:len(new) - b].replace("\n", nl) + raw[at(len(old) - b):]


def changelog_add(row):
    """Insert one table row directly under the header of wiki/_changelog.md (newest first), its own line endings kept. False if there is
    none, or if it is not UTF-8 text: then it is left alone and one line says so."""
    cl = os.path.join(WIKI, "_changelog.md")
    if not os.path.isfile(cl):
        return False
    raw = read_exact(cl)
    if raw is None:
        print("%s %s, so it was left as it is and this row was not added: %s" % (rel(cl), NOT_UTF8, row))
        return False

    def add(text):
        lines = text.split("\n")
        for i, ln in enumerate(lines):
            if re.match(r"^\|[\s:|-]+\|\s*$", ln) and "-" in ln:
                lines.insert(i + 1, row)
                return "\n".join(lines)
        return text + ("" if text.endswith("\n") or not text else "\n") + row + "\n"
    write(cl, edit_lines(raw, add))
    return True


# ---------- seal: proof that verified.json came out of verify_quotes.py ----------
def state_dir():
    base = os.environ.get("XDG_STATE_HOME") or os.path.expanduser("~/.local/state")
    return os.path.join(base, "talos", "%s-%s" % (os.path.basename(ROOT) or "agent", hashlib.sha1(ROOT.encode("utf-8")).hexdigest()[:8]))


def seal_key():
    """A random per-agent key kept in the state folder, OUTSIDE the agent folder. The restricted nightly job can read
    and write only inside the agent folder, so the model cannot learn it. None when the state folder is unwritable."""
    path = os.path.join(state_dir(), "dream-seal.key")
    try:
        with open(path, "rb") as fh:
            k = fh.read().strip()
        if k:
            return k
    except OSError:
        pass
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        k = os.urandom(32).hex().encode()
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "wb") as fh:
            fh.write(k)
        return k
    except FileExistsError:
        return seal_key()
    except OSError:
        return None


def seal_of(run):
    """HMAC of <run>/verified.json bound to the run date; None if there is no key or no file."""
    key = seal_key()
    try:
        with open(os.path.join(run, "verified.json"), "rb") as fh:
            body = fh.read()
    except OSError:
        return None
    if not key:
        return None
    return hmac.new(key, os.path.basename(os.path.normpath(run)).encode() + b"|" + body, hashlib.sha256).hexdigest()


def write_seal(run):
    p = os.path.join(run, "verify-summary.json")
    d = jload(p, {}) or {}
    d["seal"] = seal_of(run)
    jdump(d, p)
    return d["seal"]


def seal_ok(run):
    want = (jload(os.path.join(run, "verify-summary.json"), {}) or {}).get("seal")
    got = seal_of(run)
    return bool(want and got and hmac.compare_digest(str(want), got))


# ---------- switches and settings (kept in the STATE folder, outside what the restricted night job may write) ----------
DEFAULT_CONFIG = {
    "corrections": {"cap": 5, "target_folders": None, "evidence_folders": None, "max_added": 400},     # None = the wiki folder / the wiki and the daily logs
    "frozen": {"folders": [], "age_folders": None, "dated_name_days": 0, "untouched_days": 0, "statuses": ["superseded", "archived", "retired"]},
}


def config_path():
    return os.path.join(state_dir(), "dream-config.json")


def corrections_flag():
    """Prose corrections are applied ONLY while this file exists. Nothing creates it but `corrections_switch.py on`."""
    return os.path.join(state_dir(), "dream-corrections.on")


def _int(v, default, lo, hi):
    return v if isinstance(v, int) and not isinstance(v, bool) and lo <= v <= hi else default


def _strs(v, default):
    return [x.strip().replace(os.sep, "/") for x in v if isinstance(x, str) and x.strip()] if isinstance(v, list) else default


def dream_config():
    """The settings, each key checked on its own: a missing or wrong-typed value falls back to its safe default. The file is
    <state folder>/dream-config.json: {"corrections": {"cap": 5, "target_folders": [...], "evidence_folders": [...]},
    "frozen": {"folders": ["wiki/reviews/*"], "age_folders": ["wiki/meetings/*"], "dated_name_days": 0, "untouched_days": 0,
    "statuses": [...]}}. A day count of 0 means that rule is off; the two day rules apply only to notes in `age_folders` (when not
    given: in `folders`)."""
    raw = jload(config_path(), {})
    raw = raw if isinstance(raw, dict) else {}
    c, f = raw.get("corrections"), raw.get("frozen")
    c, f = c if isinstance(c, dict) else {}, f if isinstance(f, dict) else {}
    d = DEFAULT_CONFIG
    sts = [x.lower() for x in _strs(f.get("statuses"), d["frozen"]["statuses"]) if re.fullmatch(r"[A-Za-z-]+", x)]
    return {"corrections": {"cap": _int(c.get("cap"), d["corrections"]["cap"], 0, 50),
                            "target_folders": _strs(c.get("target_folders"), None),
                            "evidence_folders": _strs(c.get("evidence_folders"), None),
                            "max_added": _int(c.get("max_added"), d["corrections"]["max_added"], 0, 100000)},
            "frozen": {"folders": _strs(f.get("folders"), []), "age_folders": _strs(f.get("age_folders"), None),
                       "dated_name_days": _int(f.get("dated_name_days"), 0, 0, 36500),
                       "untouched_days": _int(f.get("untouched_days"), 0, 0, 36500),
                       "statuses": sts or d["frozen"]["statuses"]}}


def _now():
    raw = os.environ.get("TALOS_RECALL_TODAY", "").strip()      # the same fixed-date switch the stale list uses
    try:
        if re.match(r"^\d{4}-\d{2}-\d{2}$", raw):
            return time.mktime(datetime.date.fromisoformat(raw).timetuple()) + 43200
    except (ValueError, OverflowError):
        pass
    return time.time()


def is_frozen(rel, text=None, now=None):
    """THE one frozen rule (the queue recheck, the queue gate, the link step and the corrections all ask it). True when the note is
    in a configured folder pattern, has a dated name older than `dated_name_days`, was last touched more than `untouched_days` ago,
    or its frontmatter `status:` is one of the configured words (superseded, archived, retired), or the note is private (confidential or
    archived, any truthy value: is_private_note), which freezes it for good. With no settings only the status and privacy rules are on. `rel` is agent-relative ('' when only the text is known); `text` is the note's text, read from `rel` when not given."""
    cfg = dream_config()["frozen"]
    r = str(rel or "").replace(os.sep, "/")
    now = _now() if now is None else now
    if r:
        for pat in cfg["folders"]:
            if fnmatch.fnmatch(r, pat) or fnmatch.fnmatch(r, pat.rstrip("/") + "/*"):
                return True
        # the two age rules look only inside the folders named for them (`age_folders`, else `folders`): never at the whole wiki, whose
        # oldest notes are the ones most likely to hold a stale fact
        scope = cfg["age_folders"] if cfg["age_folders"] is not None else cfg["folders"]
        aged = any(fnmatch.fnmatch(r, pat) or fnmatch.fnmatch(r, pat.rstrip("/") + "/*") for pat in scope)
        ds = re.findall(r"\d{4}-\d{2}-\d{2}", os.path.basename(r))
        if aged and cfg["dated_name_days"] and ds:
            try:
                if now - time.mktime(datetime.date.fromisoformat(ds[-1]).timetuple()) > cfg["dated_name_days"] * 86400:
                    return True
            except (ValueError, OverflowError):
                pass
        full = os.path.join(ROOT, r)
        if aged and cfg["untouched_days"]:
            try:
                if now - os.path.getmtime(full) > cfg["untouched_days"] * 86400:
                    return True
            except OSError:
                pass
        if is_private_note(full):
            return True
        if text is None and not is_personal_path(full):
            text = read(full)
    if text and NPV is not None and NPV.is_private_text(text, status="archived"):
        return True
    fm = front_of(text)
    if not fm:
        return False
    if NPV is not None and NPV.module() is not None:
        # only the header's own top-level `status:` counts (a word after it, on the next line, in an Obsidian list or a flow list): never a
        # nested task's status, and never text inside a quoted value. The privacy rule's matcher: first word, any case, punctuation ignored.
        return any(NPV.status_starts(w, cfg["statuses"]) for w in NPV.top_status_words(text))
    return bool(re.search(r"(?mi)^status:\s*[\"']?(%s)\b" % "|".join(re.escape(s) for s in cfg["statuses"]), fm))


def plain_note_path(rel, folders=None):
    """The full path of an agent-relative wiki note that may be EDITED, else None: relative, no `..`, an allowed input under the wiki
    (so never personal, `_` bookkeeping, index, README, the archive, or a daily log), inside `folders` when given, a regular file, and
    NOT reached through a link (the file or any folder above it): the resolved path must be the plain one."""
    r = str(rel or "").replace(os.sep, "/")
    if not r or r.startswith("/") or ".." in r.split("/") or not r.startswith(WIKI_REL + "/") or not allowed_input(r):
        return None
    if folders is not None and not any(r.startswith(f.rstrip("/") + "/") for f in folders):
        return None
    full = os.path.join(ROOT, r)
    if os.path.realpath(full) != os.path.join(os.path.realpath(ROOT), *r.split("/")) or os.path.islink(full) or not os.path.isfile(full):
        return None
    return full


def read_exact(path):
    """The text with its line endings exactly as on disk (CRLF stays CRLF), or None when unreadable or not valid UTF-8 (such a note is
    never edited, since writing it back could change bytes)."""
    try:
        with open(path, "rb") as fh:
            return fh.read().decode("utf-8")
    except (OSError, UnicodeDecodeError):
        return None


def write_plain(path, text):
    """Replace an existing regular file atomically (temp file in the same folder, fsync, rename) and NEVER through a link: a link at
    `path` raises. Keeps the file's mode; writes the text byte for byte (no newline translation). A failure leaves the old file whole and
    no temp file behind."""
    st = os.lstat(path)
    if not stat.S_ISREG(st.st_mode):
        raise OSError(errno.EINVAL, "not a plain file: %s" % os.path.basename(path))
    d = os.path.dirname(path)
    tmp = os.path.join(d, ".%s.tmp-%d" % (os.path.basename(path), os.getpid()))
    try:
        os.unlink(tmp)
    except OSError:
        pass
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0), 0o600)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(text.encode("utf-8"))
            fh.flush()
            os.fchmod(fh.fileno(), stat.S_IMODE(st.st_mode))
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    except BaseException:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise


def corr_key(file, old):
    """The identity of a correction: the note and the old text with line endings and spacing evened out (a CRLF or extra-space copy is the same one)."""
    return (str(file or ""), norm(str(old if isinstance(old, str) else "")))


def same_correction(key, earlier):
    """True when `key` (corr_key) matches an earlier one: equal, or one old text holds the other (the same sentence, cut differently)."""
    f, o = key
    return bool(o) and any(f == ef and eo and (o in eo or eo in o) for ef, eo in earlier)


def history_path():
    return os.path.join(state_dir(), "dream-corrections.log")


def history_add(op, file, old):
    """Append `applied` or `reverted` for a correction to the log in the STATE folder (the night job cannot write there). Append-only."""
    try:
        os.makedirs(state_dir(), exist_ok=True)
        fd = os.open(history_path(), os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        with os.fdopen(fd, "a", encoding="utf-8") as fh:
            fh.write(json.dumps({"op": op, "file": file, "old": old}) + "\n")
            fh.flush()
            os.fsync(fh.fileno())
        return True
    except OSError:
        return False


def corr_seal(date, e):
    """HMAC (the same key as the verified.json seal) over a ledger correction's fields and the run date; None without a key. The night job
    can write the ledger but not this key, so it cannot make a record revert.py will act on."""
    key = seal_key()
    if not key:
        return None
    fields = ("id", "file", "old", "new", "old_x", "new_x", "evidence_path", "evidence_date", "before_sha", "after_sha", "preimage")
    body = json.dumps({k: e.get(k) for k in fields}, sort_keys=True, ensure_ascii=True).encode("utf-8")
    return hmac.new(key, b"corr|" + str(date).encode() + b"|" + body, hashlib.sha256).hexdigest()


def corr_seal_ok(date, e):
    want, got = e.get("seal"), corr_seal(date, e)
    return bool(isinstance(want, str) and got and hmac.compare_digest(want, got))


def earlier_corrections(run):
    """{corr_key} of every correction EVER applied or reverted: the `corrections` of every run folder's applied.json AND applied.reverted.json
    (the night job can write those), plus the append-only log in the state folder (it cannot). A reverted correction is never applied again."""
    out = set()
    try:
        with open(history_path(), encoding="utf-8") as fh:
            for line in fh:
                try:
                    h = json.loads(line)
                except ValueError:
                    continue
                if isinstance(h, dict):
                    out.add(corr_key(h.get("file"), h.get("old")))
    except OSError:
        pass
    root = os.path.dirname(os.path.abspath(run))
    try:
        names = sorted(os.listdir(root))
    except OSError:
        return out
    for n in names:
        for fn in ("applied.json", "applied.reverted.json"):
            led = jload(os.path.join(root, n, fn), None)
            if isinstance(led, dict) and isinstance(led.get("corrections"), list):
                out.update(corr_key(e.get("file"), e.get("old")) for e in led["corrections"] if isinstance(e, dict))
    return out
