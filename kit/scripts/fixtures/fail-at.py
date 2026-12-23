#!/usr/bin/env python3
"""fail-at.py: the real talos-update.py, with one write that fails the way a full disk does, so a test needs no full disk.

    fail-at.py SCRIPT WHAT -- ARGS...

WHAT is one or more of these, joined by commas: write_settings (the first call fails), undo_marker (the write of .talos-version by the undo of a catch-up fails), full_from_swap (every write fails from the swap of an update on), or drop_release:VERSION
(that installed release is deleted just before the migrations of a catch-up run). Python 3.9, standard library only."""
import builtins
import errno
import importlib.util
import os
import shutil
import subprocess
import sys

script, what_all = sys.argv[1:3]
spec = importlib.util.spec_from_file_location("talos_update_under_test", script)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)


def full(*a, **k):
    raise OSError(errno.ENOSPC, "No space left on device")


def drop_release(version):
    real_run = mod.run_migrations

    def run(agent, vendor, fd, new_rel):
        d = os.path.join(vendor, "releases", version)
        subprocess.run(["chmod", "-R", "u+w", d], check=False)
        shutil.rmtree(d)
        return real_run(agent, vendor, fd, new_rel)
    mod.run_migrations = run


def fail_undo_marker():
    real_load = mod.load_script

    def load(path, name, *a, **k):
        m = real_load(path, name, *a, **k)
        if name == "talos_migrate_undo":
            m.write_marker = full
        return m
    mod.load_script = load


def full_from_swap():
    """From the swap of an update on, every write fails (the disk stays full), the journal having been saved before."""
    state = {"full": False}
    real_open, real_replace, real_rename, real_symlink = open, os.replace, os.rename, os.symlink

    def guard():
        if state["full"]:
            full()

    def opener(path, mode="r", *a, **k):
        if isinstance(mode, str) and any(c in mode for c in "wax+"):
            guard()
        return real_open(path, mode, *a, **k)

    def wrap(real):
        def f(*a, **k):
            guard()
            return real(*a, **k)
        return f
    builtins.open, os.replace, os.rename, os.symlink = opener, wrap(real_replace), wrap(real_rename), wrap(real_symlink)
    real_activate = mod.PR.activate

    def activate(*a, **k):
        state["full"] = True
        return real_activate(*a, **k)
    mod.PR.activate = activate


for what in what_all.split(","):
    if what == "write_settings":
        mod.write_settings = full
    elif what == "undo_marker":
        fail_undo_marker()
    elif what == "full_from_swap":
        full_from_swap()
    elif what.startswith("drop_release:"):
        drop_release(what.split(":", 1)[1])
    else:
        sys.exit("fail-at: unknown WHAT %s" % what)
sys.argv = [script] + sys.argv[4:]
sys.exit(mod.main())
