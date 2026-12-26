"""_update_app.py: `talos update --app-repo`: merge an upstream ref into the owner's app branch in a side worktree. Python 3.9, standard library only."""
import os
import shlex
import signal
import subprocess
import tempfile
import time

from _talos_git import real_git
from _update_common import Interrupted, Stop, rm_tree, say, warn


def git(repo, *args, **kw):
    # no real git: the call fails as it does with none installed; Apple's stub, which opens an install window, is never run
    return subprocess.run([real_git() or "/var/empty/git", "-c", "core.hooksPath=/dev/null", "-C", repo] + list(args), capture_output=True, text=True, timeout=120, **kw)


def refresh_log():
    """The refresh's log (refresh-live.sh writes it too: the same path, whatever the caller's environment): what the owner's one line leaves out."""
    return os.path.join(os.environ.get("XDG_CONFIG_HOME") or os.path.join(os.path.expanduser("~"), ".config"), "talos", "chronos-refresh.log")


def chronos_refresh(repo):
    """At the END of a good update that moved the app checkout: apps/chronos/refresh-live.sh brings the installed Chronos up to the checkout
    (it decides by comparing the copy with the checkout whether anything is to be done, holds new starts, never replaces files under a running
    job) and says ONE short line itself; the detail goes to the log. It runs in a session of its own, so a Ctrl-C at the terminal cannot tear the
    copy halfway, and with a limit (TALOS_CHRONOS_REFRESH_LIMIT_S, 300 s) after which its whole group is stopped. Never raises, never fails the update."""
    script = os.path.join(repo, "apps", "chronos", "refresh-live.sh")
    if not os.path.isfile(script) or os.path.islink(script):
        return
    try:
        limit = int(os.environ.get("TALOS_CHRONOS_REFRESH_LIMIT_S") or 300)
    except ValueError:
        limit = 300
    by_hand = "bash %s" % shlex.quote(script)
    log = refresh_log()

    def problem(short, detail):
        """Line C for the owner; the reason and the command to run by hand to the log (and stderr, where the agent reads it)."""
        try:
            os.makedirs(os.path.dirname(log), exist_ok=True)
            with open(log, "a", encoding="utf-8") as fh:
                fh.write("%s %s By hand: %s\n" % (time.strftime("%F %T"), detail, by_hand))
        except OSError:
            pass
        warn("chronos refresh: %s By hand: %s" % (detail, by_hand))
        say("The scheduler didn't finish updating (%s). Your Talos update is fine. Details: %s." % (short, log))

    out = None
    try:
        out = tempfile.NamedTemporaryFile(mode="w+", prefix="talos-chronos-refresh-", suffix=".out", delete=False)
        p = subprocess.Popen(["bash", script], stdin=subprocess.DEVNULL, stdout=out, start_new_session=True)       # stderr stays the caller's
    except OSError as e:
        problem("it couldn't be started", "the refresh could not be started (%s)." % e)
        return
    try:
        p.wait(timeout=limit)
    except subprocess.TimeoutExpired:
        for sig in (signal.SIGTERM, signal.SIGKILL):
            try:
                os.killpg(p.pid, sig)
            except OSError:
                pass
            try:
                p.wait(timeout=5)
                break
            except subprocess.TimeoutExpired:
                continue
        problem("it took too long", "the refresh did not finish within %d seconds, so it was stopped; the scheduler's files may be only partly copied." % limit)
        return
    except (KeyboardInterrupt, Interrupted):
        problem("the update was interrupted", "the update was interrupted while the scheduler was being refreshed; the refresh was left to finish by itself "
                "(what it did is logged here when it ends).")
        return
    finally:
        out.close()
    try:
        text = open(out.name, encoding="utf-8", errors="replace").read().strip()
        os.remove(out.name)
    except OSError:
        text = ""
    if text:
        say(text)


def app_merge(repo, ref, apply):
    """Merge `ref` into the app checkout's branch in a side worktree. A conflict aborts the merge there and stops the update; the
    live checkout is never touched until the merge is clean. Returns a one-line summary."""
    if not os.path.isdir(repo) or git(repo, "rev-parse", "--is-inside-work-tree").stdout.strip() != "true":
        raise Stop("--app-repo %s is not a git checkout" % repo)
    if ref.startswith("-") or git(repo, "rev-parse", "--verify", "--quiet", ref + "^{commit}").returncode != 0:
        raise Stop("the app has no commit %r to merge (fetch it first)" % ref)
    if git(repo, "status", "--porcelain", "--untracked-files=no").stdout.strip():
        raise Stop("the app checkout %s has changes that are not committed; commit or stash them, then run this again. Nothing was changed." % repo)
    head = git(repo, "rev-parse", "HEAD").stdout.strip()
    if git(repo, "merge-base", "--is-ancestor", ref, head).returncode == 0:
        return "the app already has %s; nothing to merge" % ref
    gitdir = git(repo, "rev-parse", "--git-common-dir").stdout.strip()
    wt = os.path.join(os.path.realpath(os.path.join(repo, gitdir)), "talos-update-merge-%d" % os.getpid())
    r = git(repo, "worktree", "add", "--detach", wt, "HEAD")
    if r.returncode != 0:
        raise Stop("could not make a side worktree to try the app merge in: %s" % r.stderr.strip())
    try:
        m = git(wt, "merge", "--no-edit", ref)
        if m.returncode != 0:
            files = [f for f in git(wt, "diff", "--name-only", "--diff-filter=U").stdout.split("\n") if f]
            git(wt, "merge", "--abort")
            if files:
                raise Stop("the app has changes that conflict with %s in: %s. Nothing was changed (the merge was aborted in a side copy, "
                           "your app is as it was). Merge %s into your branch yourself, then run talos update again." % (ref, ", ".join(files), ref))
            raise Stop("merging %s into the app failed: %s. Nothing was changed." % (ref, (m.stderr or m.stdout).strip()[:300]))
        merged = git(wt, "rev-parse", "HEAD").stdout.strip()
    finally:
        git(repo, "worktree", "remove", "--force", wt)
        rm_tree(wt)
        git(repo, "worktree", "prune")
    if not apply:
        return "the app merges %s cleanly (dry run: not applied)" % ref
    ff = git(repo, "merge", "--ff-only", merged)
    if ff.returncode != 0:
        raise Stop("the merge was clean but could not be applied to the app checkout: %s" % (ff.stderr or ff.stdout).strip()[:300])
    return "merged %s into the app branch (%s)" % (ref, merged[:7])
