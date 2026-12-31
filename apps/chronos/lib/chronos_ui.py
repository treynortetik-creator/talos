"""The command leaves a one-minute ticket. Only the UI can exchange it for a browser cookie."""
import hashlib
import os
import re
import secrets
import socket
import stat
import subprocess
import time


LIFETIME = {"link": 60, "browser": 365 * 86400}
COOKIE = "chronos_ui"


def _directory(cfg):
    path = os.path.join(cfg["home_dir"], "ui-access")
    os.makedirs(path, mode=0o700, exist_ok=True)
    info = os.lstat(path)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise PermissionError(path)
    return path


def _marker(cfg, kind, value):
    # Only digests on disk. A link, a cookie and another listener's credentials are never interchangeable.
    digest = hashlib.sha256(("%d:%s" % (cfg["ui_port"], value)).encode()).hexdigest()
    return os.path.join(_directory(cfg), kind + "-" + digest)


def _issue(cfg, kind):
    value = secrets.token_hex(32)
    os.close(os.open(_marker(cfg, kind, value), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600))
    return value


def _valid(cfg, kind, value):
    if not re.fullmatch("[a-f0-9]{64}", value):
        return False
    try:
        path = _marker(cfg, kind, value)
        info = os.lstat(path)
        if kind == "link":
            os.unlink(path)  # only one thread can succeed, even if two saw the file
        return stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and 0 <= time.time() - info.st_mtime < LIFETIME[kind]
    except OSError:
        return False


def link(cfg):
    with os.scandir(_directory(cfg)) as entries:
        for entry in entries:
            m = re.fullmatch(r"(link|browser)-[a-f0-9]{64}", entry.name)
            try:
                if m and time.time() - entry.stat(follow_symlinks=False).st_mtime >= LIFETIME[m[1]]:
                    os.unlink(entry.path)
            except FileNotFoundError:
                pass
    return "http://127.0.0.1:%d/?code=%s" % (cfg["ui_port"], _issue(cfg, "link"))


def open_page(cfg):
    # Like Talos's sign-in links, keep the address out of the process list. Only an integer port and random hex vary.
    try:
        socket.create_connection(("127.0.0.1", cfg["ui_port"]), 2).close()  # not running: say so here, not a browser error
        script = 'open location "%s"\n' % link(cfg)
        return subprocess.run(["/usr/bin/osascript", "-"], input=script.encode(), stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL, timeout=10).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


def _scope(value):
    # Cookies ignore ports. Keep this one off every other local app's ordinary requests.
    return "/chronos/" + hashlib.sha256(value.encode()).hexdigest()[:32] + "/"


def exchange(cfg, code):
    if not _valid(cfg, "link", code):
        return None
    value = _issue(cfg, "browser")
    path = _scope(value)
    cookie = "%s=%s; Path=%s; Max-Age=%d; HttpOnly; SameSite=Strict" % (COOKIE, value, path, LIFETIME["browser"])
    return {"Location": path, "Set-Cookie": cookie}


def page_path(cfg, path, cookies):
    for pair in cookies.split(";"):
        name, _, value = pair.strip().partition("=")
        if name == COOKIE and path.startswith(_scope(value)) and _valid(cfg, "browser", value):
            return path[len(_scope(value)) - 1:]
    return None
