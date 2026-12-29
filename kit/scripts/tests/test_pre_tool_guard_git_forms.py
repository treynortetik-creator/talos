#!/usr/bin/env python3
"""The pre-tool guard's git and rm rules on the forms agents write every day: `git -C <folder> ...`, flags apart or after another
argument; and an ordinary push followed by another command that has a -f of its own. The real hook, fed the JSON Claude Code writes.
Run: python3 kit/scripts/tests/test_pre_tool_guard_git_forms.py"""
import json
import os

import shutil
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor

HOOK = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "hooks", "pre-tool-guard.py")


class GitForms(unittest.TestCase):
    def setUp(self):
        self.box = tempfile.mkdtemp(prefix="ptg-")
        self.addCleanup(shutil.rmtree, self.box, True)

    def verdict(self, command, unattended=False, **kw):
        env = {"PATH": os.environ["PATH"], "HOME": self.box, "PYTHONDONTWRITEBYTECODE": "1"}
        if unattended:
            env["CHRONOS_RUN"] = "1"
        call = {"tool_name": "Bash", "tool_input": {"command": command}, "cwd": self.box}
        return subprocess.run([sys.executable, HOOK], input=json.dumps(call), text=True, capture_output=True, env=env, timeout=120, **kw).returncode

    def check(self, want, commands, **kw):
        with ThreadPoolExecutor(4) as pool:                       # each verdict is its own process
            got = dict(zip(commands, pool.map(lambda c: self.verdict(c, **kw), commands)))
        self.assertEqual({c: v for c, v in got.items() if v != want}, {})
    def test_destructive_commands(self):
        self.check(2, ["git -C 'my repo' reset --hard", "git clean -d -f", "git add -- .",
                       "git push origin x $(echo --force)", "git push --{force,quiet}",
                       "git status; git -C repo add -A", "git add $(git reset --hard)",
                       "bash -c 'cd x && git reset --hard'>/dev/null 2>&1 || echo 'failed'",
                       "rm -f -r d"])

    def test_scheduled_push(self):
        self.check(2, ["git -C r push ${F:+-f}"], unattended=True)
        self.check(0, ["git push origin feat\nrm -f /tmp/build.lock"], unattended=True)

    def test_normal_work(self):
        self.check(0, ["git -C repo add wiki/me.md .learnings", "git push origin ${BRANCH}",
                       "git reset -- --hard", "git clean -n"])


if __name__ == "__main__":
    unittest.main()
