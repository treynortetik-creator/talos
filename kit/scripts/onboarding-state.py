#!/usr/bin/env python3
"""onboarding-state.py -- the latched setup-interview offer, kept in <agent>/.agent-state/onboarding.json.

    python3 scripts/onboarding-state.py status
    python3 scripts/onboarding-state.py start                     # owner said yes (or tapped "Set up my agent"): resume or begin
    python3 scripts/onboarding-state.py set later|declined|done   # keeps the saved wave
    python3 scripts/onboarding-state.py answer --wave N < answer  # keep one answer of wave N at once; the wave stays the one to ask
    python3 scripts/onboarding-state.py record --wave N < answers # write wave N's answers, then move on to the first wave without answers

States: not_offered, later, declined, in_progress, done. `wave` is the first wave without recorded answers (1 to 8); the interview may record a
later one before it. `asks` lists the waves with an answer LATER, which the session-start hook brings up on another day. `offers` counts the offers
the session-start hook made (it makes two at most): `set` keeps it, so "not now" never buys another offer; a yes (`start`,
`record`) drops it, so an owner who then stops after a wave is offered the rest once more. Every write goes to a
temp file in the same folder, is flushed to disk, then renamed over the real one, so a kill leaves either the old file or
the new one. `record` writes the answers into wiki/_onboarding-progress.md first and moves the wave second; it does nothing
to answers already recorded for that wave, so running it again changes nothing.
`answer` adds a line of its own each time, never over an earlier one: the newest answer to a question is the one that counts."""
import datetime
import json
import os
import re
import stat
import sys

STATES = ("not_offered", "later", "declined", "in_progress", "done")
LAST_WAVE = 8
MAX_BYTES = 65536
AGENT = os.environ.get("CLAUDE_PROJECT_DIR") or os.getcwd()
try:        # started in a subfolder: use the agent root (nearest folder at or above with .talos-version), so every process agrees
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from _agent_root import agent_above
    AGENT = agent_above(AGENT)
except ImportError:        # a lone copy with no helper beside it: the old rule
    pass
STATE_DIR = os.path.join(AGENT, ".agent-state")
STATE_FILE = os.path.join(STATE_DIR, "onboarding.json")
try:        # where the wiki is: wiki/, or memory/wiki/ on a layout-2 agent (one resolver, scripts/_talos_layout.py)
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from _talos_layout import paths as _layout_paths
    WIKI = _layout_paths(AGENT)["wiki"]
except ImportError:        # a lone copy with no helper beside it: the old rule
    WIKI = os.path.join(AGENT, "wiki")
PROGRESS = os.path.join(WIKI, "_onboarding-progress.md")


def now():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def read_bytes(path, limit):
    """Open without following a link or blocking on a pipe; a regular file under the cap, else None."""
    fd = None
    try:
        fd = os.open(path, os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_NOFOLLOW", 0))
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            return None
        data = os.read(fd, limit + 1)
        return data if len(data) <= limit else None
    except OSError:
        return None
    finally:
        if fd is not None:
            os.close(fd)


def load():
    """The saved state, a fresh not_offered when there is no file, and None when the file is unreadable or corrupt."""
    if not os.path.lexists(STATE_FILE):
        return {"state": "not_offered", "wave": 1}
    raw = read_bytes(STATE_FILE, MAX_BYTES)
    try:
        d = json.loads(raw.decode("utf-8")) if raw is not None else None
    except ValueError:
        d = None
    if not isinstance(d, dict) or d.get("state") not in STATES:
        return None
    w = d.get("wave")
    d["wave"] = w if isinstance(w, int) and not isinstance(w, bool) and 1 <= w <= LAST_WAVE else 1
    return d


def atomic_write(path, text):
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    tmp = "%s.tmp.%d" % (path, os.getpid())
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def put_off(d, wave, answer):
    """The state's extra field for the waves whose newest answer is LATER, with this answer counted."""
    old = d["asks"] if isinstance(d.get("asks"), list) else []
    asks = {w for w in old if isinstance(w, int) and not isinstance(w, bool) and 1 <= w <= LAST_WAVE} - {wave}
    if re.search(r"^(?:.*:)?\s*LATER\s*$", answer, re.M):
        asks.add(wave)
    return {"asks": sorted(asks)} if asks else {}


def kept(d, *fields):
    return {k: d[k] for k in fields if k in d}


def save(state, wave, **extra):
    atomic_write(STATE_FILE, json.dumps(dict({"state": state, "wave": wave, "at": now()}, **extra), indent=1) + "\n")
    drop_old_state_line()


def drop_old_state_line():
    """The head of a progress file from an older release says "Interview state: not_offered" for good. Only onboarding.json has the state."""
    raw = read_bytes(PROGRESS, 1 << 20)
    try:
        text = raw.decode("utf-8") if raw is not None else ""
        kept = re.sub(r"\A(# [^\n]*\n\n)\*\*Interview state:\*\*[^\n]*\n\n?", r"\1", text)
        if kept != text:
            atomic_write(PROGRESS, kept)
    except (OSError, ValueError):
        pass        # the state is saved; an old line in the notes is no reason to fail


def need_state():
    d = load()
    if d is None:
        sys.exit("onboarding.json is unreadable or corrupt; fix or delete %s, then run again" % STATE_FILE)
    return d


def ensure_progress():
    """Create the progress file from the template only when it is missing. An existing one holds answers; never touched."""
    if os.path.lexists(PROGRESS):
        return
    tmpl = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "templates", "_onboarding-progress.md.tmpl")
    raw = read_bytes(tmpl, 1 << 20)
    atomic_write(PROGRESS, raw.decode("utf-8") if raw is not None else "# Onboarding progress\n")


def mark_row(text, wave):
    """Set the wave's table row to `done` with today's date."""
    pat = re.compile(r"^(\|\s*%d\s*\|[^|]*\|)[^|]*\|[^|]*\|\s*$" % wave, re.M)
    return pat.sub(lambda m: "%s done | %s |" % (m.group(1), datetime.date.today().isoformat()), text, count=1)


def progress_text():
    ensure_progress()
    raw = read_bytes(PROGRESS, 1 << 20)
    if raw is None:
        sys.exit("the progress file is unreadable or larger than 1 MiB; nothing recorded and the wave is unchanged. Trim %s and record again" % PROGRESS)
    return raw.decode("utf-8")


def add_block(text, block):
    if "*(nothing captured yet)*" in text:
        text = text.replace("*(nothing captured yet)*\n", "", 1)
    atomic_write(PROGRESS, "%s\n\n%s\n" % (text.rstrip("\n"), block))


def cmd_answer(wave, answer):
    d = need_state()
    text = progress_text()
    if not answer.strip():
        sys.exit("no answer on stdin; nothing saved")
    add_block(text, "### Wave %d — answer %s\n%s" % (wave, datetime.date.today().isoformat(), answer.strip()))
    asks = put_off(d, wave, answer)
    if d["state"] == "not_offered":
        save("in_progress", d["wave"], **asks)
    elif asks != kept(d, "asks"):
        save(d["state"], d["wave"], **dict(kept(d, "offers"), **asks))
    print("saved an answer of wave %d" % wave)


def cmd_record(wave, answers):
    d = need_state()
    text = progress_text()
    header = "### Wave %d — done" % wave
    live = re.sub(r"<!--.*?-->", "", text, flags=re.S)  # the template's example answers sit in a comment
    replayed = bool(re.search(r"^%s\b" % re.escape(header), live, re.M))
    if replayed:
        print("wave %d already recorded; kept the first answers" % wave)
    else:
        if not answers.strip():
            sys.exit("no answers on stdin; nothing recorded")
        add_block(mark_row(text, wave), "%s %s\n%s" % (header, datetime.date.today().isoformat(), answers.strip()))
        live += "\n%s" % header
    if replayed and d["state"] == "done":
        print("setup is already done; wave %d was already recorded" % wave)
        return
    asks = kept(d, "asks") if replayed else put_off(d, wave, answers)
    open_waves = [w for w in range(1, LAST_WAVE + 1) if not re.search(r"^### Wave %d — done\b" % w, live, re.M)]
    if wave >= LAST_WAVE or not open_waves:
        save("done", LAST_WAVE, **asks)
        print("recorded wave %d; setup is done" % wave)
    else:
        save("in_progress", open_waves[0], **asks)
        print("recorded wave %d; next wave %d" % (wave, open_waves[0]))


def main(argv):
    cmd = argv[1] if len(argv) > 1 else "status"
    if cmd == "status":
        d = load()
        print(json.dumps(d) if d is not None else "corrupt")
    elif cmd == "start":
        d = need_state()
        if d["state"] == "done":
            print("setup is already done")
            return
        ensure_progress()
        if d["state"] != "in_progress":
            save("in_progress", d["wave"], **kept(d, "asks"))
        print("in_progress, wave %d" % d["wave"])
    elif cmd == "set" and len(argv) > 2 and argv[2] in ("later", "declined", "done"):
        d = need_state()
        save(argv[2], d["wave"], **kept(d, "offers", "asks"))
        print(argv[2])
    elif cmd in ("answer", "record") and len(argv) > 3 and argv[2] == "--wave" and argv[3].isdigit() and 1 <= int(argv[3]) <= LAST_WAVE:
        answers = sys.stdin.read(MAX_BYTES + 1)
        if len(answers) > MAX_BYTES:
            sys.exit("answers are longer than %d characters; nothing recorded. Shorten them and record again" % MAX_BYTES)
        (cmd_answer if cmd == "answer" else cmd_record)(int(argv[3]), answers)
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main(sys.argv)
