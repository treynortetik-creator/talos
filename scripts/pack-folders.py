#!/usr/bin/env python3
"""Pack this Mac's Talos folders into one file on a drive, so a new Mac can carry on (docs/SETUP.md, "If your Mac dies or is stolen").

    python3 scripts/pack-folders.py /Volumes/Backup

The Mac app's "Make a copy" button runs it with --app, which prints one JSON line per step and stops if the app goes away.
It reads where the folders really are (they can be moved) and prints them. Talos can keep running: a database is copied with
SQLite's own backup, which is whole even while a program writes to it. With them go the agent's conversations with Claude: those
of its own folder and its threads' folders, no other project's. The file is readable by its owner only (where the drive can do
that), is read back from the drive before it gets its final name, is deleted when it is not whole, and never replaces an older
copy. Beside it goes a text file that says how to get the agent back. From Talos's and the scheduler's own folders only what a
restore needs goes in, so keys and sign-ins stay on the Mac. With --projects the folders that threads were given for
themselves go along too, those that are whole on this Mac; the others are only named. `--look` copies nothing: it says which would go
along and how large they are. A folder in a place macOS asks about (ASKS) is then not opened unless `--asked=documents,...` names that
place: the app asks first, in its own name, once the person pressed. Python 3.9, standard library only.
"""
import datetime
import errno
import fcntl
import hashlib
import io
import json
import os
import re
import signal
import socket
import sqlite3
import stat
import sys
import tarfile
import time
import unicodedata
import urllib.parse
import uuid

APP_SETTINGS = "~/Library/Application Support/Talos/desktop.json"  # the Mac app's own: agent folder, relay address, start options
SQLITE_BUSY, SQLITE_LOCKED = 5, 6  # Python 3.9 has no names for these
LOCKED = "a program keeps it locked"
ALLOW = "On a Mac, allow Terminal under System Settings, Privacy & Security, Files and Folders. Then run this again."
BESIDE = ("-wal", "-shm", "-journal")  # SQLite's own files next to a database: its backup already holds what is in them


APP = False  # --app: JSON lines for the Mac app instead of text
PARENT = os.getppid()
STOPPED = []
SAID = [0.0]
NOTE = "Talos - how to get your agent back (%s).txt"
# What an earlier run that was cut off can leave behind: our own names only, and the number is that run's process
LEFTOVER = re.compile(r"(talos-\d{4}-\d\d-\d\d(\.pid(\d+))?(\.tar|\.database|\.note)\.partial(-journal|-wal|-shm)?)$")
# Talos's and the scheduler's own folders are read the other way round: only what a restore needs goes in, so a new secret file
# there stays out by itself. Everything outside them is the person's and whole. No other list of folders lifts these rules.
APP_KEEP = (
    "config.json", "devices.json", "history.sqlite", "media", "approved", "threads", "workers.json", "sdk-workers.json",
    "memory.json", "schedules-meta.json", "job-memory", "owner-folders.json", "plain-folders.json", "nyx-agents.json",
    "nyx-agents-seen.json", "heartbeat-threads.json", "heartbeat/tests.json", "terminal-flips.json", "mcp-off.json",
    "private-agent-vault", "shared-inbox",
)
TALOS_KEEP = ("agent-dir", "vault-dir", "chronos-dir", "action-rules.yaml", "reflex-ignore.txt", "brand.json")
CHRONOS_CONF_KEEP = ("config.json", "jobs.json", "jobs")
CHRONOS_KEEP = ("state", "jobs", "jobs.json", "history", "runs.jsonl", "paused-jobs", "pauses.json", "PAUSED", "switches",
                "trigger-state")
# A key or sign-in by its name never leaves an own folder. "token" and "secret" also do inside a job's folder, which can hold
# anything, but nowhere else: a job may be called token-report, and its approval, memory and reports must come along.
KEY_NAME = re.compile(r"\.env|\.key(?![a-z])|\.(keys|keystore|keychain|jks|kdbx|ppk)(?![a-z])|^\.?mcp\.json$|^credentials"
                      r"|^id_(rsa|dsa|ecdsa|ed25519)|\.(pem|p12|pfx)$|^([._]netrc|\.(npmrc|pgpass|pypirc|git-credentials))$", re.I)  # "keychain" covers -db
KEY_FOLDER = re.compile(r"(^|/)(\.ssh|\.aws|\.config/gh)$")  # folders of sign-ins, inside an own folder (compared folded)
JOB_SECRET_NAME = re.compile(r"\.key|token|secret", re.I)
# The copy says about itself, first in the file, what scripts/unpack-folders.py needs; the last entry shows that all of it is there.
# LABEL_VERSION goes up only when an older Talos could no longer put a copy back.
LABEL, LABEL_END, LABEL_VERSION = ".talos-copy.json", ".talos-copy-end.json", 1
# The folders macOS makes in every home folder: the new Mac has them already, so none is taken along whole as a project
EVERY_HOME = ("desktop", "documents", "downloads", "movies", "music", "pictures")
ASKS = ("desktop", "documents", "downloads")  # of these, macOS asks the person before a program may read what is inside
UNASKED = []  # the ones of them that a look must not open yet
# Outside the home folder: never a folder of macOS or of programs, nor another drive
NO_PROJECTS = ("applications", "bin", "cores", "dev", "library", "network", "private", "sbin", "system", "usr", "volumes")
LOOK_SECONDS = 20  # the card waits for the size; a folder that takes longer to count is large enough to say so
IN_THE_CLOUD = 0x40000000  # SF_DATALESS: macOS has only the name here, and reading it would download it
MANY_GONE = 10  # listed files that disappeared mid-copy: fewer is a program tidying up, this many is not a whole copy


def release():
    """The signed app supplies its version. A copy made by hand uses this checkout's version."""
    version = os.environ.get("TALOS_COPY_VERSION")
    if not version and globals().get("__file__", "").endswith("pack-folders.py"):
        try:
            with open(os.path.join(os.path.dirname(os.path.realpath(__file__)), "../package.json"), encoding="utf-8") as f:
                version = json.load(f).get("version")
        except (OSError, ValueError):
            pass
    return version if isinstance(version, str) and re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version) else None


def fold(path):
    """A path as the Mac's file system compares it: upper and lower case, and the two ways to write an accent, are one."""
    return unicodedata.normalize("NFD", path).casefold()


def under(path, folders):
    """The deepest of `folders` that is `path` or holds it, or None."""
    return max((f for f in folders if path == f or path.startswith(f + "/")), key=len, default=None)


class Gate:
    """The rules of Talos's and the scheduler's own folders. They always hold: which other list a folder is on (a thread's, a
    job workspace, the vault) changes nothing. Paths are real paths, compared folded."""

    def __init__(self, own, content, never, jobs, registry, registries, scheduler, approved):
        self.registry = fold(registry)
        self.registries, self.scheduler, self.approved = ({fold(f) for f in fs} for fs in (registries, scheduler, approved))
        self.own = {fold(f): keep for f, keep in own.items()}  # folder -> what of it goes in (None: everything)
        # the person's own folder that lies inside one of them: whole but for keys
        self.content = {c for c in map(fold, content) if under(c, self.own) not in (None, c)
                        and not any(f.startswith(c + "/") for f in self.own)}
        self.never, self.jobs = {fold(f) for f in never}, {fold(f) for f in jobs}

    def rules(self, folder):
        """Whether `folder` is one of the own ones, so its settings files are rewritten."""
        return fold(folder) in self.own

    def data(self, real):
        """A record file of Talos's or the scheduler's, not something the person or the agent wrote or was sent."""
        path = fold(real)
        own = under(path, self.own) or under(path, self.scheduler)
        if not own or under(path, self.content):
            return False
        return path[len(own) + 1 :].split("/")[0] not in ("media", "approved", "threads", "shared-inbox", "private-agent-vault")

    def keeps_back(self, real):
        path = fold(real)
        if path in self.never:
            return True
        own = under(path, self.own)
        if not own or path == own or os.path.islink(real):
            return False
        if any(r == path or r.startswith(path + "/") for r in self.content | set(self.own)):  # the way down to one
            return False
        name, keep = path[len(own) + 1:], self.own[own]
        if keep is not None and not under(path, self.content):
            listed = [fold(k) for k in keep]
            if not any(name == k or name.startswith(k + "/") or k.startswith(name + "/")
                       or (k.endswith(".sqlite") and name.startswith(k + "-")) for k in listed):
                return True
        if os.path.isdir(real) and KEY_FOLDER.search(name):
            return True
        jobs = under(path, self.jobs)
        in_job = jobs not in (None, path)
        # a folder is judged by its name only below a job's own folder: a job may be called token-report
        if os.path.isdir(real) and not (in_job and "/" in path[len(jobs) + 1 :]):
            return False
        base = os.path.basename(path)
        return bool(KEY_NAME.search(base) or (in_job and JOB_SECRET_NAME.search(base)))


def jobs_folders(conf):
    """Where job folders lie, the deleted ones the scheduler keeps included."""
    home = conf.get("home_dir") or "~/.chronos"
    named = [conf.get("jobs_dir"), "~/.config/chronos/jobs", home + "/jobs", home + "/history/deleted"]
    return {full(d) for d in named if d}


def scheduler_files(conf):
    """Where job records lie: the jobs files by name; the scheduler's own folders, where every .json may hold one (older copies,
    approvals, what a deleted job left); and the folders of approvals."""
    home = conf.get("home_dir") or "~/.chronos"
    states = [conf.get("state_dir"), home + "/state"]
    registries = {full(f) for f in (conf.get("jobs_file"), "~/.config/chronos/jobs.json", home + "/jobs.json") if f}
    folders = [full(d) for d in ["~/.config/chronos", home, conf.get("jobs_dir")] + states if d]
    folders = {f for f in folders if not (fold(full("~")) + "/").startswith(fold(f) + "/")}  # never every file of the person's
    return full(conf.get("jobs_file") or "~/.config/chronos/jobs.json"), registries, folders, {full(d + "/approved") for d in states if d}


def still_there(roots):
    """Ends the copy when a packed folder no longer stands where it stood at the start."""
    for p, was in sorted(roots.items()):
        if identity(p) != was:
            stop("%s went away while it was being copied. Nothing was kept; older copies are as they were." % p, "missing", p)


def identity(path):
    """Which folder stands at `path` (a file: on which drive, since a program may replace it). None: nothing."""
    try:
        st = os.stat(path)
    except OSError:
        return None
    return (st.st_dev, st.st_ino if stat.S_ISDIR(st.st_mode) else 0)


SECRET_KEY = re.compile(r"token|secret|password|webhook_url|api[-_]?key|private[-_]?key|access[-_]?key|authorization|credential|cookie|passwd|passphrase"
                        r"|(?<![a-z])(?<!^-)(pass|pwd)(?![a-z])", re.I)  # "--pass" is a flag for a key, ffmpeg's "-pass 1" is not
# a key inside a command line or a text: "--api-key=...", "Authorization: ...", or the key itself by how it starts
SECRET_VALUE = re.compile(r"(token|secret|password|api[-_]?key|authorization|credential)s?(\\*[\"'])?\s*[=:]\s*\S|bearer\s+\S"
                          # the word may go on (API_TOKEN_PROD=, private-key:); then a path, a variable or a number is no key
                          r"|(token|secret|password|api[-_]?key|private[-_]?key|access[-_]?key|authorization|credential)s?"
                          r"(([_-]|key)[\w-]*)?(\\*[\"'])?\s*[=:]\s*(\\*[\"'])?(?![$/~.=\s\"'\\]|\d+\b)\S"
                          r"|(^|[\s=\"'/:@])(sk-|sk_live_|sk_test_|rk_live_|ghp_|gho_|ghs_|ghu_|ghr_|github_pat_|glpat-|xox[abpe]-|xapp-)"
                          r"[A-Za-z0-9_-]{8}|(^|[\s=\"'/:@])(?-i:AKIA|ASIA)(?-i:[A-Z0-9]{12})"
                          # a Telegram bot's token, a Google key, and a key named in an address
                          r"|(?<!\d)\d{6,12}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])|(?<![A-Za-z0-9_-])(?-i:AIza)[A-Za-z0-9_-]{35}"
                          r"|[?&]key=(?![$<{\s\"'&])."
                          # name and password in an address; webhook addresses, whose path is the key
                          r"|://[^/\s:@\"']*:(?!\$)[^/\s@\"']+@|hooks\.slack\.com/(services|workflows|triggers)/\w"
                          r"|discord(app)?\.com/api/(v\d+/)?webhooks/\d"
                          # -u name:password (not a user and group by number or by one name, and not a time format)
                          r"|(^|\s)(-[a-z]{0,3}u|--user)(\s+|=)[\"']?(?!\d+:\d)(?!(?P<same>[\w-]+):(?P=same)\b)\w[^\s:\"'$/]*:[^\s\"'$]"
                          # pass, passwd, pwd and passphrase as an assignment or a long flag; a path or a variable is not one
                          r"|((?<!by)(?<!com)(pass|passwd|passphrase)|(?<!old)pwd)(=|\\*[\"']\s*:\s*)(\\*[\"'])?"
                          r"(?![$/~.=\s\"'\\])[^\s\"'&|;]"
                          r"|(^|\s)--(pass|passwd|pwd|passphrase)(\s+|=)[\"']?(?![$/~.-])[^\s\"']", re.I)


FREE_TEXT = {"threads": ("name", "topic"), "jobs": ("name", "description")}
# How many tokens, not a token: "--max-thinking-tokens 3000", "max_tokens=3000"
TOKEN_COUNT = re.compile(r"tokens(\\*[\"'])?(\s*[=:]\s*|\s+)(\\*[\"'])?\d+(?![\w:-]|\.\w)", re.I)
# Maps whose keys are a job's or a thread's name, and files that are such a map: a key there says nothing about its value
BY_NAME = ("jobs", "threads", "offers", "inflight", "runs", "notified", "ingested", "repairs")
BY_NAME_FILES = ("terminal-flips.json", "pauses.json", "nyx-agents.json", "nyx-agents-seen.json")


def without_secret_args(args):
    """A list of start arguments without keys: an argument that holds one, and a flag that names one together with what follows."""
    out, skip = [], False
    for at, a in enumerate(args):
        if skip:
            skip = False
        elif isinstance(a, str) and holds_key(a):
            if out and str(out[-1]).startswith("-") and "=" not in str(out[-1]):
                out.pop()  # its flag
        elif isinstance(a, str) and out and str(out[-1]).startswith("-") and SECRET_VALUE.search("%s %s" % (out[-1], a)):
            out.pop()  # "-u" and "name:password" tell only together
        elif isinstance(a, str) and a.startswith("-") and "=" not in a and SECRET_KEY.search(a) and not (
                a.lower().endswith("tokens") and str(next(iter(args[at + 1:]), "")).isdigit()):
            skip = True
        else:
            out.append(without_secrets(a))
    return out


def holds_key(text):
    """A key in a text: by its form, or a flag that only shows as one word by word ("--token abc")."""
    text = TOKEN_COUNT.sub("n", text)
    words = text.split()
    return bool(SECRET_VALUE.search(text)) or (len(words) > 1 and without_secret_args(words) != words)


def without_secrets(value, words=(), by_name=False):
    """Settings as they go into the copy: no start-up environment but the two folder names, and no token, key or webhook address.
    Every text is searched but the free ones named in `words`: a thread's name and topic, a job's name and description.
    `by_name`: the keys of `value` are jobs' or threads' names."""
    if isinstance(value, list):
        return without_secret_args(value)
    if isinstance(value, str) and holds_key(value):
        return ""
    if not isinstance(value, dict):
        return value
    out = {}
    for k, v in value.items():
        if k == "env" and isinstance(v, dict) and not by_name:
            out[k] = {n: v[n] for n in ("TALOS_APP_HOME", "CLAUDE_CONFIG_DIR") if n in v}
        elif not by_name and SECRET_KEY.search(k) and not k.lower().endswith("_id") and isinstance(v, (str, list, dict)) and not (
                k.lower().endswith("tokens") and str(v).isdigit()):
            continue
        elif k in words and isinstance(v, str):
            out[k] = v
        elif k in FREE_TEXT and isinstance(v, list):
            out[k] = [without_secrets(item, FREE_TEXT[k]) for item in v]
        else:
            out[k] = without_secrets(v, by_name=not by_name and k in BY_NAME)
    return out


# what a command job runs instead of a command that held a key: the scheduler accepts it, and it does nothing but say so
COMMAND_GONE = "echo 'The command was left out of the copy. Enter it again.' >&2; exit 1"


def job_record(job, by_name=False):
    """One job as it goes into the copy: its name and description word for word, everything else searched."""
    kept = without_secrets(job, FREE_TEXT["jobs"], by_name)
    if isinstance(job, dict) and "command" in job and kept["command"] != job["command"]:
        kept["command"] = COMMAND_GONE
    return kept


def from_bridge_env(home, name, value):
    """Only the last assignment counts, as in the bridge. Never fall back to an earlier server."""
    try:
        with open(os.path.join(home, "bridge.env"), encoding="utf-8", errors="replace") as f:
            lines = re.findall(r"^[ \t]*(?:export[ \t]+)?%s[ \t]*=(.*)$" % name, f.read(), re.M)
    except FileNotFoundError:
        return None
    except OSError as e:
        stop("the server settings could not be read", "denied" if isinstance(e, PermissionError) else "read")
    last = lines[-1].strip() if lines else ""
    if len(last) >= 2 and last[0] in "\"'" and last[0] == last[-1]:
        last = last[1:-1]
    return last if re.fullmatch(value, last) else None


class Stop(Exception):
    """Nothing was packed, and why. `name` is what the app's card may show: a file's or folder's own name, never its path."""

    def __init__(self, message, why="setup", name=None):
        super().__init__(message)
        self.why, self.name = why, name


def shown(name):
    """A file's or drive's name is someone else's text: one line, and no character that moves or hides what follows it."""
    return "".join("?" if unicodedata.category(c)[0] == "C" or c in "\u2028\u2029" else c for c in name)


def quoted(text):
    """One word for a command line in Terminal, on one line, whatever the name holds."""
    if shown(text) == text:
        return "'%s'" % text.replace("'", "'\\''")
    out = []
    for c in text:
        if c in "\\'":
            out.append("\\" + c)
        elif 0xDC80 <= ord(c) <= 0xDCFF:  # a byte of the name that is not UTF-8
            out.append("\\x%02x" % (ord(c) - 0xDC00))
        elif shown(c) != c:
            out.append("".join("\\x%02x" % b for b in c.encode("utf-8", "surrogatepass")))
        else:
            out.append(c)
    return "$'%s'" % "".join(out)


def stop(message, why="setup", path=None):
    raise Stop(message, why, path and shown(os.path.basename(path.rstrip("/"))))


def say(line):
    if not APP:
        print(line)


def tell(**what):
    """One line for the app. A closed pipe is the app gone, which `tick` sees for itself."""
    if APP:
        try:
            print(json.dumps(what), flush=True)
        except OSError:
            pass


def tick(**what):
    """Called all through the work: ends it on Stop or when the app went away, and tells the app how far it is."""
    if STOPPED or (APP and os.getppid() != PARENT):
        raise KeyboardInterrupt
    if what and time.monotonic() - SAID[0] >= 0.5:
        SAID[0] = time.monotonic()
        tell(**what)


def on_signal(*_):
    # a flag too, in case the exception lands somewhere that swallows it. Once: a second Stop must not cut the clean-up short.
    STOPPED.append(True)
    for s in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(s, signal.SIG_IGN)
    raise KeyboardInterrupt


def asks(path):
    """The place in the home folder that macOS asks about before `path` can be read, or None."""
    home = fold(os.path.realpath(os.path.expanduser("~"))) + "/"
    top = fold(path)[len(home) :].split("/")[0] if fold(path).startswith(home) else ""
    return top if top in ASKS else None


def full(path):
    """The real path, its folders written as the disk has them: "~/Agent" and "~/agent" are one folder on most Macs."""
    path = os.path.realpath(os.path.expanduser(path))
    if UNASKED and asks(path) in UNASKED:
        return path
    for folder, rest in ((path, ""), os.path.split(path)):
        try:
            fd = os.open(folder, getattr(os, "O_EVTONLY", 0x8000) | os.O_DIRECTORY) if hasattr(fcntl, "F_GETPATH") else None
        except OSError:
            continue
        if fd is None:
            break
        try:
            return os.path.join(os.fsdecode(fcntl.fcntl(fd, fcntl.F_GETPATH, bytes(1024)).rstrip(b"\0")), rest).rstrip("/") or "/"
        except OSError:
            break
        finally:
            os.close(fd)
    return path


def read(path):
    try:
        with open(full(path), encoding="utf-8") as f:
            return f.read().strip()
    except FileNotFoundError:
        return ""
    except (OSError, UnicodeDecodeError) as e:
        hint = " " + ALLOW if isinstance(e, PermissionError) else ""
        stop("%s can't be read (%s).%s" % (path, getattr(e, "strerror", None) or e, hint),
             "denied" if hint else "read", path)


def settings(path, what):
    try:
        conf = json.loads(read(path) or "{}")
    except ValueError:
        conf = None
    if not isinstance(conf, dict):
        stop("%s is damaged, so %s can't be found." % (path, what), "damaged", path)
    return conf


def moved_app_home(agent):
    """Where the bridge keeps its key and history, when the agent folder's .mcp.json names another place than ~/.config/talos."""
    path = os.path.join(full(agent), ".mcp.json")
    try:
        return json.loads(read(path) or "{}")["mcpServers"]["talos-app"]["env"]["TALOS_APP_HOME"]
    except ValueError:
        stop("%s is damaged, so the bridge's folder can't be found." % path, "damaged", path)
    except (KeyError, TypeError):
        return None


def link_on(path):
    """The first link on the way to `path` below the home folder, or None. It is packed as a link, so the path works on the new Mac."""
    home, at = os.path.expanduser("~"), os.path.abspath(os.path.expanduser(path))
    if not at.startswith(home + "/"):
        return None
    part = home
    for name in at[len(home) + 1:].split("/"):
        part = os.path.join(part, name)
        if os.path.islink(part):
            return part
    return None


def thread_folders(app_homes):
    """The folders that threads were given for themselves (threads[].session_opts.cwd in the bridge's config.json)."""
    out = []
    for app in sorted(app_homes):
        path = os.path.join(full(app), "config.json")
        try:
            threads = json.loads(read(path) or "{}").get("threads") or []
            out += [(t.get("session_opts") or {}).get("cwd") for t in threads]
        except (ValueError, AttributeError, TypeError):
            stop("%s is damaged, so the threads' folders can't be found." % path, "damaged", path)
    return [p for p in out if isinstance(p, str) and p]


def usable(rel):
    """Whether a folder of the person's may go to this place in the home folder: none that is hidden, and not the Library, where a
    file can start by itself."""
    parts = rel.split("/")
    return bool(rel) and not any(p.startswith(".") for p in parts) and fold(parts[0]) not in ("library", "applications", "public")


def project_place(rel):
    """The same for a project folder, which comes back to exactly this place."""
    return usable(rel) and fold(rel) not in EVERY_HOME


def outside_place(path):
    """The same for one outside the home folder: a folder of the person's, such as one in the shared folder of all users."""
    parts = fold(path).split("/")[1:]
    return (len(parts) > (2 if parts[0] == "users" else 1) and parts[0] not in NO_PROJECTS
            and not any(p.startswith(".") or p in ("library", "applications") for p in parts))


def measure(path, end):
    """The size of a project folder, and whether all of it was counted before `end`. None when it can't go along: part of it is on
    another drive, was never downloaded from the cloud, or can't be read; "refused" when macOS keeps Talos out of it. A folder is
    judged before it is opened, since that alone can download it."""
    size, todo, device = 0, [path], os.stat(full("~")).st_dev
    cloud = lambda st: getattr(st, "st_flags", 0) & IN_THE_CLOUD
    while todo:
        at = todo.pop()
        try:
            st = os.lstat(at)
            if st.st_dev != device or cloud(st):
                return None
            with os.scandir(at) as names:
                for e in names:
                    tick()
                    if end and time.monotonic() > end:
                        return size, False
                    st = e.stat(follow_symlinks=False)
                    if stat.S_ISDIR(st.st_mode):
                        todo.append(e.path)
                    elif stat.S_ISREG(st.st_mode):
                        if cloud(st) or re.match(r"\..+\.icloud$", e.name) or not os.access(e.path, os.R_OK):
                            return None
                        size += st.st_size
        except FileNotFoundError:
            if at == path:
                return None
        except OSError as e:
            return "refused" if e.errno == errno.EPERM and asks(at) else None
    return size, True


def project_folders(outside, seconds=None):
    """Which of the threads' own folders can go along, how large they are, whether all was counted, which are only named, which macOS
    keeps Talos out of, and which of the first were not opened yet."""
    end, home = seconds and time.monotonic() + seconds, full("~") + "/"
    take, named, refused, unread, size, whole = [], [], [], [], 0, True
    for p in sorted(outside, key=lambda x: (len(x), x)):
        if under(p, take):
            continue
        good = project_place(p[len(home) :]) if p.startswith(home) else outside_place(p)
        if good and asks(p) in UNASKED:
            take.append(p)
            unread.append(p)
            continue
        got = measure(p, end) if good else None
        if got == "refused":
            refused.append(p)
        elif got:
            take.append(p)
            size, whole = size + got[0], whole and got[1]
        else:
            named.append(p)
    return take, size, whole, named, refused, unread


def look(asked):
    """For the card, before a copy: which project folders there are. Nothing is written. `unread`: whole paths, for the app to open."""
    UNASKED.extend(a for a in ASKS if a not in asked)
    take, size, whole, named, refused, unread = project_folders(folders()[4]["label"]["outside"], LOOK_SECONDS)
    names = lambda ps: [shown(os.path.basename(p)) for p in ps]
    print(json.dumps({"projects": names(take), "bytes": size, "counted": whole, "named": names(named), "refused": names(refused),
                      "unread": unread}), flush=True)


def left_out(found, threads, projects=()):
    """What a new Mac would miss: threads' own folders, and links in the packed folders that lead out of them. A project's links into a
    hidden folder or the Library lead to its tools, which are installed again."""
    inside = lambda p: any((p + "/").startswith(f + "/") for f in found)
    home = full("~") + "/"
    kit = full("~/.local/share/talos")  # the installer makes this again
    out = {full(t) for t in threads if not inside(full(t))} - {"/"}
    for f in found:
        for d, dirs, names in os.walk(f):
            for n in dirs + names:
                p = os.path.join(d, n)
                if os.path.islink(p) and os.path.exists(p):
                    to = os.path.realpath(p)
                    if f in projects and to.startswith(home) and not usable(to[len(home) :]):
                        continue
                    if to.startswith((full("~") + "/", "/Volumes/")) and not inside(to) and not (to + "/").startswith(kit + "/"):
                        out.add(to)
    return sorted(out)


def session_name(folder):
    return "".join(c if c.isascii() and c.isalnum() else "-" * (2 if ord(c) > 0xFFFF else 1) for c in folder)


def conversations(config_dirs, work):
    """Claude Code's folders for the sessions that ran in `work`, under each config folder's `projects`. It names them after the
    session's folder with every other character than a letter or digit turned into "-" (a long name is cut and gets a hash)."""
    names = set()
    for w in work:
        for p in (os.path.abspath(os.path.expanduser(w)), full(w)):
            names.add(session_name(p))
    out = []
    for c in config_dirs:
        root = os.path.join(c, "projects")
        try:
            there = os.listdir(root)
        except FileNotFoundError:
            continue
        except OSError as e:
            stop("%s can't be read (%s).%s" % (root, e.strerror or e, " " + ALLOW if isinstance(e, PermissionError) else ""),
                 "denied" if isinstance(e, PermissionError) else "read", root)
        for n in names:
            out += [os.path.join(root, t) for t in there if t == n or (len(n) > 200 and t.startswith(n[:200] + "-"))]
    return out


def folders(more=(), projects=()):
    """Every folder to pack, links resolved, none inside another, and the links that lead to them. Never the home folder itself or a
    folder around it. `projects`: the threads' own folders that go along (`project_folders`)."""
    more = [*more, *projects]
    app = settings(APP_SETTINGS, "the agent's folder")
    agents = [a for a in (app.get("agent_dir"), read("~/.config/talos/agent-dir")) if isinstance(a, str) and a]
    there = [a for a in agents if os.path.isdir(full(a))]
    if not there:
        stop("the agent's folder was not found (%s). If it is on another drive, plug that in."
             % (" and ".join(agents) or "no Talos setting names one"), "missing", agents[0] if agents else None)
    conf = settings("~/.config/chronos/config.json", "the scheduler's folders")
    env = app.get("env") if isinstance(app.get("env"), dict) else {}
    homes = [os.environ.get("TALOS_APP_HOME"), env.get("TALOS_APP_HOME")] + [moved_app_home(a) for a in there]
    named = homes + [read("~/.config/talos/vault-dir")] + list(more)
    for w in named:
        if w and not os.path.exists(full(w)):
            stop("%s was not found. If it is on another drive, plug that in." % w, "missing", w)
    want = there + [APP_SETTINGS, "~/.config/talos"] + named
    want += ["~/.config/chronos", conf.get("home_dir") or "~/.chronos"]
    jobs = [conf.get(k) for k in ("home_dir", "state_dir", "jobs_file", "jobs_dir", "workspace")]
    want += jobs
    apps = {full(a) for a in ["~/.config/talos/app"] + homes if a}
    threads = thread_folders(apps)
    claude = [c for c in ("~/.claude", env.get("CLAUDE_CONFIG_DIR"), os.environ.get("CLAUDE_CONFIG_DIR"))
              if isinstance(c, str) and c.startswith(("/", "~/"))]
    talks = {full(t) for t in conversations({os.path.abspath(os.path.expanduser(c)) for c in claude}, there + threads)}
    want += talks
    want = [w for w in want if isinstance(w, str) and w]
    home, found = full("~"), []
    for p in sorted({full(w) for w in want}, key=lambda x: (len(x), x)):
        if not os.path.exists(p) or (home + "/").startswith(p.rstrip("/") + "/"):
            continue
        if not any(p.startswith(f + "/") for f in found):
            found.append(p)
    links = {link_on(w) for w in want} - {None}
    gone = {full(a) for a in agents + jobs if isinstance(a, str) and a and not os.path.exists(full(a))}
    links = sorted(x for x in links if not any(x.startswith(f + "/") for f in found))
    moved = [full(h) for h in homes if h and full(h) != full("~/.config/talos/app")]
    # a scheduler folder inside a Talos home has no rules of its own: Talos's hold there
    talos = {fold(t) for t in apps | {full("~/.config/talos")}}
    sched = {k: v for k, v in conf.items()
             if not (k in ("state_dir", "jobs_dir") and isinstance(v, str) and under(fold(full(v)), talos))}
    # own folders: the later line wins, so a Talos home stays one even where the scheduler's settings name it too
    own = {full(d): None for d in (sched.get("state_dir"), sched.get("jobs_dir")) if isinstance(d, str) and os.path.isdir(full(d))}
    own.update({full("~/.config/chronos"): CHRONOS_CONF_KEEP, full(conf.get("home_dir") or "~/.chronos"): CHRONOS_KEEP,
                full("~/.config/talos"): TALOS_KEEP})
    own.update({a: APP_KEEP for a in apps})
    # never the home folder or one around it: its rules would be everyone's
    own = {f: keep for f, keep in own.items() if not (fold(full("~")) + "/").startswith(fold(f) + "/")}
    person = there + threads + list(more) + [read("~/.config/talos/vault-dir"), conf.get("workspace")]
    person += [os.path.join(a, "private-agent-vault") for a in apps]
    person = {full(w) for w in person if isinstance(w, str) and w}
    # the files with keys that the scheduler's variables can move elsewhere (its notify and mail examples)
    never = {full(os.environ[k]) for k in ("CHRONOS_NOTIFY_ENV", "CHRONOS_GMAIL_ENV") if os.environ.get(k)}
    active = moved[0] if moved else full("~/.config/talos/app")
    server = (from_bridge_env(active, "TALOS_APP_RELAY_URL", r"https://(?!127\.|localhost\b)[A-Za-z0-9.-]+(?::\d{1,5})?/*") or "").rstrip("/")
    facts = {"agent": there[0], "app_home": moved[0] if moved else None,
             "history_days": from_bridge_env(active, "TALOS_APP_HISTORY_DAYS", r"\d{1,6}"),
             "server": server or None,
             "relay_here": (not server or server.endswith(".ts.net")) and os.path.isdir(os.path.join(active, "relay-local")),
             "gate": Gate(own, {full(a) for a in there}, never, jobs_folders(conf), *scheduler_files(conf)),
             # what must still stand where it stood when the copy is done
             "roots": {p: identity(p) for p in set(found) | {w for w in person if os.path.exists(w)}}}
    # what each folder is, by where it really lies: the new Mac puts it where Talos looks for it there
    role = dict.fromkeys(found, "folder")
    role.update(dict.fromkeys(set(projects) & set(found), "project"))
    role.update(dict.fromkeys(talks & set(found), "talks"))
    for key, what in (("state_dir", "chronos-state"), ("jobs_dir", "chronos-jobs"), ("jobs_file", "chronos-jobs-file")):
        if isinstance(sched.get(key), str) and sched[key]:
            role[full(sched[key])] = what
    role.update({full(conf.get("home_dir") or "~/.chronos"): "chronos", full("~/.config/chronos"): "chronos-conf",
                 full("~/.config/talos"): "talos", full(APP_SETTINGS): "settings"})
    role[active] = "app"
    role[full(there[0])] = "agent"
    facts["label"] = {
        "talos_copy": LABEL_VERSION, "release": release(), "made_at": datetime.datetime.now().astimezone().isoformat(timespec="seconds"), "home": full("~"),
        "folders": sorted(role.items()), "links": sorted((x, full(x)) for x in links),
        "worked_in": sorted({p for w in there + threads for p in (os.path.abspath(os.path.expanduser(w)), full(w))}),
        # threads' own folders that are not in the copy: the new Mac says that they have to be copied by hand. Never the whole disk
        "outside": sorted({full(t) for t in threads if full(t) != "/" and (os.path.isdir(full(t)) or full(t).startswith("/Volumes/"))
                           and not under(full(t), found)}),
        "server": None if facts["relay_here"] else facts["server"], "history_days": facts["history_days"]}
    return found, links, threads, sorted(gone), facts


# A folder opened only to go through it: it need not be readable. macOS has O_SEARCH for that, which Python 3.9 does not name.
THROUGH = getattr(os, "O_PATH", 0x40000000) | os.O_DIRECTORY | os.O_NOFOLLOW
SWAPPED = (errno.ELOOP, errno.ENOTDIR)  # a link stands where a file or folder was


def through(path):
    """The folder `path` lies in, opened one name after the other from the top, never through a link. The packed folders are real
    paths, so a link on the way was put there after the look at it, and could lead to a key."""
    at = os.open("/", THROUGH)
    try:
        for name in path.split("/")[1:-1]:
            below = os.open(name, THROUGH, dir_fd=at)
            os.close(at)
            at = below
    except OSError as e:
        os.close(at)
        e.filename = path
        raise
    return at


def reach(path, flags=0):
    """`path` itself, opened to read and never through a link. A pipe put there does not hold the copy up."""
    at = through(path)
    try:
        return os.open(os.path.basename(path), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | flags, dir_fd=at)
    except OSError as e:
        e.filename = path
        raise
    finally:
        os.close(at)


def reach_file(path):
    f = os.fdopen(reach(path), "rb")
    if stat.S_ISREG(os.fstat(f.fileno()).st_mode):
        return f
    f.close()
    raise OSError(errno.ELOOP, "is no longer a file", path)


def is_database(f):
    head = f.read(16)
    f.seek(0)
    return head == b"SQLite format 3\0"


class Folder:
    """An open folder, as tarfile asks for a file."""

    def __init__(self, fd, name):
        self.fd, self.name = fd, name

    def fileno(self):
        return self.fd


def open_files():
    """Every file this process has open now: number -> which file it is."""
    out = {}
    for n in os.listdir("/dev/fd"):
        try:
            st = os.fstat(int(n))
        except (OSError, ValueError):
            continue
        if stat.S_ISREG(st.st_mode):
            out[int(n)] = (st.st_dev, st.st_ino)
    return out


class DriveError(Exception):
    """The drive can't take more, as opposed to a file that can't be read."""

    def __init__(self, e):
        super().__init__(getattr(e, "strerror", None) or str(e))
        self.errno = getattr(e, "errno", None) or (errno.ENOSPC if "full" in str(e) else None)


def why_drive(e):
    """What the card says went wrong with the drive."""
    return {errno.ENOSPC: "full", errno.EDQUOT: "full", errno.EFBIG: "too_big", errno.EROFS: "read_only",
            errno.EACCES: "denied", errno.EPERM: "denied"}.get(e.errno, "drive_gone")


class Drive:
    def __init__(self, f):
        self.f, self.tell = f, f.tell

    def write(self, data):
        tick(copied=self.f.tell())
        try:
            return self.f.write(data)
        except OSError as e:
            raise DriveError(e)


class Exactly:
    """Reads a file as long as it was when it was opened: what a program adds is left out, what it cuts off is filled with zeros."""

    def __init__(self, f):
        self.f, self.problem, self.short = f, None, False
        self.sum = hashlib.sha256()  # of what went into the copy, for the read-back

    def read(self, n):
        try:
            data = b"" if self.problem else self.f.read(n)
        except OSError as e:
            data, self.problem = b"", e
        self.short = self.short or len(data) < n
        data += bytes(n - len(data))
        self.sum.update(data)
        return data


def entry_sum(info, body):
    """What the seal at the end covers of one entry: its name, kind, size, where a link leads, and its bytes."""
    said = "%s\0%s\0%d\0%s\0" % (info.name, info.type.decode("latin-1"), info.size if info.isreg() else 0, info.linkname)
    return hashlib.sha256(said.encode("utf-8", "surrogateescape") + body).digest()


class Copy:
    def __init__(self, out, scratch, gate, roots):
        self.tar = tarfile.open(fileobj=out, mode="w", format=tarfile.PAX_FORMAT)
        self.scratch, self.gate, self.failed, self.notes, self.changed, self.stayed = scratch, gate, [], [], [], []
        self.sums, self.members, self.roots, self.gone = {}, 0, roots, []
        self.seal = hashlib.sha256()

    def problem(self, e, path):
        if not isinstance(e, FileNotFoundError) and getattr(e, "errno", None) not in SWAPPED:
            self.failed.append((getattr(e, "filename", None) or path, e))
            return
        still_there(self.roots)  # at once: by the end the folder may be back
        if path in self.roots:
            stop("%s went away while it was being copied. Nothing was kept." % path, "missing", path)
        if not path.endswith(BESIDE):  # SQLite removes its own files all the time
            self.gone.append(path)

    def add(self, path):
        """A folder with all that is in it, a file, or a link as a link. Links are not followed. Sockets and the like are not files."""
        if self.gate.keeps_back(path):
            self.stayed.append(path)
            return
        try:
            mode = os.lstat(path).st_mode
            if stat.S_ISREG(mode):
                return self.file(path)
            if not stat.S_ISDIR(mode) and not stat.S_ISLNK(mode):
                return
            info, names = self.tar.gettarinfo(path, path.lstrip("/")), []
            if stat.S_ISLNK(mode) and not info.issym():
                raise OSError(errno.ELOOP, "is no longer a link", path)
            if stat.S_ISDIR(mode):
                fd = reach(path, os.O_DIRECTORY)
                try:
                    info, names = self.tar.gettarinfo(arcname=path.lstrip("/"), fileobj=Folder(fd, path)), sorted(os.listdir(fd))
                finally:
                    os.close(fd)
        except OSError as e:
            return self.problem(e, path)
        self.put(info)
        for n in names:
            self.add(os.path.join(path, n))

    def put(self, info, body=None):
        tick()
        self.tar.addfile(info, body)
        self.members += 1
        if body:
            self.sums[self.members] = body.sum.digest()
        self.seal.update(entry_sum(info, self.sums.get(self.members, b"")))

    def note(self, name, what):
        """An entry of the copy's own, in the home folder so that a copy unpacked by hand stays inside it."""
        info, data = tarfile.TarInfo(os.path.join(full("~"), name).lstrip("/")), json.dumps(what).encode()
        info.size, info.mode, info.mtime = len(data), 0o600, int(time.time())
        self.put(info, Exactly(io.BytesIO(data)))

    def check(self, path):
        """Reads the finished file back from the drive: every entry is there, and holds the bytes that were put in."""
        seen, count, seal = {}, 0, hashlib.sha256()
        with open(path, "rb") as f:
            if hasattr(fcntl, "F_NOCACHE"):
                fcntl.fcntl(f.fileno(), fcntl.F_NOCACHE, 1)  # from the drive, not from memory
            with tarfile.open(fileobj=f, mode="r:") as tar:
                for info in tar:
                    count += 1
                    if info.isreg():
                        body, sum_ = tar.extractfile(info), hashlib.sha256()
                        for part in iter(lambda: body.read(1 << 20), b""):
                            tick(checking=True)
                            sum_.update(part)
                        seen[count] = sum_.digest()
                    seal.update(entry_sum(info, seen.get(count, b"")))
        return count == self.members and seen == self.sums and seal.digest() == self.seal.digest()

    def file(self, path):
        """One file, opened once: what it is and what is copied are asked of that open file, whatever is done to its name meanwhile."""
        for end in BESIDE:
            base = path[: -len(end)]
            if path.endswith(end) and os.path.isfile(base) and base not in self.notes:
                with reach_file(base) as f:
                    if is_database(f):
                        return
        with reach_file(path) as f:
            if is_database(f) and self.database(path, f):
                return
            if fold(path) == fold(full(APP_SETTINGS)) or (fold(os.path.basename(path)) == "config.json"
                                                          and self.gate.rules(os.path.dirname(path))):
                return self.settings(path, f)
            record = fold(path).endswith(".json") and under(fold(path), self.gate.scheduler)
            if record or fold(path) in self.gate.registries:
                return self.settings(path, f, records=True)
            if fold(path).endswith((".json", ".jsonl")) and self.gate.data(path):
                return self.lines(path, f) if fold(path).endswith(".jsonl") else self.settings(path, f, data_file=True)
            body = Exactly(f)
            self.put(self.whole(path, f), body)
        if body.problem:
            self.problem(body.problem, path)
        elif body.short:
            self.changed.append(path)

    def whole(self, path, f):
        """The entry of a file whose bytes go in anew: never as a second name of one that is in already."""
        info = self.tar.gettarinfo(arcname=path.lstrip("/"), fileobj=f)
        info.type, info.linkname, info.size = tarfile.REGTYPE, "", os.fstat(f.fileno()).st_size
        return info

    def settings(self, path, f, records=False, data_file=False):
        """A settings file of Talos's, or with `records` a file of the scheduler's that may hold job records, rewritten without
        what is secret in it. Nothing secret: its own bytes."""
        info = self.whole(path, f)
        registry = fold(path) == self.gate.registry
        try:
            raw = f.read()
            said = json.loads(raw)
            by_name = os.path.basename(path) in BY_NAME_FILES
            if not records:
                kept = without_secrets(said, by_name=by_name)
                if os.path.basename(path) == "config.json" and isinstance(kept, dict):
                    kept.pop("peers", None)  # a linked agent's address may carry a token: the links are made again
            else:
                kept = [job_record(j) for j in said] if isinstance(said, list) else job_record(said, by_name)
            data = raw if kept == said else json.dumps(kept, indent=2).encode()
        except ValueError:
            if registry:
                stop("the schedule list is damaged", "damaged", path)
            if not (records or data_file):
                return self.problem(OSError("damaged"), path)  # Talos's settings: the copy is no use without them
            return self.stayed.append(path + " (damaged)")  # left out, since what it holds can't be told
        if registry and (not isinstance(said, list) or not all(isinstance(j, dict) for j in said)):
            stop("the schedule list is damaged", "damaged", path)
        if kept != said and under(fold(path), self.gate.approved):  # an approval is of exactly these words: asked again
            return self.stayed.append('the job "%s": approve it again' % os.path.splitext(os.path.basename(path))[0])
        info.size = len(data)
        self.put(info, Exactly(io.BytesIO(data)))
        if kept == said:
            return
        if registry and isinstance(said, list):  # by name, so each can be filled in again
            self.stayed += ['the job "%s": a key or a command with one; enter it again' % (a.get("name") or a.get("id"))
                            for a, b in zip(said, kept) if a != b]
        else:
            self.stayed.append(path + " (only the keys and start-up values in it)")

    def lines(self, path, f):
        """A file of one record a line (the scheduler's run records, a job's data), each rewritten without what is secret in it."""
        info = self.whole(path, f)
        out, touched = [], False
        for line in f:
            try:
                said = json.loads(line)
                kept = without_secrets(said)
            except ValueError:
                touched = touched or bool(line.strip())  # a line nobody can read stays behind
                continue
            touched = touched or kept != said
            out.append(line if kept == said else json.dumps(kept).encode() + b"\n")
        data = b"".join(out)
        info.size = len(data)
        self.put(info, Exactly(io.BytesIO(data)))
        if touched:
            self.stayed.append(path + " (only the lines' keys, and lines that can't be read)")

    @staticmethod
    def open(path):
        """Read-only where that works. Apple's SQLite can't open a WAL database read-only when no program has it open and nothing is
        beside it. Opened for writing it works, with the same locks: the data stays as it is, SQLite only adds its -wal and -shm files."""
        uri = "file:%s?mode=" % urllib.parse.quote(path)
        db = None
        try:
            db = sqlite3.connect(uri + "ro", uri=True, timeout=60)
            db.execute("pragma schema_version").fetchone()
            return db
        except sqlite3.OperationalError as e:
            if db:
                db.close()
            if "locked" in str(e):
                raise sqlite3.OperationalError(LOCKED)
            if "unable to open" not in str(e):
                raise
        db = sqlite3.connect(uri + "rw", uri=True, timeout=60)
        db.execute("pragma schema_version").fetchone()  # so that everything it reads is open when `same` looks
        return db

    @staticmethod
    def same(path, f, was):
        """SQLite opens a database by its name, and follows links. So what it really has open is asked: the file that was looked at,
        and its own files beside it."""
        st = os.fstat(f.fileno())
        checked = (st.st_dev, st.st_ino)
        mine, at = {checked}, through(path)
        try:
            for end in BESIDE:
                try:
                    st = os.stat(os.path.basename(path) + end, dir_fd=at, follow_symlinks=False)
                    mine.add((st.st_dev, st.st_ino))
                except FileNotFoundError:
                    pass
        finally:
            os.close(at)
        new = [which for n, which in open_files().items() if was.get(n) != which]
        return checked in new and set(new) <= mine

    def database(self, path, f):
        """Adds SQLite's own backup of a database. False: it is damaged, so the caller copies the file as it is."""
        def step(status, _left, _all):  # without this, backup() tries a locked database for ever
            tick()
            if status in (SQLITE_BUSY, SQLITE_LOCKED):
                raise sqlite3.OperationalError(LOCKED)

        try:
            open(self.scratch, "xb").close()
        except OSError as e:
            raise DriveError(e)
        # `f` stays open until SQLite is done: closing a file ends every lock this process has on it
        was = open_files()
        try:
            source = self.open(path)
            try:
                if not self.same(path, f, was):
                    raise OSError(errno.ELOOP, "was replaced", path)
                copy = sqlite3.connect(self.scratch)
                try:
                    source.backup(copy, progress=step)
                finally:
                    copy.close()
            finally:
                source.close()
        except OSError:
            os.remove(self.scratch)
            raise
        except sqlite3.DatabaseError as e:
            os.remove(self.scratch)
            tick()  # Stop, when it came during the backup
            if "full" in str(e):
                raise DriveError(e)
            if "malformed" in str(e) or "not a database" in str(e):  # Python 3.9 has no other sign of damage
                self.notes.append(path)
                return False
            self.failed.append((path, e))
            return True
        info = self.whole(path, f)
        with open(self.scratch, "rb") as kept:
            info.size = os.fstat(kept.fileno()).st_size
            self.put(info, Exactly(kept))
        os.remove(self.scratch)
        return True


def not_complete(failed):
    say("The copy is NOT complete, so it was deleted. These could not be read:")
    for path, e in failed[:10]:
        say("  %s (%s)" % (path, getattr(e, "strerror", None) or e))
    if len(failed) > 10:
        say("  and %d more" % (len(failed) - 10))
    denied = any(isinstance(e, PermissionError) for _, e in failed)
    if denied:
        say(ALLOW)
    tell(failed="denied" if denied else "read", name=shown(os.path.basename(failed[0][0])))
    sys.exit(1)


def running(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except OSError:
        pass
    return True


def clean(drive):
    """Removes what runs that were cut off left on the drive: unfinished files hold private data. A run that still goes keeps its own."""
    for n in os.listdir(drive):
        m = LEFTOVER.match(n)
        if m and not (m.group(3) and running(int(m.group(3)))):
            try:
                os.remove(os.path.join(drive, n))
            except FileNotFoundError:
                pass


def flush(f):
    f.flush()
    try:
        fcntl.fcntl(f.fileno(), fcntl.F_FULLFSYNC)  # macOS: onto the drive itself, not only into its cache
    except (AttributeError, OSError):
        os.fsync(f.fileno())


def lock_names(drive):
    """Held until this run ends, so another run can't pick the same name between the look and the rename. No file for it: the
    folder itself is locked. A drive that can't lock goes without."""
    try:
        fcntl.flock(os.open(drive, os.O_RDONLY), fcntl.LOCK_EX)
    except OSError:
        pass


def free_name(drive, day):
    """A name no file has yet: an older copy is never replaced."""
    name, n = "talos-%s.tar" % day, 1
    while os.path.lexists(os.path.join(drive, name)):
        n += 1
        name = "talos-%s-%d.tar" % (day, n)
    return name


def flush_folder(path):
    try:
        fd = os.open(path, os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    except OSError:
        pass  # not every drive can; the file itself is flushed


def note_name():
    """The text file is this Mac's own: a second Mac on the same drive writes another."""
    mac = re.sub(r'[\\/:*?"<>|]', "-", shown(socket.gethostname().split(".")[0]))[:40]
    # two Macs can share a name, not their hardware number; only a few letters of its hash go on the drive
    return NOTE % (mac + " " + hashlib.sha256(str(uuid.getnode()).encode()).hexdigest()[:6])


def way_back(drive, name, facts, missing, stayed):
    """The text file beside the copy: docs/SETUP.md, "Set up the new Mac", with this Mac's own names filled in."""
    home = os.path.expanduser("~")
    user = shown(os.path.basename(home))
    remote = facts["label"]["server"]
    install = "./install.sh --yes --repoint --reinstall-chronos --no-relay-wait"
    if remote:
        install += " --relay-url https://<your server address>"
    if facts["agent"] and full(facts["agent"]) != full("~/talos-agent"):
        install += " --agent-dir " + quoted(full(facts["agent"]))
    if facts["app_home"]:
        install = "TALOS_APP_HOME=%s %s" % (quoted(facts["app_home"]), install)
    steps = [
        "Make the new Mac's account with the short name \"%s\", the same as on the old Mac (System Settings, Users & Groups). "
        "Do everything below in that account.\nYou see: the home folder is named \"%s\"." % (user, user),
        "Get the Talos code from its GitHub page and do steps 1 and 2 of its SETUP.md: the tools, the Claude sign-in, the code.\n"
        "You see: the checks in those two steps pass.",
        "Only on a Mac where Talos was never used: this puts every folder back and replaces files with the same name. Plug in "
        "this drive, open Terminal and run (if the drive has another name now, change it):\n\n    tar -xpf %s -C /\n\n"
        "You see: nothing is printed and the prompt comes back." % quoted(os.path.join(drive, name)),
    ]
    if missing:
        steps.append("These folders are NOT in the copy. Put them back where they were before you open Talos:\n%s\n"
                     "You see: each folder is in its old place."
                     % "\n".join("    the folder named \"%s\"" % shown(m) for m in missing))
    steps.append(
        "In your copy of the code, run these two. The first asks for your Mac password. The second takes about 10 minutes "
        "and can look stuck.\n\n    bash apps/desktop/scripts/make-signing-identity.sh\n    %s" % install
        + ("\n\nYou see: a line that starts with BRIDGE_PUBKEY= and the Talos app is installed. Don't open it yet." if remote else ""))
    if facts["history_days"] is not None:
        file = os.path.join(facts["app_home"] or os.path.join(home, ".config/talos/app"), "bridge.env")
        steps.append("Before you start the agent, set how long messages are kept:"
                     "\n\n    echo TALOS_APP_HISTORY_DAYS=%s >> %s\n\nYou see: nothing is printed."
                     % (facts["history_days"], quoted(file)))
    if remote:
        steps += [
            "The new Mac has a new key. On Railway, set BRIDGE_PUBKEY to the value after the =, set BRIDGE_PUBKEY_FORCE=1 and press "
            "Deploy. This shuts the old Mac out. (If your Talos server is someone else's, ask them to let your new Mac in.)\n"
            "You see: the deployment finishes without an error.",
            "Start the agent (SETUP.md, step 6), then run: talos-app doctor\nYou see: no line says FAIL. If Talos asks "
            "\"Allow Talos to update itself?\", check that it names your copy of the code and press Allow updates.",
            "Run: talos-app devices\nRemove anything you had removed before (talos-app devices revoke <id>). In the Talos menu "
            "bar item choose \"Connect this Mac\", then pair your phone and every browser again. If the iPhone says \"This is not your "
            "Mac\", remove the server there and pair again.\nYou see: your devices, and no others.",
            "On Railway, remove BRIDGE_PUBKEY_FORCE and press Deploy.\nYou see: the phone still reaches your agent.",
        ]
    elif facts["relay_here"]:
        steps.append("Your Talos server ran on this Mac. It is not in the copy and is set up fresh: run talos-app relay-local "
                     "install.\nYou see: it says the relay is running.")
    else:
        steps.append("Open Talos. Connect your phone again from the Talos menu.")
    steps += [
        "Give each webhook a new secret (Schedules, the job's trigger) and put it where the sender has it.\nYou see: a test "
        "delivery arrives.",
        "Enter your saved keys and tool sign-ins again, link your other agents again, add the tools you had added, and sign in "
        "again to the sites your agent's browser uses. If you had the guards on, install them again from Settings. Enter the values "
        "of Talos's and the scheduler's own .env files again (notify.env for notifications, bridge.env for your own settings such "
        "as the voice command), and any value you had set under the app's start options.\nYou see: your last messages are there, your schedules are listed under Schedules, and your "
        "agent remembers what you talked about.",
    ]
    need = ("You need your Claude sign-in, your passkey, and a phone or browser that is still connected to your agent." if remote else
            "Sign in to Claude again. Talos starts a new server on this Mac. Connect your phone again from the Talos menu.")
    return ("How to get your agent back\n\nInstall Talos on the new Mac and open it. On the first screen press \"I have a copy of my "
            "agent\", choose the file named below and follow the screens. %s The new Mac's account may have any name. "
            "If you still have the old Mac, shut it down once your agent is back.\n\n"
            "The long way is for when the short one does not work. Shut down the old Mac before you start it: your schedules then run on the "
            "new one right away.\n\nThe newest copy on this drive: %s\nThat file holds your messages and your "
            "settings, and your agent's folder whole, .env files in it too. A folder outside it (a thread's own, a project) is "
            "in it only if it was added; the steps below name any that are missing. Talos's own keys, saved keys and sign-ins are not in it: "
            "you pair, sign in and enter them again. A key written into a prompt, a script, a note or a message is in the copy, and "
            "elsewhere one that does not look like a key may be: keep the drive as safe as the Mac.\n\nFor the long way you need the new Mac, this drive, %syour Claude "
            "sign-in. Some steps are typed into Terminal; ask for help first if that is new to you. These steps come from the "
            "guide, and not all of them have been tried.\n\n" % (need, name, "your Railway sign-in and " if remote else "and ")
            + "\n\n".join("%d. %s" % (i, t) for i, t in enumerate(steps, 1))
            + "\n\nLeft on the old Mac from Talos's and the scheduler's own folders:\n"
            + "".join("    %s\n" % n for n in stayed))


def pack(argv, projects=False):
    if len(argv) < 2 or any(a.startswith("-") for a in argv[1:]):
        sys.exit("usage: python3 scripts/pack-folders.py <folder on an encrypted drive> [another folder to pack ...] [--projects]")
    drive = full(argv[1])
    if not os.path.isdir(drive):
        stop("%s is not there. Is the drive plugged in and unlocked?" % argv[1], "drive_gone")
    device = os.stat(drive).st_dev
    found, links, threads, gone, facts = folders(argv[2:])
    take = project_folders(facts["label"]["outside"])[0] if projects else []
    if take:
        found, links, threads, gone, facts = folders(argv[2:], take)
    if any((drive + "/").startswith(f + "/") for f in found):
        stop("%s is inside a folder that gets packed. Use a separate drive." % argv[1], "inside")
    say("Packing:")
    for f in found + links:
        say("  " + f)
    say("This can take a few minutes. Talos can keep running.")
    sys.stdout.flush()
    os.umask(0o077)
    day = datetime.date.today().isoformat()
    stem = os.path.join(drive, "talos-%s.pid%d" % (day, os.getpid()))
    partial, scratch, note = stem + ".tar.partial", stem + ".database.partial", stem + ".note.partial"
    try:
        clean(drive)
        with open(partial, "xb") as out:
            copy = Copy(Drive(out), scratch, facts["gate"], facts["roots"])
            copy.note(LABEL, facts["label"])
            for f in found + links:
                copy.add(f)
            copy.note(LABEL_END, {"entries": copy.members, "seal": copy.seal.hexdigest()})
            copy.tar.close()
            flush(out)
        if copy.failed:
            not_complete(copy.failed)
        tell(checking=True)
        if not copy.check(partial):
            stop("what is on the drive is not what was written to it. Try another drive.", "check")
        still_there(facts["roots"])
        # a folder that was missed and is there again was never read; many missed files are not a whole copy either
        back = [p for p in copy.gone if os.path.isdir(p)]
        if back or len(copy.gone) >= MANY_GONE:
            stop("%d files or folders went away while they were being copied, so this is not a whole copy. Nothing was kept."
                 % len(copy.gone), "missing", (back or [os.path.dirname(copy.gone[0])])[0])
        lock_names(drive)
        name = free_name(drive, day)
        home = full("~") + "/"
        stayed = list(dict.fromkeys(shown(p[len(home):] if p.startswith(home) else p) for p in copy.stayed))
        missing = left_out(found, threads, take) + [g for g in gone]
        with open(note, "x", encoding="utf-8") as f:
            f.write(way_back(drive, name, facts, missing, stayed))
            flush(f)
        tick()
        if os.stat(drive).st_dev != device:
            stop("the drive was taken out.", "drive_gone")
        for s in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
            signal.signal(s, signal.SIG_IGN)  # too late to stop: the copy is whole and checked
        os.rename(partial, os.path.join(drive, name))  # written and flushed: the final name never stands for less
        flush_folder(drive)
        try:
            os.rename(note, os.path.join(drive, note_name()))
        except OSError:
            pass  # the copy is there; the guide in the Talos code says the same
    finally:
        for rest in (partial, scratch, scratch + "-journal", note):
            try:
                os.remove(rest)
            except OSError:
                pass  # not there, or the drive is gone: the next run removes it
    for f in copy.notes:
        say("Damaged, copied as it is: " + f)
    for f in copy.gone:
        say("Deleted while it was being copied, so not in the copy: " + f)
    for f in copy.changed:
        say("Changed while it was copied, so the copy of it may be broken. Run this again later: " + f)
    for f in gone:
        say("Not found, so not packed. If it is on another drive, plug that in and run this again: " + f)
    if stayed:
        say("Left on this Mac (keys, sign-ins and what a restore does not need): %s" % ", ".join(stayed))
    missing = left_out(found, threads, take)
    if missing:
        say("NOT packed (to add one, put its path after the drive and run this again):")
        for f in missing:
            say("  " + f)
    say("\nDone: %s\nIt holds your messages and your agent's folder, .env files in it too. Keep it on an encrypted drive." % os.path.join(drive, name))
    tell(done=name, made_at=facts["label"]["made_at"], projects=len(take), left_out=[shown(os.path.basename(f)) for f in missing + gone],
         broken=len(copy.changed) + len(copy.notes) + len(copy.gone), stayed=stayed)


def main(argv):
    global APP
    APP = "--app" in argv
    for s in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(s, on_signal)
    try:
        if "--look" in argv:
            return look([p for a in argv if a.startswith("--asked=") for p in a[8:].split(",")])
        pack([a for a in argv if a not in ("--app", "--projects")], "--projects" in argv)
    except Stop as e:
        tell(failed=e.why, name=e.name)
        sys.exit("Nothing was packed: %s" % e)
    except (OSError, DriveError) as e:
        tell(failed=why_drive(e))
        sys.exit("The copy is NOT complete, so it was deleted. Writing to the drive failed: %s." % e)
    except tarfile.TarError:
        tell(failed="check")
        sys.exit("The copy is NOT complete, so it was deleted. It could not be read back from the drive.")
    except KeyboardInterrupt:
        tell(failed="stopped")
        sys.exit("Stopped. The copy was not complete, so it was deleted.")


if __name__ == "__main__":
    main(sys.argv)
