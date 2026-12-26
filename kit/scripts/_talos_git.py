"""_talos_git.py: the git a kit script may run, decided from paths alone (never by running a candidate).

On a Mac without Apple's command line tools /usr/bin/git is a stub: running it opens an "install the developer tools?" dialog.
So `real_git()` says no to it (macOS, `xcode-select -p` fails; that tool is real and never opens the dialog), and a script only
runs git where a `.git` exists. The release tarball the Talos app unpacks has no .git; its commit is in `.talos-commit` (40 hex)
or `.talos-source.json` (gitSha), which `source_commit()` reads. TALOS_TEST_SHIM_GIT names the stub path in tests only (and
stands for a Mac there). Same rule as _talos_py.sh and hooks/_talos_git.py. Standard library only."""
import json
import os
import re
import shutil
import subprocess
import sys


def real_git(env=None):
    """The path of a git that is safe to run, or None."""
    env = os.environ if env is None else env
    path = env.get("PATH")   # less the app's stand-in for git (agent-bin/git), which is no git itself
    g = shutil.which("git", path=path and os.pathsep.join(d for d in path.split(os.pathsep) if not d.endswith("/agent-bin")))
    if not g:
        return None
    stub = env.get("TALOS_TEST_SHIM_GIT") or env.get("TALOS_TEST_SHIM_PYTHON")
    stubs = [env.get("TALOS_TEST_SHIM_GIT") or "/usr/bin/git", env.get("TALOS_TEST_SHIM_PYTHON") or "/usr/bin/python3"]
    same = any(g == s or (os.path.exists(g) and os.path.exists(s) and os.path.samefile(g, s)) for s in stubs)
    if same and (sys.platform == "darwin" or stub):
        xs = shutil.which("xcode-select", path=env.get("PATH"))   # no xcode-select to ask counts as no tools
        try:
            if xs is None or subprocess.run([xs, "-p"], capture_output=True, timeout=10, env=dict(env)).returncode != 0:
                return None
        except Exception:
            return None
    return g


def git_dir_above(path):
    """The folder at or above `path` that has a .git (a folder, or a worktree's file), found with lstat. None if there is none."""
    d = os.path.abspath(path)
    while True:
        if os.path.lexists(os.path.join(d, ".git")):
            return d
        parent = os.path.dirname(d)
        if parent == d:
            return None
        d = parent


def _read(path, limit=65536):
    """The text of a regular file (never through a link) of at most `limit` bytes, else ''."""
    try:
        if os.path.islink(path) or not os.path.isfile(path) or os.path.getsize(path) > limit:
            return ""
        with open(path, encoding="utf-8", errors="replace") as fh:
            return fh.read(limit + 1)
    except OSError:
        return ""


def source_commit(src):
    """The 40-hex commit of a source tree with no .git: `.talos-commit`, else `.talos-source.json` gitSha, in `src` or the folder
    above it (src is the kit folder; the stamp sits at the source root). '' when there is none."""
    for d in (src, os.path.dirname(os.path.abspath(src))):
        v = _read(os.path.join(d, ".talos-commit"), 64).rstrip(" \t\r\n")
        if re.fullmatch(r"[0-9a-f]{40}", v):
            return v
        try:
            sha = json.loads(_read(os.path.join(d, ".talos-source.json")) or "null")["gitSha"]
            if isinstance(sha, str) and re.fullmatch(r"[0-9a-f]{40}", sha):
                return sha
        except Exception:
            pass
    return ""
