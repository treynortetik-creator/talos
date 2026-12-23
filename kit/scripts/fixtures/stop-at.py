#!/usr/bin/env python3
"""stop-at.py: the real talos-update.py, sent a real signal at one exact point of bringing a folder along, so a test needs no timing.

    stop-at.py SCRIPT SIGNAL WHEN FUNCTION -- ARGS...

WHEN is before or after; FUNCTION is a function of talos-update.py. The signal is sent once, at the first call. The script then runs ARGS.
Python 3.9, standard library only."""
import importlib.util
import os
import signal
import sys

script, sig, when, name = sys.argv[1:5]
spec = importlib.util.spec_from_file_location("talos_update_under_test", script)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
real = getattr(mod, name)
sent = []


def stop():
    if not sent:
        sent.append(1)
        os.kill(os.getpid(), getattr(signal, "SIG" + sig))


def wrapped(*a, **k):
    if when == "before":
        stop()
    try:
        return real(*a, **k)
    finally:
        if when == "after":
            stop()


setattr(mod, name, wrapped)
sys.argv = [script] + sys.argv[6:]
rc = mod.main()
if not sent:
    sys.exit("stop-at: %s was never called" % name)
sys.exit(rc)
