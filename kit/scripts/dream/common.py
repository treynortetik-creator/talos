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


def is_private_note(path):
    """True when the note at `path` (full, or agent-relative) says `confidential:` or `archived:` (any truthy value) or cannot be
    judged, or says `status: archived`: the one rule in hooks/_talos_noteprivacy.py. `status: superseded` is NOT part of this: it
    stays a readable input and the configurable frozen rule (is_frozen) keeps its own verdicts for it. A confidential or archived note
    is never brought up unasked, so the nightly cycle neither reads it into a shard nor lists, links, quotes or queues it. A path with
    no file at it is not private (there is nothing to leak). Without the rule's module every note counts as private."""
    if NPV is None:
        return True
    full = path if os.path.isabs(path) else os.path.join(ROOT, path)
    return NPV.is_private_file(full, status="archived")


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
        return True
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
        with open(os.path.join(vault, "_guard-terms.txt"), encoding="utf-8") as fh:
            for ln in fh:
                ln = ln.strip()
                if ln and not ln.startswith("#"):
                    terms.add(ln)
    except OSError:
        pass
    return sorted({t.lower() for t in terms})


def build_name_regex(terms):
    parts = []
    for t in sorted(terms, key=len, reverse=True):
        if t in _COMMON:
            parts.append(re.escape(t) + r"(?:'s|’s)")
        else:
            parts.append(re.escape(t))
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
        return bool(self.rx and self.rx.search(line))

    def filter_text(self, text):
        """(kept_text, dropped_line_count)."""
        kept, dropped = [], 0
        for ln in text.splitlines():
            if self.hits(ln):
                dropped += 1
            else:
                kept.append(ln)
        return "\n".join(kept), dropped


# ---------- io ----------
def read(path):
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


def changelog_add(row):
    """Insert one table row directly under the header of wiki/_changelog.md (newest first). False if there is none."""
    cl = os.path.join(WIKI, "_changelog.md")
    if not os.path.isfile(cl):
        return False
    text = read(cl)
    lines = text.split("\n")
    for i, ln in enumerate(lines):
        if re.match(r"^\|[\s:|-]+\|\s*$", ln) and "-" in ln:
            lines.insert(i + 1, row)
            write(cl, "\n".join(lines))
            return True
    write(cl, text + ("" if text.endswith("\n") or not text else "\n") + row + "\n")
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
    if NPV is not None:          # the privacy rule's matcher: first word, any case, punctuation and odd Unicode forms ignored
        if any(NPV.status_starts(m.group(1), cfg["statuses"]) for m in re.finditer(r"(?mi)^status:[ \t]*(.*)$", fm)):
            return True     # and never less frozen than the old rule below (its \\s* also reads a word on the next line)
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
