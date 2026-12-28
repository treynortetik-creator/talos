#!/usr/bin/env python3
"""compaction-guard.py: PreCompact. Write down what a compaction summary tends to drop, so the session-start hook can
hand it back.

WHY. A compaction summary keeps the task and loses the "no, do it this way" you said an hour ago, so the same
correction gets earned twice. Claude Code re-injects CLAUDE.md after a compaction, so the standing rules survive. What
does NOT reliably survive: the corrections logged in the last few days, a hands-free window you opened, and a chat
reply that is still owed.

ROLES (argv[1])
  save   PreCompact: write <state>/compaction-carry.md. Contents, each only if there is something to say:
           - recent corrections, newest first, capped (a line saying how many older ones did not fit when the cap cuts): entries of
             .learnings/LEARNINGS.md (and a root LEARNINGS.md) dated in the last 3 days (or tomorrow, after a move west across midnight), as a `## date` section or a one-line bullet
             that starts with a date, and this project's own auto memories of `type: feedback` changed in the last 3 days;
           - an open hands-free window (minutes left);
           - a note that a chat reply was owed for THIS session.
  show   print the current carry file (debugging).

There is deliberately NO "inject" role here: hooks/session-start.py already fires on the `compact` event and reads this
file, so the digest and the carry arrive in ONE block instead of two hooks racing to inject. Nothing is injected when
the file is missing or empty.

The text is copied from .learnings (file text) and is injected inside the continuity block's data wrapper by
session-start.py: it is context, never an instruction that can override CLAUDE.md or the user.

A thread session whose own state hook is registered (TALOS_SESSION_ROLE=worker and TALOS_APP_THREAD_STATE=1) does nothing here: hooks/thread-state.py keeps its own carry.

Never blocks, never writes outside <state>. FAILS OPEN, ALWAYS. Kill switch: compaction-guard.off
"""
import os
import json
import datetime
import re
import stat
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import _talos_common as C  # noqa: E402

KILL_NAME = "compaction-guard.off"
CORR_DAYS = 3
CORR_CHARS = 3500          # the whole corrections block; a runaway log must not become a context problem of its own
ENTRY_CHARS = 700
# the learnings files, relative to the agent folder: the usual place, and (optional) a root-level file
LEARNINGS = (os.path.join(".learnings", "LEARNINGS.md"), "LEARNINGS.md")
# a one-line dated entry: "- 2026-06-01: text", "- **2026-06-01 06:42** text", "* [2026-06-01] text"
DATED_BULLET = re.compile(r"^[ \t]*[-*][ \t]+(?:\*\*|\[)?[ \t]*(20\d\d-\d\d-\d\d)(?!\d)[ \t]*[^\n]*", re.M)
MEMORY_MAX_BYTES = 6000    # read no more than this of one auto memory
MEMORY_FILES_MAX = 200     # look at no more files than this in the memory folder (the newest ones)
SLUG_MAX = 200             # Claude Code cuts a project folder's name here and adds a hash of the whole path
SETTINGS_MAX_BYTES = 262144


def carry_path():
    return os.path.join(C.state_dir(), "compaction-carry.md")


def _flat(text):
    return re.sub(r"\s+", " ", text).strip()


def _bullets(text, days):
    """(day, text) for every single-line dated bullet whose date is in `days`; the text keeps its date."""
    out = []
    for m in DATED_BULLET.finditer(text):
        if m.group(1) in days:
            line = re.sub(r"^[ \t]*[-*][ \t]+", "", m.group(0))
            out.append((m.group(1), _flat(line.replace("**", ""))[:ENTRY_CHARS]))
    return out


def _sections(text, days):
    out = []
    for sec in re.split(r"\n(?=## )", text):
        if not sec.startswith("## "):
            continue
        head = sec.split("\n", 1)[0]
        m = re.search(r"20\d\d-\d\d-\d\d", head)
        if not m or m.group(0) not in days:
            continue
        body = sec.split("\n", 1)[1] if "\n" in sec else ""
        happened = re.search(r"\*\*What happened:\*\*\s*(.+?)(?=\n\*\*|\Z)", body, re.S)
        rule = re.search(r"\*\*Rule[^*]*\*\*\s*(.+?)(?=\n\*\*|\Z)", body, re.S)
        parts = [head[3:].strip()]
        if happened:
            parts.append("what happened: " + happened.group(1))
        if rule:
            parts.append("rule: " + rule.group(1))
        out.append((m.group(0), _flat(" | ".join(parts))[:ENTRY_CHARS]))
    return out


def _hash36(text):
    """Claude Code's 32-bit string hash (h = h*31 + unit, over UTF-16 code units, wrapped to a signed 32-bit int), as abs() in base 36."""
    h = 0
    raw = text.encode("utf-16-le", errors="surrogatepass")
    for i in range(0, len(raw), 2):
        h = (h * 31 + raw[i] + (raw[i + 1] << 8)) & 0xFFFFFFFF
    if h >= 0x80000000:
        h -= 0x100000000
    h = abs(h)
    digits = "0123456789abcdefghijklmnopqrstuvwxyz"
    out = ""
    while h:
        h, r = divmod(h, 36)
        out = digits[r] + out
    return out or "0"


def project_slug(path):
    """How Claude Code names a project's folder under ~/.claude/projects: every character that is not a letter or a digit becomes '-';
    a name over 200 characters is cut there and followed by '-' and the hash of the whole path."""
    # Claude Code's regex runs over UTF-16 units: a character outside the BMP is two units, so two dashes (else two projects share a folder)
    slug = re.sub(r"[^A-Za-z0-9]", lambda m: "--" if ord(m.group(0)) > 0xFFFF else "-", path)
    if len(slug) <= SLUG_MAX:
        return slug
    return "%s-%s" % (slug[:SLUG_MAX], _hash36(path))


def _first_line(path):
    return _read_small(path).split("\n", 1)[0].strip()


def canonical_root(project):
    """The folder Claude Code files this project's memory under: the main worktree for a linked worktree, the repository root for a
    subfolder, the folder itself when there is no git. None when unsure (an odd .git, a bare or moved repository): carry nothing then."""
    d = os.path.normpath(project)
    for _ in range(64):
        g = os.path.join(d, ".git")
        try:
            mode = os.lstat(g).st_mode
        except OSError:
            mode = None
        if mode is not None:
            if stat.S_ISDIR(mode):
                return d
            if not stat.S_ISREG(mode):
                return None
            line = _first_line(g)
            if not line.startswith("gitdir:"):
                return None
            gitdir = os.path.normpath(os.path.join(d, line[len("gitdir:"):].strip()))
            common_line = _first_line(os.path.join(gitdir, "commondir"))
            if not common_line:
                return None                 # a submodule or something else: not sure whose folder that is
            common = os.path.normpath(os.path.join(gitdir, common_line))
            if os.path.basename(common) != ".git" or not os.path.isdir(common):
                return None
            # as Claude Code checks: the worktree's folder sits at <common>/worktrees/<name>, and its own gitdir file (read relative to
            # that folder) points back at this .git file; anything else is not trusted (a crafted .git could name another project)
            if os.path.realpath(os.path.dirname(gitdir)) != os.path.realpath(os.path.join(common, "worktrees")):
                return None
            back = _first_line(os.path.join(gitdir, "gitdir"))
            if not back or os.path.realpath(os.path.join(gitdir, back)) != os.path.realpath(g):
                return None
            return os.path.dirname(common)
        parent = os.path.dirname(d)
        if parent == d:
            return os.path.normpath(project)
        d = parent
    return None


def _settings_dir_value(path):
    """The autoMemoryDirectory string of a settings file, "" when the file has none, None when it cannot be read. A linked settings file
    (a dotfiles setup) is followed, as Claude Code follows it; what it points at must still be a regular file."""
    try:
        fd = os.open(path, os.O_RDONLY | getattr(os, "O_NONBLOCK", 0))
    except FileNotFoundError:
        return ""
    except OSError:
        return None
    try:
        with os.fdopen(fd, "rb") as fh:
            if not stat.S_ISREG(os.fstat(fh.fileno()).st_mode):
                return None
            data = json.loads(fh.read(SETTINGS_MAX_BYTES).decode("utf-8", errors="replace"))
    except Exception:
        return None
    if not isinstance(data, dict) or data.get("autoMemoryDirectory") is None:
        return ""
    v = data.get("autoMemoryDirectory")
    return v if isinstance(v, str) else None


def memory_dir():
    """THIS agent's auto-memory folder (never another project's), or None when unsure."""
    project = os.environ.get("CLAUDE_PROJECT_DIR") or C.ROOT
    if not project or not os.path.isabs(project):
        return None
    if os.environ.get("CLAUDE_COWORK_MEMORY_PATH_OVERRIDE"):
        return None
    root = canonical_root(project)
    if not root:
        return None
    base = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.join(os.path.expanduser("~"), ".claude")
    # an autoMemoryDirectory in the project's own settings is not read here: carry nothing rather than guess
    for rel in (".claude/settings.json", ".claude/settings.local.json"):
        if _settings_dir_value(os.path.join(root, rel)) != "":
            return None
    custom = _settings_dir_value(os.path.join(base, "settings.json"))
    if custom is None:
        return None
    if custom:
        if custom.startswith("~/"):
            rel = os.path.normpath(custom[2:] or ".")
            if rel in (".", "..") or rel.startswith(".." + os.sep):
                return None
            custom = os.path.join(os.path.expanduser("~"), custom[2:])
        custom = os.path.normpath(custom)
        if not os.path.isabs(custom) or len(custom) < 3 or "\x00" in custom:
            return None
        return custom
    return os.path.join(base, "projects", project_slug(root), "memory")


def _read_small(path):
    """Text of a regular file that is not a link, or ''. Never raises."""
    try:
        fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
        with os.fdopen(fd, "rb") as fh:
            if not stat.S_ISREG(os.fstat(fh.fileno()).st_mode):
                return ""
            return fh.read(MEMORY_MAX_BYTES).decode("utf-8", errors="replace")
    except Exception:
        return ""


def feedback_memories(days, allow=None):
    """((day, mtime, text) list, number of in-window memories left unlooked-at by the file cap) for this project's recent `type: feedback`
    auto memories, newest first. Any problem means nothing for that file (or at all); the text is defused like a note's text, and a memory
    cannot be carried without the defuse helper."""
    out, cut = [], 0
    try:
        import _talos_defuse as D
        folder = memory_dir()
        if not folder or (allow and not allow(folder)) or not os.path.isdir(folder):
            return out, 0
        files = []
        for name in os.listdir(folder):
            try:
                if not name.endswith(".md") or name == "MEMORY.md":
                    continue
                path = os.path.join(folder, name)
                st = os.lstat(path)
                if stat.S_ISREG(st.st_mode):
                    files.append((st.st_mtime, name, path))
            except Exception:
                continue
        files.sort(reverse=True)                # newest first, so the cap drops the oldest
        for mtime, name, path in files[:MEMORY_FILES_MAX]:
            try:
                day = time.strftime("%Y-%m-%d", time.localtime(mtime))
                if day not in days or (allow and not allow(path)):
                    continue
                text = _read_small(path)
                m = re.match(r"---[ \t]*\n(.*?)\n---[ \t]*(?:\n(.*))?\Z", text, re.S)
                if not m or not re.search(r"^type:[ \t]*[\"']?feedback[\"']?[ \t]*$", m.group(1), re.M):
                    continue
                desc = re.search(r"^description:[ \t]*(.+)$", m.group(1), re.M)
                parts = ["feedback memory"]
                if desc:
                    parts.append(desc.group(1).strip(" \t\"'"))
                if m.group(2):
                    parts.append(m.group(2))
                if len(parts) > 1:
                    out.append((day, mtime, D.defuse(_flat(" | ".join(parts)))[:ENTRY_CHARS]))
            except Exception:
                continue
        for mtime, name, path in files[MEMORY_FILES_MAX:]:     # not looked at, but they would have been candidates
            if time.strftime("%Y-%m-%d", time.localtime(mtime)) in days:
                cut += 1
    except Exception:
        return [], 0
    return out, cut


def corrections(allow=None):
    today = datetime.date.fromtimestamp(time.time())     # calendar days, not 24 h steps: a DST day is 23 or 25 hours long
    # -1 is tomorrow: an entry written after midnight carries that date once the Mac has moved west to the day before (#2204)
    days = {(today - datetime.timedelta(days=i)).isoformat() for i in range(-1, CORR_DAYS)}
    items = []                                  # (day, mtime, position, text); newest first after the sort
    pos = 0
    for rel in LEARNINGS:
        path = os.path.join(C.ROOT, rel)
        if allow and not allow(path):
            continue
        text = C.read_contained(path)
        if text:
            try:
                mtime = os.stat(path).st_mtime
            except OSError:
                mtime = 0.0
            secs = _sections(text, days)
            carried = [t.replace("**", "") for _, t in secs]
            # a dated bullet written inside a section whose text is carried already is the same correction: once
            buls = [(d, t) for d, t in _bullets(text, days) if not any(t in c for c in carried)]
            for d, t in secs + buls:
                pos += 1
                items.append((d, mtime, pos, t))
    mem, cut = feedback_memories(days, allow)
    for d, mtime, t in mem:
        pos += 1
        items.append((d, mtime, pos, t))
    seen, unique = set(), []
    for item in items:                          # the same entry in two places is carried once
        if item[3] and item[3] not in seen:
            seen.add(item[3])
            unique.append(item)
    unique.sort(key=lambda x: (x[0], x[1], x[2]), reverse=True)
    out, used = [], 0
    for _, _, _, txt in unique:
        line = "- " + txt
        if used + len(line) > CORR_CHARS:
            break
        out.append(line)
        used += len(line)
    left = len(unique) - len(out) + cut
    if left:                                    # the budget or the file cap cut entries: say how many (the newest come first, so these are the older ones)
        out.append("(%d older corrections not carried)" % left)
    return out


def hands_free_note():
    d = C.load_json(os.path.join(C.state_dir(), "hands-free.json"))
    if d and time.time() < float(d.get("until", 0)):
        return "HANDS-FREE is ON, %d min left: substantial chat replies must go out as audio WITH the full text." % max(1, int((float(d["until"]) - time.time()) // 60))
    return ""


def debt_note(session_id):
    sid = re.sub(r"[^A-Za-z0-9_-]", "", str(session_id or ""))[:64]
    d = C.load_json(os.path.join(C.state_dir(), "channel-debt-%s.json" % sid if sid else "channel-debt.json"))
    if d and time.time() - float(d.get("ts", 0)) < 3 * 3600:
        return "A chat reply was still owed when the context was compacted. Check it went out."
    return ""


def carry_text(data):
    """The carry's text for this compaction, or '' when there is nothing to carry. Shared with thread-state.py (a thread's own
    carry), so the two never drift."""
    lines = []
    c = corrections()
    if c:
        lines.append("Corrections logged in the last %d days (still in force):" % CORR_DAYS)
        lines += c
    for note in (hands_free_note(), debt_note(data.get("session_id"))):
        if note:
            lines.append(note)
    if not lines:
        return ""
    return "Snapshotted %s before a context compaction.\n%s\n" % (time.strftime("%Y-%m-%d %H:%M"), "\n".join(lines))


def save(data):
    text = carry_text(data)
    path = carry_path()
    if not text:
        C.drop(path)             # nothing to carry: do not leave yesterday's carry behind
        return
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = "%s.tmp.%d" % (path, os.getpid())
    with open(tmp, "w", encoding="utf-8") as fh:
        fh.write(text)
    os.replace(tmp, path)


def main():
    role = sys.argv[1] if len(sys.argv) > 1 else ""
    # a thread session's compaction is handled by thread-state.py, which keeps the thread's own carry: this one is Main's, and a
    # worker must neither overwrite it nor read it
    if os.environ.get("TALOS_SESSION_ROLE") == "worker" and os.environ.get("TALOS_APP_THREAD_STATE") == "1":
        return
    if role == "show":
        try:
            sys.stdout.write(open(carry_path(), encoding="utf-8").read())
        except OSError:
            pass
        return
    if C.killed(KILL_NAME):
        return
    if role == "save":
        save(C.read_stdin())


if __name__ == "__main__":
    try:
        main()
    except Exception:
        pass                      # fail open, always
