"""_talos_git.py: the git a hook may run, decided from paths alone (never by running a candidate).

On a Mac without Apple's command line tools /usr/bin/git is a stub: running it opens an "install the developer tools?" dialog. So
`git_for(folder)` answers only with a real git (macOS, `xcode-select -p` succeeds, or no xcode-select to ask) and only when a `.git`
exists at or above the folder (found with lstat). TALOS_TEST_SHIM_GIT names the stub path in tests only, and stands for a Mac there.
Twin of kit/scripts/_talos_git.py and _talos_py.sh. Standard library only."""
import os
import shutil
import subprocess
import sys


def real_git(env=None):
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
    d = os.path.abspath(path)
    while not os.path.lexists(os.path.join(d, ".git")):
        if os.path.dirname(d) == d:
            return None
        d = os.path.dirname(d)
    return d


def git_for(folder):
    """A real git's path when `folder` is in a repository, else None."""
    return real_git() if git_dir_above(folder) else None
