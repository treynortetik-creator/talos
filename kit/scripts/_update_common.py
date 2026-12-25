"""_update_common.py: what talos-update.py and its helpers share (the owner-readable errors, printing, the plugin-release module,
folder removal and atomic writes). Python 3.9, standard library only."""
import fcntl
import importlib.util
import json
import os
import shutil
import signal
import subprocess
import sys

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
OK, FAILED, USAGE, BUSY, HALF = 0, 1, 2, 3, 4
PRINCIPAL = "talos-release"
NAMESPACE = "talos-kit-release"


class Stop(Exception):
    """A step failed in a way the owner should read: message, and the exit code to end with."""

    def __init__(self, msg, code=FAILED):
        Exception.__init__(self, msg)
        self.code = code


class Interrupted(BaseException):
    def __init__(self, sig):
        BaseException.__init__(self, "signal %d" % sig)
        self.sig = sig


class Stops:
    """While this is active, SIGTERM, SIGINT and SIGHUP are remembered in `sig`, and stop the work (Interrupted) only where a child process is
    waited for (run_group). So none is lost, and none lands between a failure and its undo. Once `undoing` is set they are remembered only."""
    active = None

    def __init__(self):
        self.sig = None
        self.undoing = False
        self._waiting = False
        self._prev = {}

    def __enter__(self):
        Stops.active = self
        for s in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            self._prev[s] = signal.signal(s, self._got)
        return self

    def __exit__(self, *_exc):
        for s, h in self._prev.items():
            signal.signal(s, h)
        Stops.active = None

    def _got(self, n, _frame):
        self.sig = self.sig or n
        self._check()

    def _check(self):
        if self._waiting and self.sig and not self.undoing:
            self._waiting = False       # once: the caller's clean-up is not stopped by a second signal
            raise Interrupted(self.sig)

    def wait(self, p, timeout):
        self._waiting = True
        try:
            self._check()               # one that came before the wait
            return p.wait(timeout=timeout)
        finally:
            self._waiting = False


def say(msg=""):
    print(msg)
    sys.stdout.flush()


def warn(msg):
    print(msg, file=sys.stderr)
    sys.stderr.flush()


def load_script(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


PR = load_script(os.path.join(HERE, "plugin-release.py"), "plugin_release")
PLUGIN_DIR = PR.PLUGIN_DIR


def rm_tree(path):
    if not os.path.lexists(path):
        return
    if os.path.islink(path) or os.path.isfile(path):
        os.remove(path)
        return
    PR.make_writable(path)
    shutil.rmtree(path, ignore_errors=True)


def atomic_write(path, data, mode=None):
    tmp = "%s.tmp.%d" % (path, os.getpid())
    with open(tmp, "wb") as fh:
        fh.write(data)
        fh.flush()
        os.fsync(fh.fileno())
    if mode is not None:
        os.chmod(tmp, mode)
    os.replace(tmp, path)


def write_settings(agent, data):
    """settings.json replaced by `data`. One that is a link (into a dotfiles repo, say) stays a link: the file it leads to is written."""
    path = os.path.realpath(os.path.join(agent, ".claude", "settings.json"))
    atomic_write(path, data, os.stat(path).st_mode & 0o777)


def any_order(raw):
    """settings.json with each event's hooks in one fixed order: they all run together, so their order says nothing."""
    d = json.loads(raw.decode("utf-8"))
    hooks = d.get("hooks") if isinstance(d, dict) else None
    for event, entries in hooks.items() if isinstance(hooks, dict) else ():
        if isinstance(entries, list):
            hooks[event] = sorted(entries, key=lambda e: json.dumps(e, sort_keys=True))
    return d


def restore_exact(agent, was):
    """Put settings.json back to the exact bytes `was` when it only differs from them by Talos's own changes (same JSON,
    or only the hooks in another order). Returns a line
    for the owner in a list when it is not as it was, else []."""
    path = os.path.join(agent, ".claude", "settings.json")
    if was is None:
        return []
    try:
        now = open(path, "rb").read()
        if was != now and any_order(was) == any_order(now):
            write_settings(agent, was)
            say("  settings.json is back to its exact original bytes")
        elif was != now:
            say("  settings.json changed in ways other than Talos's hook list meanwhile; it was left as it is now")
            return [".claude/settings.json: it changed in other ways while the update was running, so it was left as it is now"]
    except (OSError, ValueError) as e:
        warn("talos update: could not compare settings.json with the saved original (%s); left as it is" % e)
        return [".claude/settings.json: it could not be compared with the saved original, so it was left as it is now"]
    return []


def unique_bak(path, tag):
    """<path>.bak-<tag>, or <path>.bak-<tag>-2, -3 ... : a name nothing has used. A backup is never overwritten."""
    base = "%s.bak-%s" % (path, tag)
    cand, n = base, 1
    while os.path.lexists(cand):
        n += 1
        cand = "%s-%d" % (base, n)
    return cand


NET_TIMEOUT = lambda: env_seconds("TALOS_UPDATE_NET_TIMEOUT", 30.0)           # noqa: E731  (per read; a stalled peer gives up)
DOWNLOAD_LIMIT = lambda: env_seconds("TALOS_UPDATE_DOWNLOAD_LIMIT", 900.0)    # noqa: E731  (the whole download, slow but moving)
STEP_TIMEOUT = lambda: env_seconds("TALOS_UPDATE_STEP_TIMEOUT", 900.0)        # noqa: E731  (one migration run, one check)


def die_point(name):
    """Fault injection for test-update.sh: SIGKILL ourselves at the start of the named step (a real kill -9, no cleanup runs)."""
    at = os.environ.get("TALOS_UPDATE_DIE_AT")
    if at == name:
        os.kill(os.getpid(), signal.SIGKILL)
    if at == "boom:" + name:
        raise RuntimeError("injected failure at step %s" % name)


def env_seconds(name, default):
    try:
        v = float(os.environ.get(name, ""))
        return v if v > 0 else default
    except ValueError:
        return default


def owner_terminal_only(verb):
    if os.environ.get("CLAUDECODE"):
        raise Stop("this is running inside a Claude Code session (CLAUDECODE is set). Only you, typing in Terminal, run `talos %s`; "
                   "an agent is not meant to change the release it runs on." % verb, USAGE)
    if not (sys.stdin.isatty() and sys.stdout.isatty()):
        raise Stop("`talos %s` only runs in Terminal, typed by you. Open Terminal on your Mac and run it there; it will not run from an "
                   "agent, a script or a pipe." % verb, USAGE)


def account_home():
    """The account's home from the passwd entry: a session cannot move it by setting HOME."""
    import pwd
    return pwd.getpwuid(os.getuid()).pw_dir


def owner_at_terminal():
    return (not os.environ.get("CLAUDECODE")) and sys.stdin.isatty() and sys.stdout.isatty()


def vendor_choice_check(a, verb):
    """Since the agent may run update, rollback and restore (2026-11-14), the kit folder (where the trusted signers and the
    releases are read from) must be the installed one unless the owner is at a real terminal: --vendor, TALOS_KIT_HOME,
    TALOS_VENDOR_DIR or a moved XDG_DATA_HOME would let a caller bring its own signer (Fable R1-1). Called before anything is
    read from the folder. The `talos` front door checks the same (apps/bridge/src/talos.ts kitVendorChoiceRefusal)."""
    if owner_at_terminal():
        return
    home = account_home()
    moved = (["--vendor"] if getattr(a, "vendor", None) else [])
    # $HOME is the session's to set: the installed kit is found from the account's own home (Fable/Lemnos review)
    if os.environ.get("HOME") and os.path.realpath(os.environ["HOME"]) != os.path.realpath(home):
        moved.append("HOME")
    moved += [k for k in ("TALOS_KIT_HOME", "TALOS_VENDOR_DIR") if os.environ.get(k)]
    xdg = os.environ.get("XDG_DATA_HOME")
    if xdg and os.path.realpath(xdg) != os.path.realpath(os.path.join(home, ".local", "share")):
        moved.append("XDG_DATA_HOME")
    if moved:
        raise Stop("choosing which kit folder to use (%s) needs you at a terminal; the agent runs `talos %s` on the installed kit only."
                   % (", ".join(moved), verb), USAGE)


def resolve_vendor(arg):
    if arg:
        return os.path.abspath(arg)
    real = os.path.realpath(HERE)
    parts = real.split(os.sep)
    if len(parts) > 4 and parts[-2] == PLUGIN_DIR and parts[-4] == "releases":     # .../releases/<v>/talos-kit/scripts
        return os.sep.join(parts[:-4]) or os.sep
    return PR.vendor_default()


def resolve_agent(arg):
    sys.path.insert(0, HERE)
    from _agent_root import agent_root
    if arg:
        agent = os.path.realpath(arg)
        if not os.path.isfile(os.path.join(agent, ".talos-version")) or os.path.exists(os.path.join(agent, ".claude-plugin", "plugin.json")):
            raise Stop("%s is not an agent folder (no .talos-version in it, or it is a release). Pass --agent <the agent folder>." % arg, USAGE)
        return agent
    try:
        return agent_root(os.path.join(HERE, "x"), strict=True)
    except SystemExit as e:
        raise Stop("%s Run this inside the agent folder, or pass --agent." % (e.code if isinstance(e.code, str) else "not an agent folder;"), USAGE)


def app_home():
    return os.environ.get("TALOS_APP_HOME") or os.path.expanduser("~/.config/talos/app")


def take_lock(vendor):
    os.makedirs(vendor, exist_ok=True)
    fd = os.open(os.path.join(vendor, ".lock"), os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except (BlockingIOError, OSError):
        who = ""
        try:
            pid = int(os.pread(fd, 32, 0).split()[0])
            try:
                os.kill(pid, 0)
                who = " (started by pid %d)" % pid
            except ProcessLookupError:
                who = " (started by pid %d, which has gone, but a step it started is still running)" % pid
            except PermissionError:
                who = " (started by pid %d)" % pid
        except (OSError, ValueError, IndexError):
            pass
        os.close(fd)
        raise Stop("update already running%s: another talos update, rollback or restore holds %s. Wait for it to finish; nothing was "
                   "changed." % (who, os.path.join(vendor, ".lock")), BUSY)
    os.ftruncate(fd, 0)
    os.pwrite(fd, ("%d\n" % os.getpid()).encode(), 0)
    return fd


def run_group(cmd, fd=None, timeout=None, cwd=None, what="step"):
    """Run a command in its own process group, output straight to the terminal. The group dies with a timeout or an interrupt.
    `fd` (the lock) is passed down, so the lock lives as long as the child does even if this process is killed."""
    timeout = timeout or STEP_TIMEOUT()
    p = subprocess.Popen(cmd, cwd=cwd, start_new_session=True, pass_fds=(fd,) if fd is not None else (),
                         env=dict(os.environ, PYTHONDONTWRITEBYTECODE="1"))
    try:
        if Stops.active is None:
            return p.wait(timeout=timeout)
        return Stops.active.wait(p, timeout)
    except subprocess.TimeoutExpired:
        _kill_group(p)
        raise Stop("%s timed out after %d s and was stopped (the whole process group)" % (what, timeout))
    except BaseException:
        _kill_group(p)
        raise


def _kill_group(p):
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(p.pid, sig)
        except (ProcessLookupError, PermissionError):
            pass
        try:
            p.wait(timeout=3)
            break
        except subprocess.TimeoutExpired:
            continue
    try:
        os.killpg(p.pid, signal.SIGKILL)       # anything the child left in the group
    except (ProcessLookupError, PermissionError):
        pass
