#!/usr/bin/env python3
"""G2: a Mac with no Apple command line tools. /usr/bin/python3 there is a stub that opens an install dialog when RUN, and the
tick runs every 5 minutes. A fake machine: `uname` says Darwin, `xcode-select -p` fails, and the stub (named by
TALOS_TEST_SHIM_PYTHON, a test seam) leaves a mark if anything runs it. The tick, a run and the notify command must never run
it, and must use TALOS_PYTHON when it is set."""
import os
import shutil
import stat
import tempfile
import subprocess
import sys
import unittest
import warnings

warnings.simplefilter("ignore", ResourceWarning)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from api_helpers import *  # noqa: E402,F401,F403

NOTIFY = os.path.join(ROOT, "bin", "chronos-notify")
NOW = "2026-10-05T09:00"


def script(path, body):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        f.write("#!/bin/sh\n" + body)
    os.chmod(path, os.stat(path).st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)


class NoCommandLineTools(unittest.TestCase):
    def setUp(self):
        self.e = Env([])
        # the tick puts $HOME/.local/bin first on its PATH, so the fake machine lives there: under a HOME of its own, never the real one
        self.home = tempfile.mkdtemp(prefix="chronos-noclt-home-")
        self.bin = os.path.join(self.home, ".local", "bin")
        self.ran = os.path.join(self.bin, "stub-ran")
        self.used = os.path.join(self.bin, "talos-python-used")
        script(os.path.join(self.bin, "uname"), "echo Darwin\n")
        script(os.path.join(self.bin, "xcode-select"), "exit 2\n")
        self.stub = os.path.join(self.bin, "python3")
        script(self.stub, 'touch "%s"\n' % self.ran)
        self.talos = os.path.join(self.bin, "app-python3")
        script(self.talos, 'touch "%s"\nexec "%s" "$@"\n' % (self.used, sys.executable))

    def tearDown(self):
        shutil.rmtree(self.home, ignore_errors=True)
        self.e.cleanup()

    def env(self, talos=False):
        env = self.e.env(CHRONOS_NOW=NOW, TALOS_TEST_SHIM_PYTHON=self.stub, HOME=self.home)
        env.pop("TALOS_PYTHON", None)
        if talos:
            env["TALOS_PYTHON"] = self.talos
        return env

    def test_tick_never_runs_the_stub_without_talos_python(self):
        r = subprocess.run(["bash", TICK], env=self.env(), capture_output=True, text=True, timeout=120)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertFalse(os.path.exists(self.ran), "the tick ran the stub python3")

    def test_tick_uses_talos_python(self):
        r = subprocess.run(["bash", TICK], env=self.env(talos=True), capture_output=True, text=True, timeout=120)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertTrue(os.path.exists(self.used), "the tick did not use TALOS_PYTHON")
        self.assertFalse(os.path.exists(self.ran), "the tick ran the stub python3")

    def test_notify_never_runs_the_stub(self):
        r = subprocess.run(["bash", NOTIFY, "hello"], env=self.env(), capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertFalse(os.path.exists(self.ran), "chronos-notify ran the stub python3")

    def test_notify_uses_talos_python(self):
        subprocess.run(["bash", NOTIFY, "hello"], env=self.env(talos=True), capture_output=True, text=True, timeout=60)
        self.assertTrue(os.path.exists(self.used))
        self.assertFalse(os.path.exists(self.ran))

    def test_with_the_tools_installed_the_stub_path_is_real(self):
        script(os.path.join(self.bin, "xcode-select"), "exit 0\n")
        script(self.stub, 'touch "%s"\nexec "%s" "$@"\n' % (self.ran, sys.executable))
        r = subprocess.run(["bash", TICK], env=self.env(), capture_output=True, text=True, timeout=120)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertTrue(os.path.exists(self.ran))


class JobsKeepTheAppsPythonFirst(unittest.TestCase):
    """The tick and a run reset PATH; the app's python must still be the first `python3` a job's own command finds."""

    D = "2026-10-05"

    def test_a_command_job_finds_the_apps_python_not_the_stub(self):
        home = tempfile.mkdtemp(prefix="chronos-noclt-home-")
        self.addCleanup(shutil.rmtree, home, True)
        bin_ = os.path.join(home, ".local", "bin")        # first on the tick's reset PATH: where a stub would win
        out = os.path.join(home, "found.txt")
        script(os.path.join(bin_, "python3"), "exit 1\n")
        app = os.path.join(home, "app", "python", "bin")
        script(os.path.join(app, "python3"), 'exec "%s" "$@"\n' % sys.executable)
        git = os.path.join(home, "app", "python", "agent-bin", "git")
        script(git, "exit 127\n")
        python = os.path.join(os.path.dirname(git), "python3")          # the app's stand-in: a real python of the person's gets the call
        script(python, "exit 1\n")
        env_sh = os.path.join(os.path.dirname(git), "env.sh")
        script(env_sh, "")
        e = Env([job("cmd", kind="command", command='command -v python3 git > "%s"; echo "$CLAUDE_ENV_FILE" >> "%s"' % (out, out))])
        self.addCleanup(e.cleanup)
        os.remove(os.path.join(e.cfg["jobs_dir"], "cmd", "prompt.md"))
        env = e.env(CHRONOS_NOW=self.D + "T09:30", HOME=home, TALOS_PYTHON=os.path.join(app, "python3"))
        subprocess.run(["bash", TICK], env=env, capture_output=True, text=True, timeout=120)
        st = e.cfg["state_dir"]
        self.assertTrue(e.wait_for(lambda: os.path.exists(os.path.join(st, "ran-cmd-" + self.D)) and not os.path.isdir(os.path.join(st, "claim-cmd-" + self.D)), 30), "run did not finish")
        self.assertEqual(open(out).read().split(), [python, git, env_sh])

    def test_scrubbed_env_keeps_talos_python(self):
        os.environ["TALOS_PYTHON"] = "/x/python/bin/python3"
        self.addCleanup(os.environ.pop, "TALOS_PYTHON", None)
        self.assertEqual(C.scrubbed_env({}).get("TALOS_PYTHON"), "/x/python/bin/python3")

    def test_scrubbed_env_leaves_out_what_replaces_the_plan(self):
        for k in C.BILLING_ENV:
            os.environ[k] = "made-up"
            self.addCleanup(os.environ.pop, k, None)
        kept = C.scrubbed_env({"env_pass": ["AWS_*", "ANTHROPIC_BASE_URL"]})
        self.assertEqual([k for k in C.BILLING_ENV if k in kept], ["ANTHROPIC_BASE_URL"])


if __name__ == "__main__":
    unittest.main()
