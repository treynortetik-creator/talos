"""_talos_noteprivacy.py: the gazetteer's rule for "is this note private?". Not a hook itself; nothing registers it.

A confidential or archived note is never brought up unasked. Only code that pushes a note into a conversation, a brief, a report or
a notification on its own has to skip these notes, and each of these asks this module (directly, or through scripts/_notepriv.py):
  - the gazetteer (scripts/wiki-gazetteer.py) and the memory reflex that reads it (memory-reflex.py here, memory/reflex.ts in the bridge,
    which also refuse a gazetteer file of an older `format`);
  - the deep-dive slate (scripts/deep-dive-select.py), which the weekly wiki check prints;
  - the nightly dream cycle (scripts/dream/: collect, stale_check, apply, verify_quotes and recheck_queue, through common.allowed_input
    and common.is_frozen);
  - the morning brief's list of readable notes (scripts/brief-notes.py);
  - the findings printed into the session-start block, the weekly check, a brief and the dream shards (scripts/wiki-lint.py --hide-private).
recall.py, wiki-search, wiki-index, mem_index and memory_note_read answer a direct question from the owner's own agent, so they keep
finding these notes on purpose, and so does a plain `wiki-lint.py` run by hand. A new caller that pushes note text or names unasked
belongs in the list above.

A note is kept out of the gazetteer when its frontmatter says `confidential:` or `archived:` with any truthy value
(true, yes, on, 1; any case; quoted or not), or has `status: superseded|archived`. The rule FAILS CLOSED:

  - a value that is not clearly "no" (false, no, off, 0, null, empty) counts as yes;
  - a file that opens with a fence (after a BOM and blank lines) but whose block does not close, or does not parse as a
    mapping (or PyYAML is not installed), is judged by an allow-list (block_undecided): private unless every line is tied to a
    plain top-level key that is not confidential, archived or status, and any privacy or status line found that way counts;
  - a file whose block cannot be judged at all (an unclosed block cut off by the read limit, a block that is not read as a
    mapping and has no key lines) is private.
  - UTF-16 and UTF-32 files (with or without a BOM) are decoded before any of this.

A file with no opening fence has no frontmatter, so no privacy field: it is not private. split_frontmatter() is the one splitter for
readers that only want a date, a status or a title (a BOM, CRLF and spaces after the fence all accepted). Python 3.9, standard library
only (PyYAML is used when installed).
"""
import re
import unicodedata

try:
    import yaml
except ImportError:  # pragma: no cover
    yaml = None

READ_LIMIT = 65536          # bytes read from a note; a block still open at the limit cannot be judged
UNDECIDED = "_talos_undecided"      # key set in the returned fields when the note could not be judged
ENTRIES = "_talos_entries"          # key set when the block was read line by line: every (key, value) pair found, at any depth
PRIVATE_KEYS = ("confidential", "archived")
PRIVATE_STATUS = {"superseded", "archived"}
_NO = {"", "false", "no", "off", "0", "null", "~", "none"}
_KEYLINE = re.compile(r"^([A-Za-z_][\w-]*)[ \t]*:[ \t]*(.*?)[ \t\r]*$")
# a top-level `key: value` line: any key text that does not open with a YAML indicator (quote, `-`, `?`, `[`, `{`, `&`...)
_TOPKEY = re.compile(r"""^([^\s#\-?:!&*'"\[\]{}|>%@`,][^:]*?)[ \t]*:(.*)$""")
_ANYKEY = re.compile(r"""^[ \t]*(?:-[ \t]+)*["']?([^:"'\n]+?)["']?[ \t]*:(.*)$""")       # a key at any indent, or as a list item
_FLOWPAIR = re.compile(r"""[{,\[][ \t]*["']?([^:,{}\[\]"']+?)["']?[ \t]*:(?=[ \t]*([^,}\]]*))""")      # a key inside a flow mapping or list `{a: b}`, `[a: b]`
_MERGE_WORDS = re.compile(r"confidential|archived|superseded|status", re.I)
_WATCHED = PRIVATE_KEYS + ("status",)


class Dup(list):
    """The values of a privacy or status key written more than once in the same block (a parser keeps only the last of them)."""


class _Unreadable:
    """A value the line reader cannot judge (folded, tagged, aliased, a list or mapping, a continuation, a bad quote): counts as yes."""
    def __repr__(self):
        return "<unreadable>"


UNREADABLE = _Unreadable()


def _norm(s):
    """A key or value in one form: NFKC, case-folded, no format characters (zero-width, soft hyphen, BOM), no outer space (NBSP too)."""
    t = unicodedata.normalize("NFKC", str(s)).casefold()
    return "".join(c for c in t if unicodedata.category(c) != "Cf").strip()


def _nv(v):
    """A field value for comparing: _norm() and no quotes around it."""
    return _norm(v).strip("\"'").strip()


def status_starts(v, words):
    """Does a status value START with one of `words` (a whole word, any case, quotes and punctuation before it ignored)? The one rule for
    `status: superseded by [[x]]`, `Superseded.` and `archived, living`: shared with the dream cycle's frozen rule (common.is_frozen)."""
    alt = "|".join(re.escape(_norm(w)) for w in words)
    return bool(alt) and re.match(r"[\W_]*(?:%s)\b" % alt, _nv(v)) is not None


def is_truthy(v):
    """Does a field value say yes? Anything that is not clearly no counts as yes (fail closed)."""
    if v is None:
        return False
    if isinstance(v, Dup):
        return any(is_truthy(x) for x in v)
    if isinstance(v, bool):
        return v
    if isinstance(v, (int, float)):
        return v != 0
    if isinstance(v, str):
        return _nv(v) not in _NO
    try:
        return len(v) > 0
    except TypeError:
        return True


def decode(raw):
    """Note bytes -> text. A BOM picks the codec (UTF-8, UTF-16, UTF-32); with no BOM, NUL bytes in the head say UTF-16/32."""
    if raw.startswith((b"\xff\xfe\x00\x00", b"\x00\x00\xfe\xff")):
        return raw.decode("utf-32", "replace").lstrip("﻿")
    if raw.startswith((b"\xff\xfe", b"\xfe\xff")):
        return raw.decode("utf-16", "replace").lstrip("﻿")
    head = raw[:400]
    nuls = head.count(b"\x00")
    if head and nuls * 4 >= len(head):        # ASCII text in UTF-16 is half NULs, in UTF-32 three quarters
        if nuls * 8 >= len(head) * 5:
            codec = "utf-32-be" if head[:3] == b"\x00\x00\x00" else "utf-32-le"
        else:
            codec = "utf-16-be" if head[0::2].count(b"\x00") > head[1::2].count(b"\x00") else "utf-16-le"
        return raw.decode(codec, "replace").lstrip("\ufeff")
    return raw.decode("utf-8", "replace").lstrip("﻿")


def _scalar(v):
    """A `key: value` line's value: quotes and a trailing ` # comment` removed."""
    v = v.strip()
    if v[:1] in ("'", '"'):
        end = v.find(v[0], 1)
        return v[1:end] if end > 0 else v[1:]
    return re.sub(r"[ \t]+#.*$", "", v).strip()


def scan_lines(lines):
    """{key: value} from top-level `key: value` lines; a key seen twice keeps every value (a later `false` cannot hide an earlier `true`)."""
    out = {}
    for ln in lines:
        m = _KEYLINE.match(ln)
        if m:
            k, v = m.group(1), _scalar(m.group(2))
            if k in out and is_truthy(out[k]):
                continue
            out[k] = v
    return out


_BOOL = re.compile(r"^(?:yes|Yes|YES|no|No|NO|true|True|TRUE|false|False|FALSE|on|On|ON|off|Off|OFF)$")
_INT = re.compile(r"^[-+]?(?:0b[01_]+|0[0-7_]+|(?:0|[1-9][0-9_]*)|0x[0-9a-fA-F_]+|[1-9][0-9_]*(?::[0-5]?[0-9])+)$")
_FLOAT = re.compile(r"^(?:[-+]?[0-9][0-9_]*\.[0-9_]*(?:[eE][-+][0-9]+)?|\.[0-9][0-9_]*(?:[eE][-+][0-9]+)?"
                    r"|[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+\.[0-9_]*|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$")
_STAMP = re.compile(r"^(?:[0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{4}-[0-9]{1,2}-[0-9]{1,2}(?:[Tt]|[ \t]+)[0-9]{1,2}:[0-9]{2}:[0-9]{2}"
                    r"(?:\.[0-9]*)?(?:[ \t]*(?:Z|[-+][0-9]{1,2}(?::[0-9]{2})?))?)$")


class _Stamp:
    """A date or timestamp read from a line: of a type that is not text, so it counts as an odd type, as PyYAML's date does."""
    def __repr__(self):
        return "<date>"


def _typed(t):
    """A plain (unquoted) scalar read from a line, typed as PyYAML's YAML 1.1 safe resolver types it: int, float, bool word, null, date or
    timestamp, else the text. A number it cannot convert is UNREADABLE (yes)."""
    if t in ("~", "null", "Null", "NULL"):
        return None
    if _BOOL.match(t):
        return t.lower() in ("yes", "true", "on")
    if _STAMP.match(t):
        return _Stamp()
    try:
        if _INT.match(t):
            x = t.replace("_", "")
            sign = -1 if x.startswith("-") else 1
            x = x.lstrip("+-")
            if x.lower().startswith(("0x", "0b")):
                return sign * int(x, 0)
            if ":" in x:
                n = 0
                for part in x.split(":"):
                    n = n * 60 + int(part)
                return sign * n
            return sign * (int(x, 8) if len(x) > 1 and x.startswith("0") else int(x))
        if _FLOAT.match(t):
            x = t.replace("_", "")
            if x.lstrip("+-").lower() in (".inf", ".nan"):
                return float(x.replace(".", "").lower())
            if ":" in x:
                sign = -1 if x.startswith("-") else 1
                n = 0.0
                for part in x.lstrip("+-").split(":"):
                    n = n * 60 + float(part)
                return sign * n
            return float(x)
    except ValueError:
        return UNREADABLE
    return t


def _flow_list(v):
    """`[a, b, 'c']` as a list of typed items; UNREADABLE for a list this cannot read (no closing bracket, a nested list or mapping,
    an item that is itself `key: value`, a quote left open or followed by more text). Items it cannot read are UNREADABLE inside the list."""
    if "\"" not in v and "'" not in v:
        v = re.sub(r"[ \t]+#.*$", "", v)
    v = v.strip()
    if not v.endswith("]"):
        return UNREADABLE
    items, cur, quote, depth = [], "", "", 0
    for ch in v[1:-1]:
        if quote:
            cur += ch
            quote = "" if ch == quote else quote
        elif ch in "\"'" and not cur.strip():
            quote, cur = ch, cur + ch
        elif ch in "[{":
            depth, cur = depth + 1, cur + ch
        elif ch in "]}":
            depth, cur = depth - 1, cur + ch
        elif ch == "," and depth == 0:
            items.append(cur)
            cur = ""
        else:
            cur += ch
    if quote or depth != 0:
        return UNREADABLE
    if cur.strip() or not items:
        items.append(cur)
    out = []
    for it in items:
        it = it.strip()
        if not it:
            if len(items) == 1:
                return []
            continue
        out.append(UNREADABLE if (it[0] in "[{&*!>|" or ": " in it or it.endswith(":")) else _read_inline(it))
    return out


def _read_inline(val):
    """A value written after `key:` on one line, typed as YAML types it: "" for no value, text for a string (quoted or plain), int,
    float, bool, None and date for the plain scalars YAML 1.1 types, a list for a flow list `[a, b]`. UNREADABLE when it cannot be
    judged here: it opens with > | ! & * {, a quote never closes, something follows the closing quote (`'false' true`)."""
    v = val.strip()
    if not v or v.startswith("#"):
        return ""
    if v[0] == "[":
        return _flow_list(v)
    if v[0] in ">|!&*{":
        return UNREADABLE
    if v[0] in "\"'":
        end = v.find(v[0], 1)
        if end < 0:
            return UNREADABLE
        rest = v[end + 1:].strip()
        return v[1:end] if not rest or rest.startswith("#") else UNREADABLE
    return _typed(re.sub(r"[ \t]+#.*$", "", v).strip())


_NOT_PLAIN = re.compile(r"""^[-?:,\[\]{}#&*!|>'"%@`]|: |:$| #""")


def _read_value(lines, i, val):
    """(value, last line used). A key with nothing after it takes the more indented lines below it, when they are plain text, as a plain
    multi-line scalar (joined with single spaces, typed like any plain value: `status:` / `  living` is "living", `confidential:` /
    `  true` is True). A list, a mapping, a quote or any other YAML form below it is UNREADABLE (counts as yes)."""
    r = _read_inline(val)
    if r != "" or (val.strip() and not val.strip().startswith("#")):
        return r, i
    ind = len(lines[i]) - len(lines[i].lstrip(" \t"))
    cont, last = [], i
    for j in range(i + 1, len(lines)):
        ln = lines[j]
        if not ln.strip():
            continue
        if ln.lstrip().startswith("#"):
            if not cont:
                return UNREADABLE, i              # a comment before any value line: not read, so it counts as yes
            for k in range(j + 1, len(lines)):    # value lines after the comment are not read either: yes
                nxt = lines[k]
                if not nxt.strip() or nxt.lstrip().startswith("#"):
                    continue
                if len(nxt) - len(nxt.lstrip(" \t")) > ind:
                    return UNREADABLE, i
                break
            break
        if len(ln) - len(ln.lstrip(" \t")) <= ind:
            if not cont and re.match(r"-([ \t]|$)", ln.lstrip()):
                return UNREADABLE, i              # a list at the key's own column
            break
        cont.append(ln.strip())
        last = j
    if not cont:
        return "", i
    if any(_NOT_PLAIN.search(c) for c in cont):
        return UNREADABLE, i
    return _typed(" ".join(cont)), last


def scan_block(lines):
    """(entries, bad): the line reader, for a block no parser read as a mapping. `entries` holds a (key, value) pair for every confidential,
    archived or status key at ANY depth (top level, indented, a `- key:` item, inside a flow mapping `{...}`), keys normalised by
    _norm(), values as text or UNREADABLE. `bad` is the allow-list: True unless every content line is tied to a top-level plain
    `key: value` line whose key is not confidential, archived or status (the line, or an indented or `- ` line under it). A quoted,
    escaped or `?` key, a flow mapping on its own, a bare word, an indented line with nothing above it are not understood. A `<<`
    merge key, or a line under it, that names a privacy word is not understood either."""
    entries, bad, tied, merge = [], False, False, False

    def add(i, key, val):
        """Record a watched key's value; the last line the value used."""
        nk, last = _norm(key), i
        if nk in _WATCHED:
            v, last = _read_value(lines, i, val)
            entries.append((nk, v))
        return last

    i = -1
    while i + 1 < len(lines):
        i += 1
        ln = lines[i]
        if not ln.strip() or ln.lstrip().startswith("#"):
            continue
        if "{" in ln or "[" in ln:                  # a key inside a flow mapping or list, anywhere on the line (`tags: [confidential: true]`)
            for fm in _FLOWPAIR.finditer(ln):
                fk = _norm(fm.group(1))
                if fk in _WATCHED:
                    entries.append((fk, _read_inline(fm.group(2))))
        if ln[0] in " \t" or (tied and re.match(r"-([ \t]|$)", ln)):
            bad = bad or not tied or (merge and bool(_MERGE_WORDS.search(ln)))
            m = _ANYKEY.match(ln.rstrip())
            if m:
                add(i, m.group(1), m.group(2))
            continue
        m = _TOPKEY.match(ln.rstrip())
        if not m:
            bad = True
            continue
        nk = _norm(m.group(1))
        tied = nk not in _WATCHED
        merge = nk == "<<"
        bad = bad or (merge and bool(_MERGE_WORDS.search(ln)))
        i = add(i, m.group(1), m.group(2))          # the lines a plain multi-line value used are not read again
    return entries, bad


def _split(text):
    """(block lines, closed) when the text opens with a fence, else None. A BOM and blank lines before the fence are allowed;
    the block ends at a `---` or `...` line."""
    lines = text.lstrip("﻿").splitlines()
    i = 0
    while i < len(lines) and not lines[i].strip():
        i += 1
    if i >= len(lines) or lines[i].rstrip() != "---":
        return None
    block = []
    for ln in lines[i + 1:]:
        if ln.rstrip() in ("---", "..."):
            return block, True
        block.append(ln)
    return block, False


def split_frontmatter(text):
    """(frontmatter text, body). The one splitter for readers that want a note's date, status or title: a BOM and blank lines before
    the fence, spaces or tabs after it, CRLF line ends, and a block closed by `---` or `...` are all accepted. No opening fence, or a
    block that never closes: ("", text), so the whole text stays the body."""
    t = (text or "").lstrip("\ufeff")
    lines = t.splitlines(True)
    i = 0
    while i < len(lines) and not lines[i].strip():
        i += 1
    if i >= len(lines) or lines[i].rstrip() != "---":
        return "", text or ""
    for j in range(i + 1, len(lines)):
        if lines[j].rstrip() in ("---", "..."):
            return "\n".join(ln.rstrip("\r\n") for ln in lines[i + 1:j]), "".join(lines[j + 1:])
    return "", text or ""


def _make_loader():
    """A SafeLoader that keeps EVERY value of a repeated confidential, archived or status key (as a Dup) instead of the last one."""
    if yaml is None:
        return None

    class Loader(yaml.SafeLoader):
        pass

    def construct_map(self, node, deep=False):
        if isinstance(node, yaml.MappingNode):
            self.flatten_mapping(node)               # `<<:` merges, as the stock loader does
        out = {}
        for knode, vnode in node.value:
            key = self.construct_object(knode, deep=True)
            try:
                hash(key)
            except TypeError:
                raise yaml.constructor.ConstructorError(None, None, "unhashable key", knode.start_mark)
            val = self.construct_object(vnode, deep=deep)
            if key in out and _norm(key) in _WATCHED:
                prev = out[key]
                out[key] = Dup((list(prev) if isinstance(prev, Dup) else [prev]) + [val])
            else:
                out[key] = val
        return out

    Loader.add_constructor("tag:yaml.org,2002:map", construct_map)
    return Loader


_LOADER = _make_loader()


def _walk(obj, depth=0):
    """(key, value) for every key of every mapping inside `obj`, keys normalised, a Dup as one pair per value. Too deep to trust: yes."""
    if depth > 40:
        for k in _WATCHED:
            yield k, UNREADABLE
    elif isinstance(obj, dict):
        for k, v in obj.items():
            if k in (ENTRIES, UNDECIDED):
                continue
            for x in (v if isinstance(v, Dup) else [v]):
                yield _norm(k), x
                yield from _walk(x, depth + 1)
    elif isinstance(obj, (list, tuple)):
        for x in obj:
            yield from _walk(x, depth + 1)


def entries(fields):
    """The one structure every question is asked of: (key, value) pairs of the note's fields at any depth. Read from the block line by
    line when no parser read it (ENTRIES), else walked out of the parse."""
    got = fields.get(ENTRIES)
    return got if isinstance(got, list) else list(_walk(fields))


def fields_from_text(text, truncated=False):
    """The note's frontmatter fields. Adds UNDECIDED when the block could not be judged. No opening fence -> {}."""
    sp = _split(text)
    if sp is None:
        return {}
    block, closed = sp
    fields = None
    if closed and _LOADER is not None:
        try:
            fields = yaml.load("\n".join(block), Loader=_LOADER)
        except Exception:
            fields = None
    lined, bad = scan_block(block)
    if isinstance(fields, dict):
        # the parse is the structure; what the line reader sees as plain text is added to it (a key the parse folded into a value)
        fields[ENTRIES] = list(_walk(fields)) + [(k, v) for k, v in lined if v is not UNREADABLE and v not in ("", None)]
        return fields
    out = scan_lines(block)
    out[ENTRIES] = lined
    if (not closed and truncated) or bad:
        out[UNDECIDED] = True               # cut off inside an open block, or a line that is not tied to an ordinary key (scan_block)
    return out


def read_fields(path, limit=READ_LIMIT):
    """(fields, ok). ok is False when the file cannot be read, as before."""
    try:
        with open(path, "rb") as fh:
            raw = fh.read(limit + 1)
    except OSError:
        return {}, False
    truncated = len(raw) > limit
    return fields_from_text(decode(raw[:limit]), truncated), True


def get(fields, key):
    """A field by name, key case ignored. When the key is written in more than one case the exact-case one answers; use values()
    when every spelling has to be looked at."""
    if key in fields:
        return fields[key]
    for k, v in fields.items():
        if str(k).lower() == key:
            return v
    return None


def values(fields, key):
    """The values of a top-level field written in any case and spelling (key normalised by _norm())."""
    return [v for k, v in fields.items() if _norm(k) == key]


def _status_says(v, wanted):
    """Does this status value (a word, or a list or mapping holding some) start with one of `wanted`? Only an entry that says archived or
    superseded counts: a number, a yes/no, a date, None or an empty value says nothing, so the note stays visible. A value nobody can read
    (UNREADABLE: folded, tagged, aliased, too deep) counts as yes."""
    if v is UNREADABLE:
        return True
    if isinstance(v, str):
        return status_starts(v, wanted)
    if isinstance(v, (list, tuple, set)):
        return any(_status_says(x, wanted) for x in v)
    if isinstance(v, dict):
        return any(_status_says(k, wanted) or _status_says(x, wanted) for k, x in v.items())
    return False


def _status_in(fields, wanted):
    """Does ANY `status:` anywhere in the fields (any spelling, repeat or depth) start with one of `wanted`?"""
    return any(_status_says(v, wanted) for k, v in entries(fields) if k == "status")


def is_marked(fields):
    """True when `confidential:` or `archived:` says yes anywhere in the fields, or the note could not be judged. `status:` is not looked at:
    the dream cycle keeps its own, configurable rule for a superseded or archived status (common.is_frozen) and asks only this."""
    if fields.get(UNDECIDED):
        return True
    return any(is_truthy(v) for k, v in entries(fields) if k in PRIVATE_KEYS)


def is_withheld(fields):
    """is_marked(), or `status: archived`. The dream cycle's rule: a note whose status says archived counts as archived, while
    `status: superseded` stays an ordinary (frozen) input there."""
    return is_marked(fields) or _status_in(fields, {"archived"})


def is_private(fields):
    """True when the note must be kept out: confidential/archived says yes, status is superseded/archived, or it could not be judged."""
    return is_marked(fields) or _status_in(fields, PRIVATE_STATUS)


# The memory browser's hard denylist (apps/bridge/src/memory/deny.ts segmentDenied; a bridge test keeps the two equal). A path is denied
# when ANY segment is, so a folder called venv hides everything under it. Names are folded the way a case-insensitive disk sees them.
DENY_EXACT = ("node_modules", "__pycache__", "venv", ".mcp.json")
DENY_SUFFIX = (".pem", ".key", ".p12", ".db", ".env", ".kdbx")
DENY_PREFIX = ("id_rsa", "id_ed25519", "credentials")


def segment_denied(segment):
    import unicodedata
    s = unicodedata.normalize("NFKC", segment).casefold()
    if s.startswith("."):
        return True
    if s in DENY_EXACT or s.endswith(DENY_SUFFIX) or s.startswith(DENY_PREFIX):
        return True
    if ".keychain" in s or ".sqlite" in s:
        return True
    return s.startswith("settings") and s.endswith(".json")


def path_denied(rel):
    """`a/b/c.md`: True when any segment is denied."""
    return any(segment_denied(x) for x in rel.split("/"))

