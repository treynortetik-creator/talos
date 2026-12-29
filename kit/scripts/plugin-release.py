#!/usr/bin/env python3
"""plugin-release.py: build a Talos release (the kit's Talos zone as a Claude Code plugin) outside any agent folder.

    python3 scripts/plugin-release.py build    [--source KIT] [--vendor DIR] [--activate]
    python3 scripts/plugin-release.py activate [--vendor DIR] --version V
    python3 scripts/plugin-release.py ensure   [--source KIT] [--vendor DIR] [--activate] [--dry-run]
    python3 scripts/plugin-release.py relink   [--vendor DIR] --target T    # put current back on T (a releases/<v> link target), or remove it for "none"
    python3 scripts/plugin-release.py paths    [--vendor DIR]          # vendor, marketplace, plugin root, as KEY=value lines
    python3 scripts/plugin-release.py pack     [--vendor DIR] --version V --key PRIVATE_KEY --out DIR   # signed bundle for `talos update`

Where things go (VENDOR is $TALOS_KIT_HOME, else $TALOS_VENDOR_DIR/kit, else ${XDG_DATA_HOME:-~/.local/share}/talos/kit):

    VENDOR/.claude-plugin/marketplace.json      one plugin, "talos", whose source is ./current/talos-kit
    VENDOR/current                              a symlink to one of the releases; swapping it moves every agent at once
    VENDOR/releases/<version>/talos-kit/        the plugin: .claude-plugin/plugin.json, hooks/ (the hook scripts; no hooks.json),
                                                skills/, agents/, bin/, scripts/, migrations/, templates/ ... Read-only.

The agent's .claude/settings.json names VENDOR as a local-folder marketplace (extraKnownMarketplaces) and enables
talos@talos-local. Claude Code loads a relative-path plugin of a local-folder marketplace IN PLACE, so
${CLAUDE_PLUGIN_ROOT} is VENDOR/current/talos-kit and a swapped `current` takes effect at the next session start
(code.claude.com/docs/en/plugins/loading, "In-place and copied plugins"; scripts/test-plugin.sh proves it with the real CLI).

The plugin registers NO hooks (no hooks/hooks.json). Every hook, the safety guards first, is registered in the agent folder's own
.claude/settings.json as `$CLAUDE_PROJECT_DIR/hooks/<script>` (the hooks/ link leads into the active release). Why: Claude Code does
not load a plugin that only project settings enable when the folder was never trusted (`claude -p`, which is how Chronos runs, says
"Skipping orphaned enabledPlugins entry" and registers 0 hooks), so a guard registered by the plugin would not exist in a headless
run. Settings hooks are fixed text that never changes per release. The plugin carries what Claude Code may load later: skills,
agents, bin/. A release is immutable: building a version that already exists with different content is refused (bump VERSION).
Python 3.9, standard library only.
"""
import argparse
import contextlib
import gzip
import hashlib
import io
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
try:
    import _talos_git as _tg  # noqa: E402  (a real git or none: never Apple's install-dialog stub)
except ImportError:           # a lone copy of this file without its neighbours: the same rule, inline
    import shutil as _sh
    import types as _types

    def _real_git(env=None):
        env = os.environ if env is None else env
        g = _sh.which("git", path=env.get("PATH"))
        if not g:
            return None
        stub = env.get("TALOS_TEST_SHIM_GIT") or env.get("TALOS_TEST_SHIM_PYTHON")
        stubs = [env.get("TALOS_TEST_SHIM_GIT") or "/usr/bin/git", env.get("TALOS_TEST_SHIM_PYTHON") or "/usr/bin/python3"]
        if any(g == s or (os.path.exists(g) and os.path.exists(s) and os.path.samefile(g, s)) for s in stubs) and (sys.platform == "darwin" or stub):
            xs = _sh.which("xcode-select", path=env.get("PATH"))   # no xcode-select to ask counts as no tools
            try:
                if xs is None or subprocess.run([xs, "-p"], capture_output=True, timeout=10).returncode != 0:
                    return None
            except Exception:
                return None
        return g

    def _git_dir_above(path):
        d = os.path.abspath(path)
        while not os.path.lexists(os.path.join(d, ".git")):
            if os.path.dirname(d) == d:
                return None
            d = os.path.dirname(d)
        return d

    _tg = _types.SimpleNamespace(real_git=_real_git, git_dir_above=_git_dir_above, source_commit=lambda src: "")

PLUGIN_NAME = "talos"
MARKETPLACE_NAME = "talos-local"
PLUGIN_KEY = PLUGIN_NAME + "@" + MARKETPLACE_NAME
PLUGIN_DIR = "talos-kit"
DESCRIPTION = "The Talos zone: memory hooks, safety guards, skills, agents and helper scripts for a Talos agent."

# Not part of a release: the repo's own files, test fixtures, and the agent's data (a fresh install copies those from the
# source kit; a release never carries anything an agent writes).
SKIP_TOP = {".git", "docs", "memory", "wiki", ".learnings", ".index"}
SKIP_NAMES = {".DS_Store", "__pycache__", ".releaseignore"}
SKIP_PATHS = {"scripts/fixtures", "CLAUDE.md"}      # CLAUDE.md at a plugin root is never loaded; the agent's is rendered from templates/
# Talos files that live INSIDE the agent folder (a plugin cannot carry them): a release keeps them under agent-files/ and `talos update`
# copies them into the folder, replacing the old copy atomically. Everything else in wiki/ and .claude/ is the owner's.
AGENT_FILES = (".claude/rules/talos-defaults.md", "wiki/README.md", "wiki/_privacy-and-sharing.md", "wiki/examples/")
# Also Talos's, but under memory-files/: an updater copies it only where the folder's CLAUDE.md lacks these rules
# (_update_files.py).
MEMORY_FILE = ".claude/rules/talos-memory.md"
SIGN_NAMESPACE = "talos-kit-release"
SIGN_PRINCIPAL = "talos-release"


# What `ensure` says, in one place (kit/scripts/test-plugin-ensure.sh pins each; kit/install.sh and the Mac updater read them). A CHANGE prints exactly
# one of the first three on stdout and nothing else there; everything after them is a NOTE.
MSG_BUILT_ACTIVATED = "kit release %s built and activated"
MSG_BUILT = "kit release %s built"
MSG_ACTIVATED = "kit release %s activated"
MSG_ALREADY_ACTIVE = "the sealed kit release is already active"
MSG_SEALED_OTHER = "kit release %s is sealed with other content; bump kit/VERSION to ship the change"
MSG_ROLLBACK = "kit release %s is built, current stays on %s (an owner's rollback or an older release): pass --activate to move it"
MSG_ROOTED = "this install's kit is managed by the system; nothing to do"


def rooted_kit():
    """True on a Talos distro (root keeps the kit: /etc/talos-wsl/marker). Ported from the bridge's kitAnchor through kit/scripts/_rooted.py, which
    the other kit scripts share: only a box with no /etc/talos-wsl folder at all is "home"; one that is there, good or not, is not ours to write."""
    try:
        import _rooted
    except ImportError:
        return False
    try:
        return _rooted.mode() != "home"
    except _rooted.Bad:
        return True


def vendor_default():
    if os.environ.get("TALOS_KIT_HOME"):
        return os.path.abspath(os.environ["TALOS_KIT_HOME"])
    base = os.environ.get("TALOS_VENDOR_DIR") or os.path.join(
        os.environ.get("XDG_DATA_HOME") or os.path.expanduser("~/.local/share"), "talos")
    return os.path.abspath(os.path.join(base, "kit"))


def kit_source_default():
    return os.path.dirname(os.path.dirname(os.path.realpath(__file__)))


def read_version(src):
    with open(os.path.join(src, "VERSION"), encoding="utf-8") as fh:
        v = fh.read().strip()
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._+-]*", v):
        raise SystemExit("plugin-release: VERSION %r is not a safe folder name" % v)
    return v


def plugin_manifest(version):
    return {"name": PLUGIN_NAME, "version": version, "description": DESCRIPTION,
            "author": {"name": "Talos"}, "keywords": ["talos", "agent", "memory", "guards"]}


def marketplace_manifest():
    return {"name": MARKETPLACE_NAME, "description": "The Talos kit releases installed on this machine.",
            "owner": {"name": "Talos"},
            "plugins": [{"name": PLUGIN_NAME, "source": "./current/" + PLUGIN_DIR, "description": DESCRIPTION}]}


def dump(obj):
    return json.dumps(obj, indent=2, ensure_ascii=False) + "\n"


def _copy_file(src, dst):
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    shutil.copy2(src, dst)


def is_agent_file(rel):
    return rel == MEMORY_FILE or any(rel == a or (a.endswith("/") and rel.startswith(a)) for a in AGENT_FILES)


def copy_tree(src, dst):
    """The kit tree into dst, minus SKIP_*; .claude/skills -> skills/, .claude/agents -> agents/ (plugin locations); the files
    in AGENT_FILES -> agent-files/<same path> (wiki/ is otherwise the owner's and is not in a release)."""
    for a in AGENT_FILES:
        base = os.path.join(src, a)
        paths = []
        if a.endswith("/") and os.path.isdir(base):
            for dp, dn, fn in os.walk(base):
                dn.sort()
                paths += [os.path.join(dp, n) for n in sorted(fn) if n not in SKIP_NAMES]
        elif os.path.isfile(base):
            paths = [base]
        for p in paths:
            _copy_file(p, os.path.join(dst, "agent-files", os.path.relpath(p, src)))
    if os.path.isfile(os.path.join(src, MEMORY_FILE)):
        _copy_file(os.path.join(src, MEMORY_FILE), os.path.join(dst, "memory-files", MEMORY_FILE))
    for root, dirs, files in os.walk(src):
        rel_root = os.path.relpath(root, src)
        rel_root = "" if rel_root == "." else rel_root.replace(os.sep, "/")
        dirs[:] = sorted(d for d in dirs if d not in SKIP_NAMES and not (rel_root == "" and d in SKIP_TOP)
                         and (rel_root + "/" + d).lstrip("/") not in SKIP_PATHS)
        for name in sorted(files):
            if name in SKIP_NAMES or name.endswith(".pyc"):
                continue
            rel = (rel_root + "/" + name).lstrip("/")
            if rel in SKIP_PATHS or is_agent_file(rel):
                continue
            target = rel
            if rel.startswith(".claude/skills/"):
                if name == ".gitkeep":
                    continue
                target = "skills/" + rel[len(".claude/skills/"):]
            elif rel.startswith(".claude/agents/"):
                target = "agents/" + rel[len(".claude/agents/"):]
            _copy_file(os.path.join(root, name), os.path.join(dst, target))


def content_sha(root):
    """One hash over every file's path, executable bit and bytes. Bytecode caches are not part of a release (a Python run from
    a staged copy may write them), so __pycache__ folders and .pyc files are left out."""
    h = hashlib.sha256()
    for dp, dn, fn in os.walk(root):
        dn[:] = sorted(d for d in dn if d != "__pycache__")
        for n in sorted(fn):
            if n.endswith(".pyc"):
                continue
            p = os.path.join(dp, n)
            rel = os.path.relpath(p, root).replace(os.sep, "/")
            if rel == ".talos-release":
                continue
            h.update(rel.encode() + b"\0" + (b"x" if os.access(p, os.X_OK) else b"-") + b"\0")
            with open(p, "rb") as fh:
                h.update(fh.read())
            h.update(b"\0")
    return h.hexdigest()


def content_files(root):
    """{path: (executable, sha256 of the bytes)} under the same rules as content_sha: what a refusal names when two differ."""
    out = {}
    for dp, dn, fn in os.walk(root):
        dn[:] = [d for d in dn if d != "__pycache__"]
        for n in fn:
            p = os.path.join(dp, n)
            rel = os.path.relpath(p, root).replace(os.sep, "/")
            if n.endswith(".pyc") or rel == ".talos-release":
                continue
            with open(p, "rb") as fh:
                out[rel] = (os.access(p, os.X_OK), hashlib.sha256(fh.read()).hexdigest())
    return out


def how_differs(name, have, now):
    """One file's difference, from two content_files() values: which side lacks it, its executable bit, or its bytes (short hashes)."""
    if have is None or now is None:
        return "%s: only in the %s" % (name, "new build" if have is None else "existing release")
    if have[0] != now[0]:
        return "%s: executable bit %s in the existing release, %s now" % (name, "set" if have[0] else "clear", "set" if now[0] else "clear")
    return "%s: bytes %s in the existing release, %s now" % (name, have[1][:10], now[1][:10])


def make_read_only(path):
    for dp, dn, fn in os.walk(path, topdown=False):
        for n in fn:
            p = os.path.join(dp, n)
            if not os.path.islink(p):
                os.chmod(p, os.stat(p).st_mode & ~(stat.S_IWUSR | stat.S_IWGRP | stat.S_IWOTH))
        os.chmod(dp, os.stat(dp).st_mode & ~(stat.S_IWUSR | stat.S_IWGRP | stat.S_IWOTH))


def make_writable(path):
    """Undo make_read_only (a test, or an owner deleting an old release, needs this before rm -r)."""
    for dp, dn, fn in os.walk(path):
        os.chmod(dp, os.stat(dp).st_mode | stat.S_IWUSR)
        for n in fn:
            p = os.path.join(dp, n)
            if not os.path.islink(p):
                os.chmod(p, os.stat(p).st_mode | stat.S_IWUSR)


def commit_of(src):
    """The short commit of the source: git's when src is in a clone and git is real (never Apple's stub), else the first 7 characters
    of .talos-commit / .talos-source.json (a release tarball has no .git)."""
    git_bin = _tg.real_git()
    root = _tg.git_dir_above(src)
    stamp = _tg.source_commit(src)[:7]
    # A repository above a stamped download (for example, a home folder) has its own unrelated commit.
    if git_bin and root and (not stamp or root in (src, os.path.dirname(src))):
        try:
            r = subprocess.run([git_bin, "-C", src, "rev-parse", "--short", "HEAD"], capture_output=True, text=True, timeout=10)
            if r.returncode == 0:
                return r.stdout.strip()
        except Exception:
            pass
    return stamp


def stage(src, tmp, version):
    """Lay the plugin folder of src's kit out in tmp (everything but the .talos-release record) and return its content hash.
    build() and ensure() both use this, so what ensure compares is exactly what build would seal."""
    copy_tree(src, tmp)
    os.makedirs(os.path.join(tmp, ".claude-plugin"), exist_ok=True)
    with open(os.path.join(tmp, ".claude-plugin", "plugin.json"), "w", encoding="utf-8") as fh:
        fh.write(dump(plugin_manifest(version)))
    os.makedirs(os.path.join(tmp, "hooks"), exist_ok=True)
    for d in ("bin", "migrations", "skills", "agents"):
        os.makedirs(os.path.join(tmp, d), exist_ok=True)
    for dp, dn, fn in os.walk(os.path.join(tmp, "bin")):
        for n in fn:
            os.chmod(os.path.join(dp, n), 0o755)
    return content_sha(tmp)


def build(src, vendor):
    src = os.path.abspath(src)
    version = read_version(src)
    releases = os.path.join(vendor, "releases")
    final_top = os.path.join(releases, version)
    os.makedirs(releases, exist_ok=True)
    tmp_top = os.path.join(releases, ".build-%d" % os.getpid())
    if os.path.exists(tmp_top):
        make_writable(tmp_top)
        shutil.rmtree(tmp_top)
    tmp = os.path.join(tmp_top, PLUGIN_DIR)
    try:
        sha = stage(src, tmp, version)
        with open(os.path.join(tmp, ".talos-release"), "w", encoding="utf-8") as fh:
            fh.write("# Written by scripts/plugin-release.py. A release is read-only and never edited in place.\n"
                     "version=%s\nkind=plugin-release\ncontent_sha256=%s\n" % (version, sha))
            c = commit_of(src)
            if c:
                fh.write("source_commit=%s\n" % c)
        if os.path.exists(final_top):
            have = ""
            try:
                for line in open(os.path.join(final_top, PLUGIN_DIR, ".talos-release"), encoding="utf-8"):
                    if line.startswith("content_sha256="):
                        have = line.strip().split("=", 1)[1]
            except OSError:
                pass
            why = ""
            if have != sha:  # said in the refusal, so a red names its cause: an unreadable record, or which files differ
                if not have:
                    why = " (the existing release's .talos-release has no content_sha256: it could not be read)"
                else:
                    try:
                        a, b = content_files(os.path.join(final_top, PLUGIN_DIR)), content_files(tmp)
                        diff = sorted(k for k in set(a) | set(b) if a.get(k) != b.get(k))
                        why = " (%d file(s) differ: %s%s; %s)" % (len(diff), ", ".join(diff[:5]), ", ..." if len(diff) > 5 else "",
                                                                 "; ".join(how_differs(k, a.get(k), b.get(k)) for k in diff[:5]))
                    except OSError as e:
                        why = " (the files could not be compared: %s)" % e
            make_writable(tmp_top)
            shutil.rmtree(tmp_top)
            if have == sha:
                make_read_only(final_top)  # sealed again: a run killed between its rename and its seal left it writable
                print("plugin-release: %s is already built (same content), nothing to do" % final_top)
                return version
            raise SystemExit("plugin-release: release %s already exists with different content. A release is immutable: "
                             "bump the kit's VERSION, or remove %s yourself.%s" % (version, final_top, why))
        # rename first, then seal: on a stock macOS APFS volume rename(2) of a directory whose own mode is read-only fails
        # with EACCES (it must rewrite the directory's '..'), so a release sealed before the move could never be put in place
        try:
            os.rename(tmp_top, final_top)
        except OSError:
            # a second build of the same version got there first: fine when what is there is a sealed copy of the same content
            if release_sha(final_top) != sha:
                raise
            make_writable(tmp_top)
            shutil.rmtree(tmp_top)
            print("plugin-release: %s is already built (same content), nothing to do" % final_top)
            return version
        make_read_only(final_top)
    except BaseException:
        if os.path.exists(tmp_top):
            make_writable(tmp_top)
            shutil.rmtree(tmp_top, ignore_errors=True)
        raise
    print("plugin-release: built %s" % os.path.join(final_top, PLUGIN_DIR))
    return version


def release_sha(top):
    """The content_sha256 a release folder records, or "" when it has none."""
    try:
        for line in open(os.path.join(top, PLUGIN_DIR, ".talos-release"), encoding="utf-8"):
            if line.startswith("content_sha256="):
                return line.strip().split("=", 1)[1]
    except OSError:
        pass
    return ""


def remove_stale_builds(releases):
    """Remove `.build-<pid>` folders under releases/ whose pid is no longer running (a build killed before its rename). A folder of a
    live pid (another ensure at work, or an unreadable-to-signal one) and this process's own are never touched."""
    try:
        names = os.listdir(releases)
    except OSError:
        return
    for n in names:
        m = re.fullmatch(r"\.build-(\d+)", n)
        if not m or int(m.group(1)) == os.getpid():
            continue
        try:
            os.kill(int(m.group(1)), 0)
            continue                      # alive
        except ProcessLookupError:
            pass
        except OSError:                   # EPERM: it exists, it is someone else's
            continue
        p = os.path.join(releases, n)
        if os.path.islink(p) or not os.path.isdir(p):
            continue
        try:
            make_writable(p)
            shutil.rmtree(p)
        except OSError:
            pass


def ensure(src, vendor, move_current=False, dry_run=False):
    """Make sure a sealed release of src's kit exists under vendor and that `current` leads somewhere. Returns one line.
    - the release is built only when it is missing (an existing one with other content is left as it is, with a note, and is no error);
    - `current` is pointed at it when `current` is missing or dangling, or when move_current is set;
    - `current` pointing at another release (an older one, or the owner's `talos-update.py rollback`) is left alone with a note.
    Nothing is written when there is nothing to do (not even a modification time), and dry_run writes nothing at all."""
    if rooted_kit():
        return MSG_ROOTED
    src = os.path.abspath(src)
    version = read_version(src)
    top = os.path.join(vendor, "releases", version)
    have = release_sha(top) if os.path.lexists(top) else None
    probe = tempfile.mkdtemp(prefix="talos-ensure-")
    try:
        want = stage(src, os.path.join(probe, PLUGIN_DIR), version)
    finally:
        shutil.rmtree(probe, ignore_errors=True)
    # kit/VERSION is rarely bumped, so a sealed release of this version with other content is the normal case after a kit change: it is left
    # exactly as it is (never overwritten, never sealed again), said in one stable line, and is no error. A blocked updater could never ship the fix.
    other = have is not None and have != want
    note = MSG_SEALED_OTHER % version
    link = os.path.join(vendor, "current")
    if os.path.lexists(link) and not os.path.islink(link):
        raise SystemExit("plugin-release: %s is not a link; move it away" % link)
    if not os.path.lexists(link) or not os.path.exists(link):
        state = "missing"
    elif os.path.realpath(link) == os.path.realpath(top):
        state = "active"
    else:
        state = "other"
    need_build = have is None
    need_activate = state in ("missing",) or (state == "other" and move_current and not other)
    if state == "active":      # the marketplace file is part of "active": a deleted or edited one is put back
        mp = os.path.join(vendor, ".claude-plugin", "marketplace.json")
        try:
            need_activate = open(mp, encoding="utf-8").read() != dump(marketplace_manifest())
        except OSError:
            need_activate = True
    stays = ""
    if state == "other" and not move_current:
        stays = os.path.basename(os.path.realpath(link))
    if other:
        if dry_run:
            return ("would activate kit release %s; " % version if need_activate else "nothing to do; ") + note
        if need_activate:
            with contextlib.redirect_stdout(io.StringIO()):
                activate(vendor, version)
        remove_stale_builds(os.path.join(vendor, "releases"))
        if need_activate:      # current moved: that is the change line (the installer reads stdout); the note goes to stderr like a rollback reason
            print(note, file=sys.stderr)
            return MSG_ACTIVATED % version
        return note
    if dry_run:
        if need_build and need_activate:
            return "would build and activate kit release %s" % version
        if need_build:
            return "would build kit release %s" % version
        if need_activate:
            return "would activate kit release %s" % version
        return MSG_ROLLBACK % (version, stays) if stays else "nothing to do"
    remove_stale_builds(os.path.join(vendor, "releases"))
    if have is not None and os.stat(top).st_mode & stat.S_IWUSR:   # a run killed between its rename and its seal left it writable
        make_read_only(top)
    if not (need_build or need_activate):
        return MSG_ROLLBACK % (version, stays) if stays else MSG_ALREADY_ACTIVE
    with contextlib.redirect_stdout(io.StringIO()):     # build() and activate() each say a line of their own; ensure says one
        if need_build:
            build(src, vendor)
        if need_activate:
            activate(vendor, version)
    if need_build and need_activate:
        return MSG_BUILT_ACTIVATED % version
    if need_build:
        if stays:      # a change line stays alone on stdout; the reason current did not move goes to stderr
            print(MSG_ROLLBACK % (version, stays), file=sys.stderr)
        return MSG_BUILT % version
    return MSG_ACTIVATED % version


def activate(vendor, version):
    top = os.path.join(vendor, "releases", version)
    if not os.path.isfile(os.path.join(top, PLUGIN_DIR, ".claude-plugin", "plugin.json")):
        raise SystemExit("plugin-release: no release %s under %s" % (version, vendor))
    mdir = os.path.join(vendor, ".claude-plugin")
    os.makedirs(mdir, exist_ok=True)
    mpath = os.path.join(mdir, "marketplace.json")
    text = dump(marketplace_manifest())
    if not os.path.exists(mpath) or open(mpath, encoding="utf-8").read() != text:
        tmpm = mpath + ".tmp.%d" % os.getpid()
        with open(tmpm, "w", encoding="utf-8") as fh:
            fh.write(text)
        os.replace(tmpm, mpath)
    link = os.path.join(vendor, "current")
    tmpl = link + ".tmp.%d" % os.getpid()
    if os.path.lexists(tmpl):
        os.remove(tmpl)
    os.symlink(os.path.join("releases", version), tmpl)      # relative: the vendor folder can be moved as a whole
    swap_link(tmpl, link)
    print("plugin-release: current -> releases/%s" % version)


def relink(vendor, target):
    """Put `current` back on `target` (what readlink said before an update moved it), in the same atomic swap activate uses; "none" removes
    the link (there was none before). Nothing else is written."""
    link = os.path.join(vendor, "current")
    if os.path.lexists(link) and not os.path.islink(link):
        raise SystemExit("plugin-release: %s is not a link; move it away" % link)
    if target == "none":
        if os.path.islink(link):
            os.unlink(link)
        return
    tmpl = link + ".tmp.%d" % os.getpid()
    if os.path.lexists(tmpl):
        os.remove(tmpl)
    os.symlink(target, tmpl)
    swap_link(tmpl, link)


def swap_link(tmp, link):
    """Make `link` point where the new link `tmp` points, in one step a reader can never see half of.
    rename(2) over a symlink is atomic everywhere but a macOS reader that looks up `current` at that instant can get EINVAL (measured
    on APFS: about a quarter of tight-loop reads fail). renamex_np with RENAME_SWAP exchanges the two names with no such moment (0
    failures in 22,000 swaps), so it is used on macOS when `current` exists and the volume supports it; otherwise rename(2)."""
    if sys.platform == "darwin" and os.path.islink(link):
        try:
            import ctypes
            libc = ctypes.CDLL(None, use_errno=True)
            if libc.renamex_np(os.fsencode(tmp), os.fsencode(link), 2) == 0:      # RENAME_SWAP: tmp now holds the OLD link
                os.unlink(tmp)
                return
        except (OSError, AttributeError):
            pass
    os.replace(tmp, link)


def bundle_bytes(plugin_dir):
    """The plugin folder as a gzip'd tar with fixed names, owners and times, so the same release always packs to the same bytes
    (and so to the same signature input). The archive's only top folder is talos-kit/."""
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w") as tar:
        for dp, dn, fn in os.walk(plugin_dir):
            dn.sort()
            for n in sorted(dn) + sorted(fn):
                p = os.path.join(dp, n)
                rel = PLUGIN_DIR + "/" + os.path.relpath(p, plugin_dir).replace(os.sep, "/")
                st = os.lstat(p)
                ti = tarfile.TarInfo(rel)
                ti.mtime, ti.uid, ti.gid, ti.uname, ti.gname = 0, 0, 0, "", ""
                if stat.S_ISDIR(st.st_mode):
                    ti.type, ti.mode = tarfile.DIRTYPE, 0o755
                    tar.addfile(ti)
                elif stat.S_ISREG(st.st_mode):
                    ti.size, ti.mode = st.st_size, 0o755 if st.st_mode & stat.S_IXUSR else 0o644
                    with open(p, "rb") as fh:
                        tar.addfile(ti, fh)
                else:
                    raise SystemExit("plugin-release: %s is not a file or folder; a release holds nothing else" % p)
    out = io.BytesIO()
    with gzip.GzipFile(fileobj=out, mode="wb", mtime=0) as gz:
        gz.write(raw.getvalue())
    return out.getvalue()


def pack(vendor, version, key, out_dir):
    """Write talos-kit-<version>.tar.gz, its ssh signature (talos-kit-<version>.tar.gz.sig, made with `ssh-keygen -Y sign -n
    talos-kit-release`) and latest.json into out_dir. latest.json names the highest version packed there."""
    plugin = os.path.join(vendor, "releases", version, PLUGIN_DIR)
    if not os.path.isfile(os.path.join(plugin, ".claude-plugin", "plugin.json")):
        raise SystemExit("plugin-release: no release %s under %s" % (version, vendor))
    os.makedirs(out_dir, exist_ok=True)
    name = "talos-kit-%s.tar.gz" % version
    path = os.path.join(out_dir, name)
    for stale in (path, path + ".sig"):
        if os.path.exists(stale):
            os.remove(stale)
    with open(path, "wb") as fh:
        fh.write(bundle_bytes(plugin))
    r = subprocess.run(["ssh-keygen", "-q", "-Y", "sign", "-f", key, "-n", SIGN_NAMESPACE, path], capture_output=True, text=True)
    if r.returncode != 0 or not os.path.exists(path + ".sig"):
        raise SystemExit("plugin-release: ssh-keygen could not sign %s: %s" % (name, (r.stderr or r.stdout).strip()))
    lp = os.path.join(out_dir, "latest.json")
    best = version
    try:
        have = json.load(open(lp)).get("version", "")
        if have and version_key(have) > version_key(version):
            best = have
    except (OSError, ValueError):
        pass
    with open(lp, "w", encoding="utf-8") as fh:
        fh.write(json.dumps({"version": best, "bundle": "talos-kit-%s.tar.gz" % best}) + "\n")
    print("plugin-release: packed and signed %s" % path)


def version_key(v):
    """Sortable form of a release version, semver-like: the numbers first (1.10.0 > 1.9.0), and a pre-release (`-rc1`, `-cli`,
    `-test`) sorts BEFORE the final release with the same numbers (1.5.0-rc1 < 1.5.0); two pre-releases compare by their text."""
    main, _, pre = v.split("+", 1)[0].partition("-")
    return ([int(x) for x in re.findall(r"\d+", main)], 0 if pre else 1, pre)


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("cmd", choices=["build", "activate", "ensure", "relink", "paths", "pack"])
    ap.add_argument("--key", help="with pack: the private key file to sign with")
    ap.add_argument("--out", help="with pack: the folder to write the signed bundle into")
    ap.add_argument("--source", default=kit_source_default())
    ap.add_argument("--vendor", default=None)
    ap.add_argument("--version")
    ap.add_argument("--target", help="with relink: where current should lead (\"none\": no link)")
    ap.add_argument("--activate", action="store_true", help="with build: point current at the new release. With ensure: also move current when it points at another "
                    "release (without it, ensure leaves an older or rolled-back current alone and says so)")
    ap.add_argument("--dry-run", action="store_true", help="with ensure: say what it would do, write nothing")
    a = ap.parse_args()
    vendor = os.path.abspath(a.vendor) if a.vendor else vendor_default()
    if a.cmd == "paths":
        print("vendor=%s\nmarketplace=%s\nmarketplace_name=%s\nplugin_key=%s\nplugin_root=%s" % (
            vendor, os.path.join(vendor, ".claude-plugin", "marketplace.json"), MARKETPLACE_NAME, PLUGIN_KEY,
            os.path.join(vendor, "current", PLUGIN_DIR)))
    elif a.cmd == "pack":
        if not (a.version and a.key and a.out):
            raise SystemExit("plugin-release: pack needs --version, --key and --out")
        pack(vendor, a.version, a.key, a.out)
    elif a.cmd == "build":
        v = build(a.source, vendor)
        if a.activate:
            activate(vendor, v)
    elif a.cmd == "relink":
        if not a.target:
            raise SystemExit("plugin-release: relink needs --target")
        relink(vendor, a.target)
    elif a.cmd == "ensure":
        try:
            print(ensure(a.source, vendor, a.activate, a.dry_run))
        except OSError as e:
            raise SystemExit("plugin-release: ensure failed: %s" % e)
    else:
        if not a.version:
            raise SystemExit("plugin-release: activate needs --version")
        activate(vendor, a.version)
    return 0


if __name__ == "__main__":
    sys.exit(main())
