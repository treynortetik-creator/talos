#!/usr/bin/env python3
"""Put the copy that scripts/pack-folders.py made onto a new Mac. The Mac app runs it at the first start ("I have a copy of my agent").

    python3 scripts/unpack-folders.py check <copy.tar>
    python3 scripts/unpack-folders.py bring <copy.tar> [folder of the Talos code]
    python3 scripts/unpack-folders.py bring-aside <copy.tar> [folder of the Talos code]
    python3 scripts/unpack-folders.py bring-aside-projects <copy.tar> [folder of the Talos code]

It prints one JSON line per step. `check` reads the whole file and writes nothing. `bring` puts everything into a new folder in the
home folder first, and moves it into place only when all of it is there; what is there already is never replaced, and when one move
fails all are taken back. Schedules, settings, messages, conversations and keys of an earlier Talos stop it ("old_settings"); `bring-aside`,
which the app runs only when the person pressed for it, puts them under a name with the date and brings them back when it fails. A project
folder comes back to its own place; when a folder is there already, that stops it too ("projects_there", asked after the settings), and
only `bring-aside-projects` renames the one that is there. One from outside the old home folder does the same where its place exists here;
else it goes to "Talos projects" in the home folder, and the threads' settings follow. `--without=documents,...` names the places macOS keeps
Talos out of: the projects that go there stay in the copy. Where an agent is set up, none of them does anything ("agent_here"). A copy is a file somebody
could have made up, so nothing in it says where it goes: each entry must lie in a folder this script knows (or be a project, by the rules of `Places`), links that lead out are left
behind, and every schedule comes back paused. The old Mac's settings file of the app is only read for a few plain settings: with it in
place the app would think it is set up. Python 3.9, standard library only.
"""
import datetime
import errno
import hashlib
import importlib.util
import json
import os
import plistlib
import pwd
import re
import secrets
import shutil
import signal
import socket
import sqlite3
import stat
import subprocess
import sys
import tarfile
import tempfile

if "pack_folders" not in sys.modules:  # the app hands both scripts over as one text and has put it there already
    _spec = importlib.util.spec_from_file_location("pack_folders", os.path.join(os.path.dirname(os.path.abspath(__file__)), "pack-folders.py"))
    sys.modules["pack_folders"] = importlib.util.module_from_spec(_spec)
    _spec.loader.exec_module(sys.modules["pack_folders"])
import pack_folders as pack  # noqa: E402

HOME = os.path.realpath(os.path.expanduser("~"))
RECORD = "Library/Application Support/app.talos.desktop/restored-agent.json"  # read by the app (RestoredAgent.swift)
WORK = ".talos-coming-back-"  # the new folder everything goes into first
# Where each of Talos's own folders goes, and what of it may: the list that decided what went into the copy, without the old devices.
# The devices come from the server when the new Mac takes over, so one that was removed since the copy stays removed.
OWN = {
    "talos": (".config/talos", pack.TALOS_KEEP),
    "app": (".config/talos/app", tuple(k for k in pack.APP_KEEP if k != "devices.json")),
    "chronos-conf": (".config/chronos", pack.CHRONOS_CONF_KEEP),
    "chronos": (".chronos", tuple(k for k in pack.CHRONOS_KEEP if k != "PAUSED")),  # each schedule has a pause of its own instead
}
MOVED = {"chronos-state": ".chronos/state", "chronos-jobs": ".config/chronos/jobs", "chronos-jobs-file": ".config/chronos/jobs.json"}
PROJECTS = "Talos projects"  # where a project goes whose place outside the home folder is not here
AGENT = "talos-agent"  # where an agent goes whose old place can't be used here
# With a link in the place of one of these, what is read and changed here would not be what Talos or the scheduler finds
NO_LINK = ("config.json", "jobs.json", "paused-jobs")
# Where the scheduler's folders lie, in its settings: here they always lie in the usual place, where the pauses are
ELSEWHERE = ("home_dir", "state_dir", "jobs_dir", "jobs_file")
EARLIER = (".config/chronos", ".chronos")  # what an uninstalled Talos leaves: the scheduler's settings and its records
TALOS, APP = ".config/talos", ".config/talos/app"
TALKS = ".claude/projects"  # Claude's own, with one folder of conversations for each folder it ran in
# What the app that runs this uses in its folder before any agent is set up: its python, its own update and its sockets
APP_NOW = ("python", ".python-staging", "auto-update")
APP_NOW_RUN = ("screen.sock", "shell.sock", "shell-seen.json")
# What tells that an agent was here, besides what goes into a copy: its keys and its server
APP_KEYS = ("bridge.key", "bridge.key.next", "bridge.key.prev", "bridge.key.replaced", "bridge.key.undone", "join-keys", "keys", "secrets",
            "mod.key", "bridge.env", "own-server")
HELPER = "com.talos.supervise"
# What macOS starts of an earlier Talos, and the setting that says which folder it works with
TIMERS = {"io.github.chronos.tick": ("CHRONOS_CONFIG", ".config/chronos/config.json"),
          "io.github.chronos.ui": ("CHRONOS_CONFIG", ".config/chronos/config.json"),
          HELPER: ("TALOS_APP_HOME", APP), "com.talos.relay-local": ("DATA_DIR", APP + "/relay-local/data"),
          "com.talos.own-server": ("DATA_DIR", APP + "/own-server/data")}
JOB_WAIT = 60  # seconds a running job of the earlier scheduler gets to end
RELEASES = ".local/share/talos"  # the agent's scripts link there; the installer makes it again
# Files in the agent's folder that name folders of the Mac they are on
AGENT_FILES = (".mcp.json", ".claude/settings.json", ".claude/settings.local.json", "start-talos.sh")
JOB_ID = re.compile(r"[a-z0-9-]{2,40}\Z")  # the scheduler's own rule
# What the scheduler keeps of a run while it goes on: its claim, with the process in a file beside it, and what it writes meanwhile. And
# the mark of a run that macOS on the old Mac never let start
RUN_MARK = re.compile(r"(?:lock-claim|claim|stalled|run)-")
RUN = re.compile(r"(claim|stalled)-([a-z0-9-]{2,40}?)-(\d{4}-\d\d-\d\d(?:T\d{4})?)(?:-([a-f0-9]{10}))?\Z")
RUN_ID = re.compile(r"r_[0-9A-HJKMNP-TV-Z]{26}\Z")
CUT = "The copy of your agent was made while this ran, so it was interrupted. It was not started again."
CLAUDE_LOCK = "/.claude/scheduled_tasks.lock"  # Claude's own: it names the process that had it
# Plain switches of the app. Never a command, a program, start options or an address.
SWITCHES = {"host": str, "auto_restart": bool, "start_session_on_launch": bool, "open_terminal_on_dialog": bool, "notify_thread": str,
            "keep_awake_on_ac": bool, "awake_while_working": bool, "open_window_at_launch": bool, "auto_update": bool, "unstick_main": bool,
            "screen_any_app": bool}


def say(**what):
    print(json.dumps(what), flush=True)


def inside(path, folder):
    return path == folder or path.startswith(folder + "/")


class Places:
    """Where each folder of the old Mac goes here."""

    def __init__(self, label, without=()):
        self.old = label["home"]
        self.to, self.role, self.left = {}, {}, {}  # left: the packed folders that have no place here, and what to call them
        self.elsewhere = []  # the projects whose old place is not here
        for real, role in sorted(label["folders"], key=lambda f: not inside(f[0], self.old)):  # the home folder's own keep their names
            outside = not inside(real, self.old)
            rel = os.path.basename(real) if outside else real[len(self.old) + 1 :]
            if role in OWN:
                rel = OWN[role][0]
            elif role in MOVED:
                rel = MOVED[role]
            elif role == "talks" or role == "settings":
                continue
            elif role == "project" and outside and pack.outside_place(real):
                if self.stands_here(real):
                    self.to[real], self.role[real] = real, role
                    continue
                into = os.path.join(HOME, PROJECTS)
                usual = os.path.realpath(into) == into and (os.path.isdir(into) or not os.path.lexists(into))
                rel = self.free(os.path.join(PROJECTS, rel) if usual else rel)
                self.elsewhere.append(rel)
            elif not pack.usable(rel) and role != "agent" or role == "project" and (
                    outside or not pack.project_place(rel) or pack.asks(os.path.join(HOME, rel)) in without):
                self.left[real] = pack.shown(os.path.basename(real))
                continue
            elif outside or not pack.usable(rel):
                rel = self.free(rel if pack.usable(rel) else AGENT)
            self.to[real], self.role[real] = os.path.join(HOME, rel), role
        for real, role in label["folders"]:
            if role == "talks":
                work = [w for w in label["worked_in"] if pack.session_name(w) == os.path.basename(real)]
                name = pack.session_name(self.path(work[0])) if work else ""
                if name and len(name) <= 200:  # Claude cuts a longer one and adds a hash
                    self.to[real], self.role[real] = os.path.join(HOME, TALKS, name), role
                else:
                    self.left[real] = "some conversations"
        self.settings = next((real for real, role in label["folders"] if role == "settings"), None)
        self.agent = next(real for real in self.to if self.role[real] == "agent")
        self.moved = {real: pack.fold(to) for real, to in self.to.items() if self.role[real] in MOVED}
        self.fixed = [pack.fold(to) for to in self.to.values()]
        self.fixed += [pack.fold(os.path.join(self.to[real], k)) for real, role in self.role.items() if role in OWN
                       for k in OWN[role][1] if k in NO_LINK or "/" in k]
        moves = dict(self.to)
        moves.update({link: self.path(real) for link, real in label["links"]})
        moves = {a: b for a, b in moves.items() if a != b}
        moves.update({"~" + a[len(self.old) :]: b for a, b in moves.items()
                      if inside(a, self.old) and b != HOME + a[len(self.old) :]})
        if self.old != HOME:
            moves[self.old] = HOME
        self.moves = moves
        names = "|".join(re.escape(a) for a in sorted(moves, key=len, reverse=True))
        # a whole path only: not the start of a longer name, not the end of another path
        self.named = re.compile(r"(?<![\w.~-])(?:%s)(?=/|[^\w.-]|\.(?!\w)|\Z)" % names) if names else None

    @staticmethod
    def stands_here(real):
        """Whether a folder from outside the old home folder can go to the same place here. Never into this home folder, which has rules of
        its own, nor where programs lie, through a link or onto another disk."""
        up, mine = os.path.dirname(real), pack.fold(HOME)
        return (not inside(pack.fold(real), mine) and not inside(mine, pack.fold(real)) and pack.fold(real).split("/")[1] != "opt"
                and os.path.isdir(up) and os.path.realpath(up) == up and os.access(up, os.W_OK) and os.stat(up).st_dev == os.stat(HOME).st_dev)

    def free(self, name):
        """A place in the home folder for a folder that was outside the old one: two can have the same name."""
        rel, n = name, 1
        while in_the_way(os.path.join(HOME, rel)) or any(
                inside(a, b) or inside(b, a) for a in [pack.fold(os.path.join(HOME, rel))] for b in map(pack.fold, self.to.values())):
            n += 1
            rel = "%s-%d" % (name, n)
        return rel

    def place(self, path):
        """The known folder `path` lies in, or None."""
        return max((f for f in self.to if inside(path, f)), key=len, default=None)

    def path(self, path):
        """Where a file of the old Mac is here."""
        at = self.place(path)
        if at:
            return self.to[at] + path[len(at) :]
        return HOME + path[len(self.old) :] if inside(path, self.old) else path

    def goes_in(self, path):
        """Where an entry goes, or None when it stays out."""
        at = self.place(path)
        if not at:
            return None
        if self.role[at] in OWN and path != at:
            name = pack.fold(path[len(at) + 1 :])
            if not any(inside(name, k) or inside(k, name) for k in map(pack.fold, OWN[self.role[at]][1])):
                return None
        to = self.path(path)
        # the scheduler was told to look elsewhere, so what still lies in the usual place is old
        return None if any(real != at and inside(pack.fold(to), f) for real, f in self.moved.items()) else to

    def text(self, text):
        return self.named.sub(lambda m: self.moves[m.group()], text) if self.named else text

    def value(self, v):
        if isinstance(v, str):
            return self.text(v)
        if isinstance(v, list):
            return [self.value(x) for x in v]
        if isinstance(v, dict):
            return {self.text(k): self.value(x) for k, x in v.items()}
        return v


def read_label(tar):
    """What the copy says about itself. Anything else than a copy of ours is said as such."""
    info = tar.next()
    if not info or os.path.basename(info.name) != pack.LABEL or not info.isreg() or info.size > 1 << 20:
        pack.stop("not a copy", "not_a_copy")
    raw = tar.extractfile(info).read()
    try:
        label = json.loads(raw)
        version = label["talos_copy"]
    except (ValueError, KeyError, TypeError):
        pack.stop("not a copy", "not_a_copy")
    if type(version) is not int or version < 1:
        pack.stop("damaged", "damaged")
    made, here = label.get("release"), pack.release()
    if made is not None and (not isinstance(made, str) or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", made)):
        pack.stop("damaged", "damaged")
    if version > pack.LABEL_VERSION or (made and here and tuple(map(int, made.split("."))) > tuple(map(int, here.split(".")))):
        pack.stop("made by a newer Talos", "newer")
    path = lambda p: isinstance(p, str) and os.path.isabs(p) and p != "/" and os.path.normpath(p) == p
    pairs = lambda x: isinstance(x, list) and all(isinstance(p, list) and len(p) == 2 and path(p[0]) and isinstance(p[1], str) for p in x)
    try:
        good = (path(label["home"]) and info.name == os.path.join(label["home"], pack.LABEL).lstrip("/") and pairs(label["folders"])
                and pairs(label["links"]) and all(path(b) for _, b in label["links"]) and all(p == "/" or path(p) for p in label["worked_in"])
                and [r for _, r in label["folders"]].count("agent") == 1 and len(dict(label["folders"])) == len(label["folders"])
                and (label["server"] is None or re.fullmatch(r"https://[A-Za-z0-9.-]+(:\d{1,5})?", label["server"]))
                and (label["history_days"] is None or re.fullmatch(r"\d{1,6}", label["history_days"])))
        datetime.datetime.fromisoformat(label["made_at"])
    except (KeyError, TypeError, ValueError):
        good = False
    if not good:
        pack.stop("damaged", "damaged")
    return info, raw, label


def entries(f, size):
    """Every entry with a reader of its bytes, in order; ends well only when the seal at the end fits all of it."""
    try:
        opened = tarfile.open(fileobj=f, mode="r:")
    except tarfile.TarError:
        pack.stop("not a copy", "not_a_copy")
    with opened as tar:
        first, raw, label = read_label(tar)
        yield None, None, label
        seal, count, last = hashlib.sha256(pack.entry_sum(first, hashlib.sha256(raw).digest())), 1, None
        for info in tar:
            if info is first:
                continue
            if last is not None:
                pack.stop("damaged", "damaged")  # something after the end
            pack.tick()
            if (info.type not in (tarfile.REGTYPE, tarfile.DIRTYPE, tarfile.SYMTYPE)  # the only kinds pack-folders.py writes
                    or info.issparse() or info.size < 0):
                pack.stop("damaged", "damaged")
            if info.name == os.path.join(label["home"], pack.LABEL_END).lstrip("/") and info.isreg():
                last = json.loads(tar.extractfile(info).read(4096))
                continue
            total, body = hashlib.sha256(), tar.extractfile(info) if info.isreg() else None

            def parts(body=body, total=total, info=info):
                left = info.size if body else 0
                while left:
                    data = body.read(min(left, 1 << 20))
                    if not data:
                        pack.stop("damaged", "damaged")
                    left -= len(data)
                    total.update(data)
                    if pack.time.monotonic() - pack.SAID[0] >= 0.5:
                        pack.SAID[0] = pack.time.monotonic()
                        say(read=f.tell(), of=size)
                    pack.tick()
                    yield data

            reader = parts()
            yield info, reader, label
            for _ in reader:  # what the caller did not want still counts for the seal
                pass
            seal.update(pack.entry_sum(info, total.digest() if body else b""))
            count += 1
        if last != {"entries": count, "seal": seal.hexdigest()}:
            pack.stop("damaged", "damaged")


def old_path(info):
    path = "/" + info.name
    if os.path.normpath(path) != path or "\0" in path:
        pack.stop("damaged", "damaged")
    return path


class Coming:
    """Everything of a copy in its new folder, laid out as in the home folder."""

    def __init__(self, tree):
        self.tree, self.places, self.links, self.out, self.settings = tree, None, [], [], {}
        self.date, self.server, self.days, self.schedules = "", None, None, 0

    def at(self, dest):
        if inside(dest, HOME):
            return os.path.join(self.tree, os.path.relpath(dest, HOME))
        return os.path.join(os.path.dirname(self.tree), "outside", dest.lstrip("/"))

    def take(self, info, reader):
        path = old_path(info)
        if path.endswith(CLAUDE_LOCK):
            return
        if path == self.places.settings and info.isreg() and info.size < 1 << 20:
            self.settings = json.loads(b"".join(reader))
            return
        dest, at = self.places.goes_in(path), self.places.place(path)
        if dest is None:
            if not at and not any(inside(path, o) for o in self.places.left) and not any(inside(path, o) for o in self.out):
                self.out.append(path)
            return
        to = self.at(dest)
        if info.issym():
            return self.links.append((info.linkname, dest, path))
        if info.isdir():
            os.makedirs(to, mode=0o700, exist_ok=True)
            return
        os.makedirs(os.path.dirname(to), mode=0o700, exist_ok=True)
        # its own names only, never through a link: links are made when every file is there
        fd = os.open(to, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "wb") as f:
            for data in reader:
                f.write(data)
            os.fchmod(f.fileno(), info.mode & 0o755 | 0o600)
        when = max(0, min(info.mtime, pack.time.time()))
        os.utime(to, (when, when))

    def make_links(self):
        """Links inside what came back, or to the agent's scripts, which the installer puts there. Any other is left out."""
        roots = [d for d in self.places.to.values() if os.path.lexists(self.at(d))] + [os.path.join(HOME, RELEASES)]
        for target, dest, path in self.links:
            there, steps = self.places.text(target), target.split("/")
            if not target.startswith("/"):  # from its folder to the same file as before, though the two may lie differently now
                here = self.places.path(os.path.normpath(os.path.join(os.path.dirname(path), target)))
                there = target if os.path.normpath(os.path.join(os.path.dirname(dest), target)) == here else here
            while steps and steps[0] in (".", ".."):
                steps.pop(0)
            full = os.path.normpath(os.path.join(os.path.dirname(dest), there))
            # ".." only at the start, where it climbs real folders: further on it could climb out of what another link leads to
            if any(inside(f, pack.fold(dest)) for f in self.places.fixed):
                self.places.left[path] = pack.shown(os.path.basename(path))
                continue
            if ".." in steps or not any(inside(full, r) for r in roots) or self.behind_a_link(self.at(dest)):
                self.out.append(path)
                continue
            os.makedirs(os.path.dirname(self.at(dest)), mode=0o700, exist_ok=True)
            os.symlink(there, self.at(dest))
        agent = self.at(self.places.to[self.places.agent])
        if not os.path.isdir(agent) or os.path.realpath(agent) != agent:
            pack.stop("damaged", "damaged")

    def behind_a_link(self, p):
        """Whether the way to `p` in the new folder goes through a link. The disk is asked, since it may take "A" and "a" for one name."""
        while p != os.path.dirname(self.tree):
            p = os.path.dirname(p)
            if os.path.islink(p):
                return True
        return False

    def real(self, *rel):
        """A file of the new folder that is one, by its place in the home folder; None for anything else."""
        p = os.path.join(self.tree, *rel)
        try:
            return p if stat.S_ISREG(os.lstat(p).st_mode) and os.path.realpath(p) == p else None
        except OSError:
            return None

    def rewrite(self, p, change):
        with open(p, encoding="utf-8", errors="surrogateescape", newline="") as f:
            was = f.read()
        now = change(was)
        if now != was:
            st = os.stat(p)
            with open(p, "w", encoding="utf-8", errors="surrogateescape", newline="") as f:
                f.write(now)
            os.utime(p, ns=(st.st_atime_ns, st.st_mtime_ns))

    def json_text(self, text):
        try:
            said = json.loads(text)
        except ValueError:
            return self.places.text(text)
        new = self.places.value(said)
        return text if new == said else json.dumps(new, indent=2)

    def new_names(self):
        """The old home folder in settings, schedules and Claude's conversations becomes the new one. The person's own notes stay as written."""
        conf = ".config/chronos"
        jobs = self.read_json(conf, "jobs.json", [])
        if not isinstance(jobs, list) or not all(isinstance(j, dict) for j in jobs):
            pack.stop("damaged", "damaged", "jobs.json")
        approved = {j["id"]: self.content(j) for j in jobs if JOB_ID.match(str(j.get("id")))}
        if self.places.named:
            for rel in {to for to, _ in OWN.values()}:
                for d, dirs, names in os.walk(os.path.join(self.tree, rel)):
                    if rel == APP and os.path.relpath(d, os.path.join(self.tree, rel)).split("/")[0] in (
                            "media", "approved", "threads", "shared-inbox", "private-agent-vault"):
                        dirs[:] = []
                        if d == os.path.join(self.tree, APP, "media"):
                            for n in names:
                                if re.fullmatch(r"md_[0-9A-HJKMNP-TV-Z]{26}\.json", n):
                                    p = self.real(d, n)
                                    if p:
                                        self.rewrite(p, self.attachment)
                        continue
                    if rel == ".config/talos":
                        dirs[:] = [n for n in dirs if n != "app"]
                    for n in names:
                        p = self.real(d, n)
                        if p and n.endswith(".json"):
                            self.rewrite(p, self.json_text)
                        elif p and n.endswith(".jsonl"):
                            self.rewrite(p, lambda t: "".join(self.line(x) for x in t.splitlines(True)))
                        elif p and (rel == ".config/talos" or d.startswith(os.path.join(self.tree, conf, "jobs") + "/")) and not self.database(p):
                            self.rewrite(p, self.places.text)
            for n in AGENT_FILES:
                p = self.real(self.at(self.places.to[self.places.agent]), n)
                if p:
                    self.rewrite(p, self.json_text if n.endswith(".json") else self.places.text)
            for real, role in self.places.role.items():
                if role == "talks":
                    self.conversations(self.at(self.places.to[real]))
        self.pause(approved)
        p = self.real(".config/talos/app/config.json")
        if p:  # a linked agent's address may carry a token; the copy has none, a made-up one could
            conf = self.read_json(".config/talos/app", "config.json", {})
            if not isinstance(conf, dict):
                pack.stop("damaged", "damaged", "config.json")
            if conf.pop("peers", None) is not None:
                self.write_json(p, conf)

    def attachment(self, text):
        """Only the path in the index moves. A .data.json is the person's file, and the signed reference stays as sent."""
        try:
            meta = json.loads(text)
        except ValueError:
            return text
        path = meta.get("path") if isinstance(meta, dict) else None
        if not isinstance(path, str) or not self.places.place(path):
            return text
        meta["path"] = self.places.path(path)
        return json.dumps(meta) if meta["path"] != path else text

    def line(self, text):
        try:
            said = json.loads(text)
        except ValueError:
            return text
        new = self.places.value(said)
        return text if new == said else json.dumps(new) + "\n"

    @staticmethod
    def database(p):
        with open(p, "rb") as f:
            return pack.is_database(f)

    def conversations(self, folder):
        """Claude looks for a conversation by the folder it ran in. Only that is changed, line by line: one can be very long."""
        cwd = re.compile(r'(?<!\\)("cwd"\s*:\s*)("(?:[^"\\]|\\.)*")')

        def move_cwd(m):
            try:
                path = json.loads(m[2])
            except ValueError:
                return m[0]
            to = self.places.text(path)
            return m[1] + json.dumps(to) if to != path else m[0]

        for d, _, names in os.walk(folder):
            for n in names:
                p = self.real(d, n)
                if not p or not n.endswith(".jsonl"):
                    continue
                st = os.stat(p)
                with open(p, encoding="utf-8", errors="surrogateescape", newline="") as f, open(
                        p + ".new", "x", encoding="utf-8", errors="surrogateescape", newline="") as g:
                    for text in f:
                        pack.tick()
                        g.write(cwd.sub(move_cwd, text))
                os.chmod(p + ".new", stat.S_IMODE(st.st_mode))
                os.utime(p + ".new", ns=(st.st_atime_ns, st.st_mtime_ns))
                os.replace(p + ".new", p)

    def read_json(self, folder, name, missing):
        p = self.real(folder, name)
        if not p:
            return missing
        try:
            with open(p, encoding="utf-8") as f:
                return json.load(f)
        except ValueError:
            pack.stop("damaged", "damaged", name)

    @staticmethod
    def write_json(p, what, mode=0o600):
        os.makedirs(os.path.dirname(p), mode=0o700, exist_ok=True)
        with open(p, "w", encoding="utf-8") as f:
            json.dump(what, f, indent=2)
        os.chmod(p, mode)

    def content(self, job):
        """The scheduler's fingerprint of what a job may do (`record_content_hash` in apps/chronos/lib/chronoslib.py)."""
        sub = {"kind": job.get("kind") or "claude", "command": job.get("command"), "restricted": job.get("restricted") is True,
               "allowed_tools": job.get("allowed_tools"), "model": job.get("model") or None, "in_session": job.get("in_session") is True,
               "headless": job.get("headless") is not False}
        sub.update({k: job[k] for k in ("triggers", "meta") if job.get(k)})
        out = json.dumps(sub, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8", "surrogatepass")
        for n in ("prompt.md", "guard.md"):
            p, body = self.real(".config/chronos/jobs", job["id"], n), b""
            if p:
                with open(p, "rb") as f:
                    body = f.read()
            out += b"\0" + body
        return "sha256:" + hashlib.sha256(out).hexdigest()

    def pause(self, before):
        """Every schedule that was on waits for the person. One that was approved as it stood stays approved: only the folder names in it changed."""
        jobs = [j for j in self.read_json(".config/chronos", "jobs.json", []) if JOB_ID.match(str(j.get("id")))]
        p, conf = self.real(".config/chronos/config.json"), self.read_json(".config/chronos", "config.json", {})
        if not isinstance(conf, dict):
            pack.stop("damaged", "damaged", "config.json")
        if any(k in conf for k in ELSEWHERE):
            self.write_json(p, {k: v for k, v in conf.items() if k not in ELSEWHERE})
        p = self.real(".config/chronos/jobs.json")
        if p:
            self.write_json(p, jobs, stat.S_IMODE(os.stat(p).st_mode))
        folder, on = os.path.join(self.tree, ".chronos/paused-jobs"), []
        if os.path.realpath(folder) != folder:
            pack.stop("damaged", "damaged")
        resting = {}
        for j in jobs:
            p = self.real(folder, j["id"])
            if p:
                with open(p, "rb") as f:
                    resting[j["id"]] = f.read(64), os.fstat(f.fileno()).st_mtime
        shutil.rmtree(folder, ignore_errors=True)
        for j in jobs:
            if j.get("enabled") is not False:  # one that is switched off stays that way and needs no pause: its switch works as before
                os.makedirs(folder, mode=0o700, exist_ok=True)
                p = os.path.join(folder, j["id"])
                prior = resting.get(j["id"])
                with open(p, "wb") as f:
                    f.write(prior[0] if prior else (self.date + "\n").encode())
                if prior:
                    os.utime(p, (prior[1], prior[1]))  # older markers have only a file date
                else:
                    on.append(j["id"])
            p = self.real(".chronos/state/approved", j["id"] + ".json")
            said = self.read_json(".chronos/state/approved", j["id"] + ".json", None) if p else None
            if isinstance(said, dict) and said.get("content_hash") == before.get(j["id"]):
                self.write_json(p, dict(said, content_hash=self.content(j)))
        self.schedules = len(on)  # the ones the person has to turn on again

    def end_runs(self):
        """What ran on the old Mac when the copy was made does not run here: a process number of that Mac belongs to another program on
        this one. A schedule's run was interrupted, and is not started again; a thread is found as after a crash."""
        state, at = os.path.join(self.tree, ".chronos/state"), datetime.datetime.fromisoformat(self.date)
        names = set(os.listdir(state)) if os.path.isdir(state) and os.path.realpath(state) == state else set()
        told, log = {}, self.real(".chronos/runs.jsonl")
        if log:
            with open(log, encoding="utf-8", errors="replace") as f:
                for text in f:
                    try:
                        row = json.loads(text)
                        told[str(row.get("run_id"))] = told[row.get("job"), row.get("ds"), (row.get("trigger") or {}).get("hash")] = row.get("status")
                    except (ValueError, AttributeError, TypeError):
                        continue
        cut = []
        for n in sorted(names):
            run = RUN.match(n)
            if run:
                kind, job, ds, event = run.groups()
                try:
                    own = self.read_json(".chronos/state", n + ".owner.json", {}) if kind == "claim" else {}
                except pack.Stop:
                    own = {}
                own = own if isinstance(own, dict) else {}
                key = "-".join(filter(None, (job, ds, event)))
                over = "ran-" + key in names or "failed-" + key in names
                over = over or (str(own["run_id"]) in told if own.get("run_id") else (job, ds, event) in told)
                if not over:
                    cut.append(self.cut_run(own, job, ds, event, at))
                told.setdefault((job, ds, event), "session_ended")  # a stall and its claim can both be there
                if not event and "ran-" + key not in names and not os.path.lexists(os.path.join(state, "failed-" + key)):
                    open(os.path.join(state, "failed-" + key), "x").close()  # that day is over for it
            if RUN_MARK.match(n):
                p = os.path.join(state, n)
                shutil.rmtree(p) if os.path.isdir(p) and not os.path.islink(p) else os.unlink(p)
        if cut and (log or not os.path.lexists(os.path.join(self.tree, ".chronos/runs.jsonl"))):
            fd = os.open(os.path.join(self.tree, ".chronos/runs.jsonl"), os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW, 0o600)
            with os.fdopen(fd, "a", encoding="utf-8") as f:
                f.write("".join("\n" + json.dumps(row) for row in cut) + "\n")  # the last line of the copy can be half a one
        self.cut_notes(cut, told)
        for n in ("workers.json", "sdk-workers.json"):
            p = self.real(APP, n)
            if p:
                workers = without_processes(self.read_json(APP, n, {}))
                if n == "sdk-workers.json":
                    # A copy cannot say what tools ran after it was taken. An unknown set of open calls makes
                    # sdk-thread/rerun.ts ask the owner before continuing. Keep any known outstanding calls.
                    for thread in workers.get("threads", {}).values():
                        turn = thread.get("sdk_turn")
                        if thread.get("state") == "running" and isinstance(turn, dict) and turn.get("tools") and turn.get("open") == {}:
                            del turn["open"]
                self.write_json(p, workers)
        p = self.real(APP, "history.sqlite")
        if p:
            db = sqlite3.connect(p)
            try:
                with db:
                    db.execute("DELETE FROM kv WHERE key = 'main_session'")  # which process the main agent was
            except sqlite3.Error as e:
                if "full" in str(e):
                    pack.stop("not enough room", "full")
                # no such table: nothing named. Damaged: Talos repairs it when it starts (history-recover.ts)
            finally:
                db.close()

    @staticmethod
    def cut_run(own, job, ds, event, at):
        """The row the scheduler writes when a run ends (`_finish_run` in apps/chronos/lib/chronos_runlog.py)."""
        try:
            began = datetime.datetime.fromisoformat(own["claimed_at"])
            began = began if began.tzinfo else began.astimezone()
        except (KeyError, TypeError, ValueError):
            began = at
        start, rid = int(began.timestamp()), own.get("run_id")
        if not isinstance(rid, str) or not RUN_ID.match(rid):
            rid = "r_" + "".join(secrets.choice("0123456789ABCDEFGHJKMNPQRSTVWXYZ") for _ in range(26))
        kind = "event" if event else own.get("trigger") if own.get("trigger") in ("clock", "run_now") else "clock"
        iso = lambda t: t.astimezone().isoformat(timespec="seconds")
        return {"job": job, "kind": "event" if event else "schedule", "start": iso(began), "end": iso(at), "start_ts": start,
                "duration_s": max(0, int(at.timestamp()) - start), "exit": 1, "timed_out": False, "model": "(interrupted)", "model_flag": None,
                "input_tokens": 0, "output_tokens": 0, "cache_creation_tokens": 0, "cache_read_tokens": 0, "cost_usd": None, "num_turns": None,
                "is_error": None, "usage_missing": True, "denials": 0, "trigger": {"type": "event", "hash": event} if event else None,
                "session_id": None, "log": "", "ok": False, "run_id": rid, "ds": ds,
                "runner": "session" if own.get("runner") == "session" else "headless", "started_at": iso(began), "status": "session_ended",
                "has_report": False, "trigger_kind": kind}

    def cut_notes(self, cut, told):
        """The same in Talos's own notes of the runs, with the reason the person reads."""
        p, meta = self.real(APP, "schedules-meta.json"), self.read_json(APP, "schedules-meta.json", {})
        if not p or not isinstance(meta, dict):
            return
        runs, going = (meta.get(k) if isinstance(meta.get(k), dict) else {} for k in ("runs", "inflight"))
        for rid, f in going.items():
            if isinstance(f, dict) and not f.get("closed"):
                f["closed"] = told.get(rid) or "session_ended"
        ended, now = {row["run_id"] for row in cut}, int(pack.time.time() * 1000)
        for row in cut:
            runs.setdefault(row["run_id"], {"id": row["job"], "ds": row["ds"], "started_at": row["started_at"],
                                            "trigger": "run_now" if row["trigger_kind"] == "run_now" else "clock"})
        for rid, note in runs.items():
            if isinstance(note, dict) and (rid in ended or note.get("status") == "running"):
                note["status"] = told.get(rid) or "session_ended"
                if rid not in told:
                    note.update(summary=CUT, finished_at=self.date, at=now)
        self.write_json(p, dict(meta, runs=runs, inflight=going))

    def finish(self, code, aside, renamed):
        """The last files: which scheduler the installer finds, how long messages are kept, and the note for the app."""
        p = self.real(".config/talos/chronos-dir")
        if p and code:
            with open(p, encoding="utf-8", errors="replace") as f:
                said = f.read().strip()
            if said.endswith("/apps/chronos") or said == os.path.join(HOME, RELEASES, "chronos"):  # Talos's own, wherever it was
                with open(p, "w", encoding="utf-8") as f:
                    f.write(os.path.join(code, "apps/chronos") + "\n")
        if self.days:
            env = os.path.join(self.tree, ".config/talos/app/bridge.env")
            os.makedirs(os.path.dirname(env), mode=0o700, exist_ok=True)
            with open(env, "x", encoding="utf-8") as f:
                f.write("TALOS_APP_HISTORY_DAYS=%s\n" % self.days)
            os.chmod(env, 0o600)
        conf, session = self.settings if isinstance(self.settings, dict) else {}, None
        talk = conf.get("session")
        if isinstance(talk, dict) and re.fullmatch(r"[0-9a-f-]{36}", str(talk.get("id"))):
            here = pack.session_name(self.places.to[self.places.agent])
            session = talk["id"] if self.real(TALKS, here, talk["id"] + ".jsonl") else None
        note = {"v": 1, "agent": self.places.to[self.places.agent], "server": self.server, "session": session, "schedules": self.schedules,
                "left_out": list(dict.fromkeys([*self.places.left.values(), *(pack.shown(os.path.basename(p)) for p in self.out)])),
                "elsewhere": self.places.elsewhere,
                "put_aside": [os.path.relpath(to, HOME) for to in aside], "renamed": [os.path.relpath(to, HOME) for to in renamed],
                "settings": {k: conf[k] for k, kind in SWITCHES.items() if type(conf.get(k)) is kind}}
        keys = conf.get("hotkeys")
        if isinstance(keys, dict) and isinstance(keys.get("compose"), str):
            note["settings"]["hotkeys"] = {k: keys[k] for k in ("compose", "capture") if isinstance(keys.get(k), str)}
        self.write_json(os.path.join(self.tree, RECORD), note)
        return note

    def units(self):
        """What is moved, each as one piece: a whole folder of the person's, the single entries of Talos's own folders. The note is last."""
        out = []
        for real, dest in self.places.to.items():
            role = self.places.role[real]
            own = OWN[role][1] + (("bridge.env",) if role == "app" else ()) + (("paused-jobs",) if role == "chronos" else ()) if role in OWN else None
            out += [dest] if own is None else [os.path.join(dest, k) for k in own]
        for rel in (".config/talos/app/bridge.env", ".chronos/paused-jobs"):
            out.append(os.path.join(HOME, rel))
        out = sorted({d for d in out if os.path.lexists(self.at(d))}, key=lambda d: (len(d), d))
        kept = []
        for d in out:
            if not any(inside(d, k) for k in kept):
                kept.append(d)
        return kept + [os.path.join(HOME, RECORD)]


def without_processes(v):
    """The threads' records without the numbers of the old Mac's processes: 0 is how Talos writes that there is none."""
    if isinstance(v, list):
        return [without_processes(x) for x in v]
    if not isinstance(v, dict):
        return v
    return {k: 0 if k in ("pid", "pane_pid", "main_pane_pid") else without_processes(x) for k, x in v.items() if k != "pane_start"}


def in_the_way(dest):
    """Something at `dest`, or a link on the way to it. An empty folder is nothing."""
    at = HOME
    for name in os.path.relpath(dest, HOME).split("/")[:-1]:
        at = os.path.join(at, name)
        if os.path.lexists(at) and (os.path.islink(at) or not os.path.isdir(at)):
            return True
    if not os.path.lexists(dest):
        return False
    return os.path.islink(dest) or not os.path.isdir(dest) or bool(os.listdir(dest))


def home_json(rel):
    """A settings file here as a dict; an empty one when there is none that can be read."""
    try:
        with open(os.path.join(HOME, rel), encoding="utf-8") as f:
            said = json.load(f)
    except (OSError, ValueError):
        return {}
    return said if isinstance(said, dict) else {}


def answers():
    """Whether an agent's own part of Talos runs with the folder here: it alone listens there."""
    with socket.socket(socket.AF_UNIX) as s:
        s.settimeout(2)
        try:
            s.connect(os.path.join(HOME, APP, "run/hub.sock"))
        except OSError:
            return False
    return True


def agent_here():
    """The folder of an agent that is set up on this Mac, or None. An uninstalled one is no longer named, or its folder is gone."""
    try:
        with open(os.path.join(HOME, TALOS, "agent-dir"), encoding="utf-8") as f:
            named = f.read().strip()
    except (OSError, ValueError):
        named = None
    folders = [home_json(pack.APP_SETTINGS[2:]).get("agent_dir"), named]
    helped = home_json(APP + "/supervisor.json").get("agent_dir")
    if helped and (answers() or timer(HELPER)[1]):  # the uninstaller leaves this one: it counts while something works with it
        folders.append(helped)
    for p in folders:
        p = os.path.expanduser(p) if isinstance(p, str) else ""
        drive = "/".join(p.split("/")[:3]) if p.startswith("/Volumes/") else None
        if os.path.isabs(p) and (os.path.isdir(p) or drive and not os.path.isdir(drive)):  # a drive that is not plugged in is not gone
            return p
    return None


def left_here():
    """Everything of an earlier Talos in its folder. What the running app uses there stays; any other name is the old one's, known or not."""
    out, app = [os.path.join(HOME, TALOS, k) for k in pack.TALOS_KEEP], os.path.join(HOME, APP)
    for folder, now in ((app, APP_NOW + ("run",)), (os.path.join(app, "run"), APP_NOW_RUN)):
        if os.path.isdir(folder) and not os.path.islink(folder):
            out += [os.path.join(folder, n) for n in sorted(os.listdir(folder)) if n not in now]
        elif os.path.lexists(folder):
            out.append(folder)
    return [p for p in out if os.path.lexists(p)]


def old_talks(dests):
    """The conversations that lie where those of the copy go: an uninstall leaves them. Never another folder of Claude's, and none that is
    reached through a link."""
    return [d for d in dests if inside(d, os.path.join(HOME, TALKS)) and in_the_way(d) and os.path.isdir(d) and os.path.realpath(d) == d]


def earlier(dests):
    """What shows that an earlier Talos was here. A file the app itself made at its first start doesn't, so a new Mac is asked nothing."""
    known = {os.path.join(HOME, APP, k.split("/")[0]) for k in pack.APP_KEEP + APP_KEYS} | {os.path.join(HOME, TALOS, k) for k in pack.TALOS_KEEP}
    # the note too: with no agent here, it is about one that is gone
    old = [os.path.join(HOME, rel) for rel in EARLIER + (RECORD,)] + [p for p in left_here() if p in known]
    return [p for p in old if in_the_way(p)] + old_talks(dests)


def look(dests, aside, projects=()):
    """What keeps the agent from coming back, said before anything is touched. The old settings and the project folders are last: with
    them put aside it works."""
    for rel in (".config", TALOS, APP) + EARLIER:
        if os.path.islink(os.path.join(HOME, rel)):
            raise pack.Stop("%s is a link" % rel, "link", rel)
    here = agent_here()
    if here:
        pack.stop("an agent is set up in %s" % here, "agent_here", here)
    old = earlier(dests)
    for d in dests:
        if d not in projects and not any(inside(d, o) for o in old + aside) and in_the_way(d):
            pack.stop("%s is there already" % d, "exists" if pack.usable(os.path.relpath(d, HOME)) else "exists_inside", d)
    if any(o not in aside for o in old):
        pack.stop("settings of an earlier Talos are there", "old_settings")
    there = [pack.shown(os.path.basename(p)) for p in projects if p not in aside]
    if there:
        raise pack.Stop("project folders are there already", "projects_there", there)


def job_runs():
    """Whether a job of the earlier scheduler is running (`busy_claims` in apps/chronos/lib/chronoslib.py). One an agent did in its own
    conversation has no process, and that agent is gone."""
    folder = home_json(EARLIER[0] + "/config.json").get("state_dir")
    folder = os.path.expanduser(folder if isinstance(folder, str) and folder else "~/.chronos/state")
    for n in os.listdir(folder) if os.path.isdir(folder) else ():
        p = os.path.join(folder, n)
        if not re.match(r"claim-.+-\d{4}-\d\d-\d\d", n) or not os.path.isdir(p):
            continue
        said = home_json(p + ".owner.json")
        pid = said.get("pid")
        if type(pid) is int and pid > 0:
            now = started(pid) if pack.running(pid) else None
            if now is not None and (not now or said.get("pid_id") in (None, "", now)):  # else another program has its number by now
                return True
        elif not said and 0 <= pack.time.time() - os.lstat(p).st_mtime < 120:  # it starts right now, and writes down its process next
            return True
    return False


def started(pid):
    return subprocess.run(["/bin/ps", "-o", "lstart=", "-p", str(pid)], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          env={"LC_ALL": "C", "TZ": "UTC0"}, encoding="utf-8").stdout.strip()


def wait_while(runs, end, why):
    while runs():
        if pack.time.monotonic() > end:
            pack.stop("something of the earlier Talos still runs", why)
        pack.tick()
        pack.time.sleep(0.2)


def beside(path, word="old"):
    """A free name next to `path`, with today's date."""
    name = to = "%s-%s-%s" % (path, word, datetime.date.today())
    n = 1
    while os.path.lexists(to):
        n += 1
        to = "%s-%d" % (name, n)
    return to


def launchctl(*args):
    """launchctl's answer, or None when there is none to ask. As in apps/chronos/launchd-guard.sh: the real one is never asked for a home
    folder that is not this user's own."""
    tool = shutil.which("launchctl")
    if not tool or (os.path.realpath(tool) == "/bin/launchctl" and not os.path.samefile(HOME, pwd.getpwuid(os.getuid()).pw_dir)):
        return None
    try:
        return subprocess.run([tool, *args], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=20,
                              encoding="utf-8", errors="replace")
    except subprocess.TimeoutExpired:
        pack.stop("launchctl does not answer", "other")


def timer(label):
    """The file macOS starts it from, and whether it runs now: (None, False) unless it works with the folder in the usual place."""
    key, usual = TIMERS[label]
    p, conf = os.path.join(HOME, "Library/LaunchAgents", label + ".plist"), None
    said = launchctl("print", "gui/%d/%s" % (os.getuid(), label))
    runs = said is not None and said.returncode == 0
    if runs:
        conf = re.search(r"^\s*%s => (.+?)\s*$" % key, said.stdout, re.M)
        conf = conf and conf.group(1)
    elif os.path.isfile(p):
        try:
            with open(p, "rb") as f:
                conf = plistlib.load(f).get("EnvironmentVariables", {}).get(key)
        except Exception:  # not one of ours, or damaged: macOS can't start it either
            return None, False
    if conf and os.path.realpath(conf) != os.path.realpath(os.path.join(HOME, usual)):
        return None, False
    return p if os.path.lexists(p) else None, runs


def stop_timer(label):
    launchctl("bootout", "gui/%d/%s" % (os.getuid(), label))
    for _ in range(150):  # the helper ends its agent first
        if not timer(label)[1]:
            return
        pack.time.sleep(0.2)
    pack.stop("%s does not stop" % label, "talos_runs")


def forget(work):
    """The list of moves goes before anything else of the work folder does."""
    try:
        os.unlink(os.path.join(work, "moves.json"))
    except FileNotFoundError:
        return
    pack.flush_folder(work)


def take_back(work):
    """Undoes a move that was cut off: what the list names goes back into the work folder, the last first, and what was put aside goes
    back to its place."""
    try:
        with open(os.path.join(work, "moves.json"), encoding="utf-8") as f:
            said = json.load(f)
    except FileNotFoundError:
        return
    except ValueError:
        return forget(work)  # cut off while it was written: nothing was moved yet
    if os.path.lexists(said["moves"][-1][0]):  # the app's note is moved last: without it here the move was finished
        for staged, dest in reversed(said["moves"]):
            if os.path.isdir(os.path.dirname(staged)) and not os.path.lexists(staged) and os.path.lexists(dest):
                os.rename(dest, staged)
        for d in reversed(said["made"]):
            try:
                os.rmdir(d)
            except OSError:
                pass  # never made, or something else is in it by now
        for at, to in reversed(said["aside"]):
            if os.path.lexists(to):
                if in_the_way(at):  # written there meanwhile: kept too, under a name of its own
                    os.rename(at, beside(at, "new"))
                os.rename(to, at)
        for d in reversed(said["folders"]):
            try:
                os.rmdir(d)
            except OSError:
                pass  # never made, or it holds what could not go back
        for label in said["stopped"]:
            try:
                p, runs = timer(label)
                if p and not runs:
                    launchctl("bootstrap", "gui/%d" % os.getuid(), p)
            except pack.Stop:
                pass  # its file is back: macOS starts it at the next login
    forget(work)


def clean():
    """What a run that was cut off left. With an agent set up since, what was moved is in use and stays; `take_back` leaves a finished move."""
    in_use = os.path.lexists(os.path.join(HOME, pack.APP_SETTINGS[2:]))
    for n in os.listdir(HOME):
        pid = n[len(WORK) :].split("-")[0] if n.startswith(WORK) else ""
        work = os.path.join(HOME, n)
        if pid.isdigit() and not pack.running(int(pid)) and os.path.isdir(work) and not os.path.islink(work) and os.lstat(work).st_uid == os.getuid():
            if in_use:
                forget(work)
            else:
                take_back(work)
            shutil.rmtree(work, ignore_errors=True)


def move(work, coming, aside, folders, old):
    """`old`: some of what is put aside is an earlier Talos's, which may still run."""
    units, gone = coming.units(), [at for at, _ in aside]
    look(units, gone)
    made = []
    for d in units:
        up = os.path.dirname(d)
        while up != HOME and up not in made and up not in folders and (not os.path.isdir(up) or any(inside(up, g) for g in gone)):
            made.append(up)
            up = os.path.dirname(up)
    made.sort(key=len)
    stopped = [label for label in TIMERS if timer(label)[1]] if old else []
    end = pack.time.monotonic() + JOB_WAIT
    if old:
        wait_while(job_runs, end, "job_runs")
    pack.tick()
    for s in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(s, signal.SIG_IGN)  # from here on it ends whole or not at all
    try:
        with open(os.path.join(work, "moves.json"), "x", encoding="utf-8") as f:
            json.dump({"moves": [[coming.at(d), d] for d in units], "made": made, "aside": aside, "folders": folders, "stopped": stopped}, f)
            pack.flush(f)
        os.sync()
        for label in stopped:
            stop_timer(label)
        if old:
            wait_while(job_runs, end, "job_runs")  # one that began before its scheduler was stopped
            wait_while(answers, pack.time.monotonic() + 5, "talos_runs")
        for d in folders:
            os.mkdir(d, 0o700)
        for at, to in aside:
            if os.path.lexists(at):  # what ended just now took its own files away
                os.rename(at, to)
        for d in made:
            os.mkdir(d, 0o700)
        for d in units:
            if in_the_way(d):
                pack.stop("%s is there already" % d, "exists_inside", d)
            os.rename(coming.at(d), d)
    except BaseException:
        take_back(work)
        raise
    os.sync()
    forget(work)


def run(what, path, code, without=()):
    clean()
    f = open(path, "rb")
    with f:
        size = os.fstat(f.fileno()).st_size
        work, coming = None, None
        try:
            for info, reader, label in entries(f, size):
                if info is None:
                    says = {"made_at": label["made_at"], "server": label["server"],
                            "projects": list(dict(label["folders"]).values()).count("project"),
                            "asks": [[pack.shown(os.path.basename(p)), rel.split("/")[0]] for p, role in label["folders"] if role == "project"
                                     and inside(p, label["home"]) for rel in [p[len(label["home"]) + 1 :]]
                                     if pack.project_place(rel) and pack.asks(os.path.join(HOME, rel))],
                            "outside": [pack.shown(os.path.basename(p)) for p in label.get("outside") or [] if p != "/"]}
                    coming_to = Places(label, without)
                    if size > shutil.disk_usage(HOME).free * 0.95:
                        pack.stop("not enough room", "full")
                    if what == "check":  # said before the press: what goes outside the home folder, with its whole path
                        says["places"] = [pack.shown(to) for to in coming_to.to.values() if not inside(to, HOME)]
                        continue
                    dests = [to for real, to in coming_to.to.items() if coming_to.role[real] not in OWN and coming_to.role[real] not in MOVED]
                    old = earlier(dests) if what != "bring" else []
                    # the folders of the person's that stand where a project goes; one behind a link or a file is in the way as any other
                    there = [to for real, to in coming_to.to.items() if coming_to.role[real] == "project" and in_the_way(to)
                             and os.path.lexists(to) and os.path.realpath(os.path.dirname(to)) == os.path.dirname(to)]
                    rename = there if what == "bring-aside-projects" else []
                    look(dests, old + rename, there)
                    work = tempfile.mkdtemp(prefix="%s%d-" % (WORK, os.getpid()), dir=HOME)
                    coming = Coming(os.path.join(work, "home"))
                    os.mkdir(coming.tree, 0o700)
                    coming.places = coming_to
                    coming.date, coming.server, coming.days = label["made_at"], label["server"], label["history_days"]
                elif coming:
                    coming.take(info, reader)
            if what == "check":
                return say(good=True, **says)
            coming.make_links()
            coming.new_names()
            coming.end_runs()
            aside, folders = [], []
            if old:
                aside = [(o, beside(o)) for o in (os.path.join(HOME, rel) for rel in EARLIER) if in_the_way(o)]
                left, talks, note = left_here(), old_talks(coming.units()), [p for p in [os.path.join(HOME, RECORD)] if in_the_way(p)]
                timers = [p for p, _ in map(timer, TIMERS) if p] if aside or left or talks or note else []  # the installer writes new ones
                if left or talks or timers or note:  # all of it in one folder that only the person can open, inside Talos's own: no agent reads there (guards/key-files.ts)
                    at, up = os.path.join(HOME, APP), []
                    folder = beside(at if os.path.lexists(at) and not os.path.isdir(at) else os.path.join(at, "app"))  # a file there: no keys either
                    while not os.path.isdir(os.path.dirname((up or [folder])[0])):
                        up.insert(0, os.path.dirname((up or [folder])[0]))
                    # the conversations too: beside the others Claude would list them as one more project
                    folders = up + [folder] + [os.path.join(folder, n) for n in ("app", "app/run") + (("conversations",) if talks else ())
                                              + (("LaunchAgents",) if timers else ())]
            renamed = [(p, beside(p)) for p in rename]
            told = coming.finish(code, [to for _, to in aside] + ([folder] if folders else []), [to for _, to in renamed])
            if folders:
                aside += [(p, os.path.join(folder, os.path.basename(p))) for p in note]
                aside += [(p, os.path.join(folder, os.path.relpath(p, os.path.join(HOME, TALOS)))) for p in left]
                aside += [(p, os.path.join(folder, "conversations", os.path.basename(p))) for p in talks]
                aside = [(p, os.path.join(folder, "LaunchAgents", os.path.basename(p))) for p in timers] + aside  # macOS doesn't look there
            move(work, coming, renamed + aside, folders, bool(aside))
            say(done=True, schedules=told["schedules"], left_out=told["left_out"])
        finally:
            if work and not os.path.lexists(os.path.join(work, "moves.json")):  # still there: what is left to undo is for the next run
                shutil.rmtree(work, ignore_errors=True)


def main(argv):
    without = [p for a in argv if a.startswith("--without=") for p in a[10:].split(",")]
    argv = [a for a in argv if not a.startswith("--without=")]
    if len(argv) < 3 or argv[1] not in ("check", "bring", "bring-aside", "bring-aside-projects"):
        sys.exit("usage: python3 scripts/unpack-folders.py check|bring|bring-aside|bring-aside-projects <copy.tar> [folder of the Talos code]")
    pack.APP = True  # `tick` then also ends the work when the app went away
    os.umask(0o077)
    for s in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(s, pack.on_signal)
    why, name = None, None
    try:
        run(argv[1], argv[2], argv[3] if len(argv) > 3 else None, without)
    except pack.Stop as e:
        why, name = e.why, e.name
    except (tarfile.TarError, EOFError, ValueError, KeyError, TypeError, AttributeError, RecursionError, FileExistsError, NotADirectoryError):
        why = "damaged"
    except OSError as e:
        why = {errno.ENOSPC: "full", errno.EDQUOT: "full", errno.EACCES: "denied", errno.EPERM: "denied", errno.ENOENT: "gone",
               errno.EIO: "gone", errno.ENXIO: "gone"}.get(e.errno, "other")
    except KeyboardInterrupt:
        why = "stopped"
    if why:
        say(failed=why, name=name)
        sys.exit(1)


if __name__ == "__main__":
    main(sys.argv)
