#!/usr/bin/env python3
"""kit-version-check.py: a kit release is named by kit/VERSION, so the kit must not change under the same VERSION as the last release (issue #1893).

plugin-release.py never overwrites a sealed release: an install that sealed version V keeps that content for good, and the updater only
says "sealed with other content; bump kit/VERSION". So after a release, the first change to what a release carries (the staged plugin folder,
the same rule the sealer uses) needs a new VERSION. Later kit changes ride along on that bump until the next release.

    python3 scripts/kit-version-check.py [--repo DIR] [--base REF]
    python3 scripts/kit-version-check.py --base-tree DIR --tree DIR      # two plain folders that each hold kit/ (the release run, below)

The base is the last RELEASE, found in this order:
  1. the newest plain `mac-v<X.Y.Z>` tag reachable from HEAD (a release is cut as that tag in the PUBLIC repository, scripts/publish-public.sh; the
     private history does not carry it unless someone fetched it, so this is used only when it is there), else
  2. the newest commit before HEAD that changed the `version` in package.json (the "Version 0.1.X" commit: how a release is named in this repository).
The last word is scripts/publish-public.sh: the version commit above can be this release's own bump when a fix landed after it, so at the
cut it runs this with --base-tree (the kit of the parent release in the PUBLIC repository, the tree that really shipped) and --tree (the export
about to be published), and refuses to publish on exit 1 or 2. --base-tree never reads git and always exits 2 when it cannot look.
Red (exit 1) only when the kit on disk differs from the base's kit AND kit/VERSION equals the base's kit/VERSION; the files are listed.

When it cannot look (no git, no base: a shallow clone with no tags, a failed extract or load):
  - in CI or a release run (TALOS_CI_NESTED=1, which ci-local.sh sets for every run, CI_RELEASE=1 or GITHUB_ACTIONS=true) it exits 2: never a quiet pass;
  - anywhere else (the push gate, a hand run) it says so on stderr as a warning and exits 0.
Exit 0 also when the content is the same or VERSION differs. Python 3.9, standard library only.
"""
import argparse
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.realpath(__file__))


class Cannot(Exception):
    """The check could not look (git, the base, the extract or the load failed): never a verdict about the kit."""


def in_ci():
    return os.environ.get("TALOS_CI_NESTED") == "1" or os.environ.get("CI_RELEASE") == "1" or os.environ.get("GITHUB_ACTIONS") == "true"


def git(repo, *args, check=True):
    try:
        r = subprocess.run(["git", "-C", repo] + list(args), capture_output=True)
    except OSError as e:
        raise Cannot("git did not run: %s" % e)
    if check and r.returncode != 0:
        raise Cannot("git %s failed: %s" % (" ".join(args), r.stderr.decode(errors="replace").strip()))
    return r


def package_version(repo, rev):
    r = git(repo, "show", "%s:package.json" % rev, check=False)
    if r.returncode != 0:
        return None
    try:
        return json.loads(r.stdout).get("version")
    except ValueError:
        return None


def release_base(repo):
    """(commit, what it is) of the last release, or None."""
    tags = git(repo, "tag", "--merged", "HEAD", "-l", "mac-v*").stdout.decode().split()
    plain = [t for t in tags if re.fullmatch(r"mac-v\d+\.\d+\.\d+", t)]
    if plain:
        t = max(plain, key=lambda x: [int(n) for n in x[5:].split(".")])
        return git(repo, "rev-parse", "%s^{commit}" % t).stdout.decode().strip(), "tag " + t
    head = git(repo, "rev-parse", "HEAD", check=False).stdout.decode().strip()
    for c in git(repo, "log", "-n", "300", "--format=%H", "HEAD", "--", "package.json").stdout.decode().split():
        if c == head:
            continue
        v = package_version(repo, c)
        if v is not None and v != package_version(repo, c + "^"):
            return c, "the Version %s commit" % v
    return None


def load_release(kit):
    """plugin-release.py of the kit being checked (the same staging rules the sealer uses), loaded by path: its name has a dash."""
    sys.path.insert(0, os.path.join(kit, "scripts"))
    spec = importlib.util.spec_from_file_location("plugin_release", os.path.join(kit, "scripts", "plugin-release.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def extract_kit(repo, base, into):
    tar = git(repo, "archive", base, "kit")
    r = subprocess.run(["tar", "-x", "-C", into], input=tar.stdout, capture_output=True)
    if r.returncode != 0:
        raise Cannot("could not unpack kit/ at %s: %s" % (base[:9], r.stderr.decode(errors="replace").strip()))


def check(repo, base_arg, work, base_tree=None, tree=None):
    kit = os.path.join(tree or repo, "kit")
    if base_tree:
        base, what = "the parent release", "its released tree"
        old_kit = os.path.join(base_tree, "kit")
        if not os.path.isdir(old_kit) or not os.path.isdir(kit):
            raise Cannot("both trees need a kit/ folder (%s, %s)" % (old_kit, kit))
        return compare(kit, old_kit, base, what, work)
    if base_arg:
        found = (git(repo, "rev-parse", "%s^{commit}" % base_arg).stdout.decode().strip(), base_arg)
    else:
        found = release_base(repo)
        if not found:
            raise Cannot("no release to compare with: no mac-v<X.Y.Z> tag and no package.json version commit in this history (a shallow clone? fetch full history and tags)")
    base, what = found
    old = os.path.join(work, "old")
    os.makedirs(old)
    extract_kit(repo, base, old)
    return compare(kit, os.path.join(old, "kit"), base, what, work)


def short(base):
    """A commit is shortened to 9 characters; a label such as "the parent release" is kept whole."""
    return base[:9] if re.fullmatch(r"[0-9a-f]{40}", base) else base


def compare(kit, old_kit, base, what, work):
    try:
        pr = load_release(kit)
        old_v, new_v = pr.read_version(old_kit), pr.read_version(kit)
    except (Exception, SystemExit) as e:
        raise Cannot("could not load the kit's plugin-release.py or read a VERSION: %s" % e)
    if old_v != new_v:
        print("kit-version-check: ok (kit/VERSION %s at %s (%s), %s now)" % (old_v, short(base), what, new_v))
        return 0
    try:
        old_files = pr.content_files(_stage(pr, old_kit, work, "a"))
        new_files = pr.content_files(_stage(pr, kit, work, "b"))
    except (Exception, SystemExit) as e:
        raise Cannot("could not stage the kit: %s" % e)
    diff = [pr.how_differs(n, old_files.get(n), new_files.get(n)) for n in sorted(set(old_files) | set(new_files)) if old_files.get(n) != new_files.get(n)]
    diff = [d for d in diff if not d.startswith(".claude-plugin/plugin.json")]
    if not diff:
        print("kit-version-check: ok (kit %s has the content it had at %s (%s))" % (new_v, short(base), what))
        return 0
    print("kit-version-check: the kit changed since %s (%s) but kit/VERSION is still %s, so an install that sealed that version never gets the change"
          " (%d files). Bump kit/VERSION." % (short(base), what, new_v, len(diff)), file=sys.stderr)
    for d in diff[:15]:
        print("  " + d, file=sys.stderr)
    if len(diff) > 15:
        print("  ... and %d more" % (len(diff) - 15), file=sys.stderr)
    return 1


def _stage(pr, kit, work, name):
    root = os.path.join(work, name)
    pr.stage(kit, root, pr.read_version(kit))
    return root


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--repo", default=os.path.dirname(HERE))
    ap.add_argument("--base", help="the commit to compare with (default: the last release, see above)")
    ap.add_argument("--base-tree", help="a folder holding the released kit/ to compare with (no git); needs --tree")
    ap.add_argument("--tree", help="the folder holding the kit/ to check (with --base-tree)")
    a = ap.parse_args()
    if bool(a.base_tree) != bool(a.tree):
        ap.error("--base-tree and --tree go together")
    work = tempfile.mkdtemp(prefix="talos-kit-version-")
    try:
        return check(os.path.abspath(a.repo), a.base, work, a.base_tree and os.path.abspath(a.base_tree), a.tree and os.path.abspath(a.tree))
    except Cannot as e:
        if in_ci() or a.base_tree:
            print("kit-version-check: cannot check (CI and release runs fail on this): %s" % e, file=sys.stderr)
            return 2
        print("kit-version-check: warning: not checked: %s" % e, file=sys.stderr)
        return 0
    finally:
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
