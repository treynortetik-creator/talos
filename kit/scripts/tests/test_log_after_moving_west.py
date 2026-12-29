import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HOOKS = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "hooks")
NOW = 1_798_003_800                  # 2026-12-23 05:30 UTC
EAST, WEST = "EST5", "PST8"         # 00:30 on the 23rd, and 21:30 on the 22nd
AHEAD, TODAY = "2026-12-23", "2026-12-22"      # as the Mac sees them in the west

LOAD = """
import datetime, importlib.util, os, sys, time
now = float(sys.argv[2])
sys.path.insert(0, os.path.dirname(sys.argv[1]))
spec = importlib.util.spec_from_file_location("hook", sys.argv[1])
hook = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hook)
"""
DIGEST = LOAD + """
class Fixed(datetime.datetime):
    @classmethod
    def now(cls, tz=None):
        return cls.fromtimestamp(now, tz)
hook.datetime = Fixed
hook.main()
"""
CORRECTIONS = LOAD + """
time.time = lambda: now
print("\\n".join(hook.corrections()))
"""


class MovedWest(unittest.TestCase):
    def setUp(self):
        self.tmp = os.path.realpath(tempfile.mkdtemp(prefix="moved-west-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.agent = os.path.join(self.tmp, "agent")
        shutil.copytree(HOOKS, os.path.join(self.agent, "hooks"), ignore=shutil.ignore_patterns("__pycache__"))
        self.put(".talos-version", "version=1\n")
        self.env = {k: v for k, v in os.environ.items() if not k.startswith(("TALOS_", "CLAUDE", "CHRONOS_", "XDG_"))}
        self.env.update(PYTHONDONTWRITEBYTECODE="1", HOME=self.tmp, CLAUDE_PROJECT_DIR=self.agent, TALOS_APP_HOME=os.path.join(self.tmp, "app"),
                        XDG_STATE_HOME=os.path.join(self.tmp, "state"), XDG_DATA_HOME=os.path.join(self.tmp, "data"),
                        XDG_CONFIG_HOME=os.path.join(self.tmp, "config"))

    def put(self, rel, text):
        path = os.path.join(self.agent, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(text)

    def log(self, day, text):
        self.put("memory/%s.md" % day, "# log\n%s\n" % text)


    def run_py(self, code, hook, tz, given='{"source":"startup"}'):
        r = subprocess.run([sys.executable, "-c", code, os.path.join(self.agent, "hooks", hook), str(NOW)], cwd=self.agent, text=True,
                           input=given, capture_output=True, env=dict(self.env, TZ=tz), timeout=60)
        self.assertEqual((r.returncode, r.stderr), (0, ""))
        return r.stdout

    def digest(self, tz):
        return json.loads(self.run_py(DIGEST, "session-start.py", tz))["hookSpecificOutput"]["additionalContext"]

    def test_two_long_logs_share_the_room_and_keep_their_last_lines(self):
        for day, mark in ((TODAY, "END-TODAY"), (AHEAD, "END-AHEAD")):
            self.log(day, "\n".join("- row %02d %s" % (i, "x" * 150) for i in range(44)) + "\n- " + mark)
        out = self.digest(WEST)
        self.assertIn("END-TODAY", out)
        self.assertIn("END-AHEAD", out)
        self.assertIn("read memory/%s.md in full" % TODAY, out)
        self.assertIn("read memory/%s.md in full" % AHEAD, out)
        self.assertLess(out.count("x" * 150) * 150, 4000)

    def test_corrections_dated_ahead_are_carried_across_a_compaction(self):
        self.put(".learnings/LEARNINGS.md", "# LEARNINGS\n\n## %s -- keep rows whole (correction)\n**Rule (apply every time):** SECTION-MARK\n\n"
                 "## Notes\n- %s: BULLET-MARK\n- 2026-12-20: THIRD-DAY-MARK\n- 2026-12-19: TOO-OLD-MARK\n- 2026-12-24: TWO-AHEAD-MARK\n" % (AHEAD, AHEAD))
        for tz in (EAST, WEST):
            out = self.run_py(CORRECTIONS, "compaction-guard.py", tz)
            self.assertIn("SECTION-MARK", out, tz)
            self.assertIn("BULLET-MARK", out, tz)
            self.assertNotIn("TOO-OLD-MARK", out, tz)
        self.assertIn("THIRD-DAY-MARK", out)         # in the west the three days still reach back to the 20th
        self.assertNotIn("TWO-AHEAD-MARK", out)


if __name__ == "__main__":
    unittest.main()
