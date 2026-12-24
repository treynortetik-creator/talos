#!/usr/bin/env python3
"""Pack this Mac's Talos folders into one file on a drive, so a new Mac can carry on (docs/SETUP.md, "If your Mac dies or is stolen").

    python3 scripts/pack-folders.py /Volumes/Backup

It reads where the folders really are (they can be moved) and prints them. Talos can keep running: a database is copied with
SQLite's own backup, which is whole even while a program writes to it. The file is readable by its owner only, gets its final name
only when it is whole, and is deleted when it is not. Python 3.9, standard library only.
"""
import datetime
import json
import os
import sqlite3
import stat
import sys
import tarfile
import urllib.parse

APP_SETTINGS = "~/Library/Application Support/Talos/desktop.json"  # the Mac app's own: agent folder, relay address, start options
SQLITE_BUSY, SQLITE_LOCKED = 5, 6  # Python 3.9 has no names for these
LOCKED = "a program keeps it locked"
ALLOW = "On a Mac, allow Terminal under System Settings, Privacy & Security, Files and Folders. Then run this again."
BESIDE = ("-wal", "-shm", "-journal")  # SQLite's own files next to a database: its backup already holds what is in them


def stop(message):
    sys.exit("Nothing was packed: " + message)


def full(path):
    return os.path.realpath(os.path.expanduser(path))


def read(path):
    try:
        with open(full(path), encoding="utf-8") as f:
            return f.read().strip()
    except FileNotFoundError:
        return ""
    except (OSError, UnicodeDecodeError) as e:
        hint = " " + ALLOW if isinstance(e, PermissionError) else ""
        stop("%s can't be read (%s).%s" % (path, getattr(e, "strerror", None) or e, hint))


def settings(path, what):
    try:
        conf = json.loads(read(path) or "{}")
    except ValueError:
        conf = None
    if not isinstance(conf, dict):
        stop("%s is damaged, so %s can't be found." % (path, what))
    return conf


def moved_app_home(agent):
    """Where the bridge keeps its key and history, when the agent folder's .mcp.json names another place than ~/.config/talos."""
    path = os.path.join(full(agent), ".mcp.json")
    try:
        return json.loads(read(path) or "{}")["mcpServers"]["talos-app"]["env"]["TALOS_APP_HOME"]
    except ValueError:
        stop("%s is damaged, so the bridge's folder can't be found." % path)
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
            stop("%s is damaged, so the threads' folders can't be found." % path)
    return [p for p in out if isinstance(p, str) and p]


def left_out(found, threads):
    """What a new Mac would miss: threads' own folders, and links in the packed folders that lead out of them."""
    inside = lambda p: any((p + "/").startswith(f + "/") for f in found)
    kit = full("~/.local/share/talos")  # the installer makes this again
    out = {full(t) for t in threads if not inside(full(t))}
    for f in found:
        for d, dirs, names in os.walk(f):
            for n in dirs + names:
                p = os.path.join(d, n)
                if os.path.islink(p) and os.path.exists(p):
                    to = os.path.realpath(p)
                    if to.startswith((full("~") + "/", "/Volumes/")) and not inside(to) and not (to + "/").startswith(kit + "/"):
                        out.add(to)
    return sorted(out)


def folders(more=()):
    """Every folder to pack, links resolved, none inside another, and the links that lead to them. Never the home folder itself or a
    folder around it."""
    app = settings(APP_SETTINGS, "the agent's folder")
    agents = [a for a in (app.get("agent_dir"), read("~/.config/talos/agent-dir")) if isinstance(a, str) and a]
    there = [a for a in agents if os.path.isdir(full(a))]
    if not there:
        stop("the agent's folder was not found (%s). If it is on another drive, plug that in."
             % (" and ".join(agents) or "no Talos setting names one"))
    conf = settings("~/.config/chronos/config.json", "the scheduler's folders")
    env = app.get("env") if isinstance(app.get("env"), dict) else {}
    homes = [os.environ.get("TALOS_APP_HOME"), env.get("TALOS_APP_HOME")] + [moved_app_home(a) for a in there]
    named = homes + [read("~/.config/talos/vault-dir")] + list(more)
    for w in named:
        if w and not os.path.exists(full(w)):
            stop("%s was not found. If it is on another drive, plug that in." % w)
    want = there + [APP_SETTINGS, "~/.config/talos"] + named
    want += ["~/.config/chronos", conf.get("home_dir") or "~/.chronos"]
    jobs = [conf.get(k) for k in ("home_dir", "state_dir", "logs_dir", "jobs_file", "jobs_dir", "workspace")]
    want += jobs
    want = [w for w in want if isinstance(w, str) and w]
    home, found = full("~"), []
    for p in sorted({full(w) for w in want}, key=lambda x: (len(x), x)):
        if not os.path.exists(p) or (home + "/").startswith(p.rstrip("/") + "/"):
            continue
        if not any(p.startswith(f + "/") for f in found):
            found.append(p)
    links = {link_on(w) for w in want} - {None}
    apps = {full(a) for a in ["~/.config/talos/app"] + homes if a}
    gone = {full(a) for a in agents + jobs if isinstance(a, str) and a and not os.path.exists(full(a))}
    # The agent's own Chrome locks its files while it runs. Only its profile: an agent folder can hold a `browser` folder of the owner's.
    browsers = {os.path.join(full(a), "browser", "profile") for a in ["~/.config/talos"] + homes if a}
    links = sorted(x for x in links if not any(x.startswith(f + "/") for f in found))
    return found, links, thread_folders(apps), sorted(gone), {b for b in browsers if os.path.isdir(b)}


def is_database(path):
    with open(path, "rb") as f:
        return f.read(16) == b"SQLite format 3\0"


class DriveError(Exception):
    """The drive can't take more, as opposed to a file that can't be read."""


class Drive:
    def __init__(self, f):
        self.f, self.tell = f, f.tell

    def write(self, data):
        try:
            return self.f.write(data)
        except OSError as e:
            raise DriveError(e.strerror or str(e))


class Exactly:
    """Reads a file as long as it was when it was opened: what a program adds is left out, what it cuts off is filled with zeros."""

    def __init__(self, f):
        self.f, self.problem, self.short = f, None, False

    def read(self, n):
        try:
            data = b"" if self.problem else self.f.read(n)
        except OSError as e:
            data, self.problem = b"", e
        self.short = self.short or len(data) < n
        return data + bytes(n - len(data))


class Copy:
    def __init__(self, out, scratch, skip):
        self.tar = tarfile.open(fileobj=out, mode="w", format=tarfile.PAX_FORMAT)
        self.scratch, self.skip, self.failed, self.notes, self.changed = scratch, skip, [], [], []

    def problem(self, e, path=None):
        if not isinstance(e, FileNotFoundError):  # deleted since the folder was listed: nothing to copy
            self.failed.append((getattr(e, "filename", None) or path, e))

    def add(self, path):
        """A folder with all that is in it, a file, or a link as a link. Links are not followed. Sockets and the like are not files."""
        if path in self.skip:
            return
        try:
            mode = os.lstat(path).st_mode
            if stat.S_ISREG(mode):
                return self.file(path)
            if not stat.S_ISDIR(mode) and not stat.S_ISLNK(mode):
                return
            info = self.tar.gettarinfo(path, path.lstrip("/"))
            names = sorted(os.listdir(path)) if stat.S_ISDIR(mode) else []
        except OSError as e:
            return self.problem(e, path)
        self.tar.addfile(info)
        for n in names:
            self.add(os.path.join(path, n))

    def file(self, path):
        for end in BESIDE:
            base = path[: -len(end)]
            if path.endswith(end) and os.path.isfile(base) and is_database(base) and base not in self.notes:
                return
        if is_database(path) and self.database(path):
            return
        with open(path, "rb") as f:
            info = self.tar.gettarinfo(arcname=path.lstrip("/"), fileobj=f)
            body = Exactly(f)
            self.tar.addfile(info, body if info.isreg() else None)
        if body.problem:
            self.problem(body.problem, path)
        elif body.short:
            self.changed.append(path)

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
        return sqlite3.connect(uri + "rw", uri=True, timeout=60)

    def database(self, path):
        """Adds SQLite's own backup of a database. False: it is damaged, so the caller copies the file as it is."""
        def step(status, _left, _all):  # without this, backup() tries a locked database for ever
            if status in (SQLITE_BUSY, SQLITE_LOCKED):
                raise sqlite3.OperationalError(LOCKED)

        try:
            open(self.scratch, "xb").close()
        except OSError as e:
            raise DriveError(e.strerror or str(e))
        try:
            source = self.open(path)
            copy = sqlite3.connect(self.scratch)
            try:
                source.backup(copy, progress=step)
            finally:
                source.close()
                copy.close()
        except sqlite3.DatabaseError as e:
            os.remove(self.scratch)
            if "full" in str(e):
                raise DriveError(str(e))
            if "malformed" in str(e) or "not a database" in str(e):  # Python 3.9 has no other sign of damage
                self.notes.append(path)
                return False
            self.failed.append((path, e))
            return True
        info = self.tar.gettarinfo(path, path.lstrip("/"))
        info.type, info.linkname = tarfile.REGTYPE, ""
        with open(self.scratch, "rb") as f:
            info.size = os.fstat(f.fileno()).st_size
            self.tar.addfile(info, f)
        os.remove(self.scratch)
        return True


def not_complete(failed):
    print("The copy is NOT complete, so it was deleted. These could not be read:")
    for path, e in failed[:10]:
        print("  %s (%s)" % (path, getattr(e, "strerror", None) or e))
    if len(failed) > 10:
        print("  and %d more" % (len(failed) - 10))
    if any(isinstance(e, PermissionError) for _, e in failed):
        print(ALLOW)
    sys.exit(1)


def main(argv):
    if len(argv) < 2 or any(a.startswith("-") for a in argv[1:]):
        sys.exit("usage: python3 scripts/pack-folders.py <folder on an encrypted drive> [another folder to pack ...]")
    drive = full(argv[1])
    if not os.path.isdir(drive):
        stop("%s is not there. Is the drive plugged in and unlocked?" % argv[1])
    found, links, threads, gone, browsers = folders(argv[2:])
    if any((drive + "/").startswith(f + "/") for f in found):
        stop("%s is inside a folder that gets packed. Use a separate drive." % argv[1])
    target = os.path.join(drive, "talos-%s.tar" % datetime.date.today().isoformat())
    if os.path.lexists(target):
        stop("%s is already there. Move or rename it first." % target)
    print("Packing:")
    for f in found + links:
        print("  " + f)
    print("This can take a few minutes. Talos can keep running.")
    sys.stdout.flush()
    os.umask(0o077)
    partial, scratch = target + ".partial", target + ".database.partial"
    unfinished = (partial, scratch, scratch + "-journal")
    try:
        for old in unfinished:  # from a run that was cut off
            if os.path.lexists(old):
                os.remove(old)
        with open(partial, "xb") as out:
            copy = Copy(Drive(out), scratch, browsers)
            for f in found + links:
                copy.add(f)
            copy.tar.close()
            out.flush()
            os.fsync(out.fileno())
        if copy.failed:
            not_complete(copy.failed)
        os.rename(partial, target)
    except (OSError, DriveError) as e:
        sys.exit("The copy is NOT complete, so it was deleted. Writing to the drive failed: %s." % e)
    except KeyboardInterrupt:
        sys.exit("Stopped. The copy was not complete, so it was deleted.")
    finally:
        for rest in unfinished:
            if os.path.lexists(rest):
                os.remove(rest)
    for f in copy.notes:
        print("Damaged, copied as it is: " + f)
    for f in copy.changed:
        print("Changed while it was copied, so the copy of it may be broken. Run this again later: " + f)
    for f in gone:
        print("Not found, so not packed. If it is on another drive, plug that in and run this again: " + f)
    for b in sorted(browsers):
        print("Left out: the agent's own browser (%s). On a new Mac, sign in again to the sites it uses." % b)
    missing = left_out(found, threads)
    if missing:
        print("NOT packed (to add one, put its path after the drive and run this again):")
        for f in missing:
            print("  " + f)
    print("\nDone: %s\nIt holds this Mac's private key and your messages. Keep it on an encrypted drive." % target)


if __name__ == "__main__":
    main(sys.argv)
