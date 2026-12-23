"""#2204: the agent writes just after midnight, then the Mac moves west to where it is still the day before. The newest daily log and the
newest corrections now carry tomorrow's date; both must still reach the agent. The clock is fixed: one instant, read in two time zones.

    python3 -m unittest discover -s scripts/tests          (from the kit folder)
"""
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
AHEAD, TODAY, BEFORE = "2026-12-23", "2026-12-22", "2026-12-21"      # as the Mac sees them in the west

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
SWEEP = LOAD + """
import json
out = []
for case in json.load(sys.stdin):
    logs = [(day, "--- DAILY LOG (%s) ---\\n" % day, body) for day, body in case["logs"]]
    out.append([[room, hook.show_logs(logs, room)] for room in case["rooms"]])
sys.stdout.write(json.dumps(out))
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

    def lines(self, size, mark, fill="x"):
        """A log body of about `size` characters in 100-character lines, with `mark` as its last line."""
        return "\n".join("- " + fill * 97 for _ in range(size // 100)) + "\n- " + mark

    def run_py(self, code, hook, tz, given='{"source":"startup"}'):
        r = subprocess.run([sys.executable, "-c", code, os.path.join(self.agent, "hooks", hook), str(NOW)], cwd=self.agent, text=True,
                           input=given, capture_output=True, env=dict(self.env, TZ=tz), timeout=60)
        self.assertEqual((r.returncode, r.stderr), (0, ""))
        return r.stdout

    def digest(self, tz):
        return json.loads(self.run_py(DIGEST, "session-start.py", tz))["hookSpecificOutput"]["additionalContext"]

    def test_control_before_the_move(self):
        self.log(TODAY, "- OLDER-LINE")
        self.log(AHEAD, "- NEWEST-LINE")
        out = self.digest(EAST)
        self.assertIn("--- DAILY LOG (TODAY) ---\n# log\n- NEWEST-LINE", out)
        self.assertNotIn("OLDER-LINE", out)

    def test_the_newest_log_is_shown_after_the_move(self):
        self.log(TODAY, "- OLDER-LINE")
        self.log(AHEAD, "- NEWEST-LINE")
        out = self.digest(WEST)
        self.assertIn("NEWEST-LINE", out)
        self.assertIn("--- DAILY LOG (%s, " % AHEAD, out)

    def test_todays_log_is_not_hidden_by_the_later_one(self):
        # after landing the agent goes on writing under the date the Mac has now, so either file can hold the last line
        self.log(TODAY, "- AFTER-LANDING-LINE")
        self.log(AHEAD, "- NEWEST-LINE")
        out = self.digest(WEST)
        self.assertIn("--- DAILY LOG (TODAY) ---\n# log\n- AFTER-LANDING-LINE", out)

    def test_only_the_later_log_exists(self):
        self.log(AHEAD, "- NEWEST-LINE")
        out = self.digest(WEST)
        self.assertIn("NEWEST-LINE", out)
        self.assertNotIn("(TODAY)", out)

    def test_an_earlier_log_still_shows_when_today_has_none(self):
        self.log(BEFORE, "- EARLIER-LINE")
        self.log(AHEAD, "- NEWEST-LINE")
        out = self.digest(WEST)
        self.assertIn("--- DAILY LOG (%s (most recent)) ---" % BEFORE, out)
        self.assertIn("EARLIER-LINE", out)
        self.assertIn("NEWEST-LINE", out)

    def test_a_log_two_days_ahead_is_not_shown(self):
        self.log("2026-12-24", "- PLANNED-LINE")
        self.log(TODAY, "- OLDER-LINE")
        out = self.digest(WEST)
        self.assertIn("OLDER-LINE", out)
        self.assertNotIn("PLANNED-LINE", out)

    def test_two_long_logs_share_the_room_and_keep_their_last_lines(self):
        for day, mark in ((TODAY, "END-TODAY"), (AHEAD, "END-AHEAD")):
            self.log(day, "\n".join("- row %02d %s" % (i, "x" * 150) for i in range(44)) + "\n- " + mark)
        out = self.digest(WEST)
        self.assertIn("END-TODAY", out)
        self.assertIn("END-AHEAD", out)
        self.assertIn("read memory/%s.md in full" % TODAY, out)
        self.assertIn("read memory/%s.md in full" % AHEAD, out)
        self.assertLess(out.count("x" * 150) * 150, 4000)

    def test_a_short_later_log_leaves_its_room_to_todays(self):
        self.log(TODAY, "- FIRST-LINE\n" + "\n".join("- row %02d %s" % (i, "x" * 80) for i in range(40)))      # about 3,600 characters
        self.log(AHEAD, "- NEWEST-LINE")
        out = self.digest(WEST)
        self.assertIn("NEWEST-LINE", out)
        self.assertIn("FIRST-LINE", out)

    def test_the_last_lines_stay_when_the_digest_is_full(self):
        # STATE and HANDOFF go first; what they leave is shared, and each log loses its oldest lines, never its newest
        self.put("memory/STATE.md", "# STATE\n\n## FUSES\n" + "s" * 2780)
        self.put("memory/HANDOFF.md", "# HANDOFF\n" + "h" * 1890)
        cases = [(1800, 1800), (1000, 3000), (3000, 1000), (4400, 4400), (100, 4400), (4400, 100), (4000, None), (None, 4000)]
        for fill in ("x", "\U0001f600", "="):
            for today, ahead in cases:
                with self.subTest(fill=fill, today=today, ahead=ahead):
                    for day, size, mark in ((TODAY, today, "END-TODAY"), (AHEAD, ahead, "END-AHEAD")):
                        if size is None:
                            path = os.path.join(self.agent, "memory", day + ".md")
                            if os.path.exists(path):
                                os.remove(path)
                        else:
                            self.log(day, self.lines(size, mark, fill))
                    out = self.digest(WEST)
                    self.assertLessEqual(len(out.encode("utf-16-le")) // 2, 9500)
                    self.assertEqual("END-TODAY" in out, today is not None)
                    self.assertEqual("END-AHEAD" in out, ahead is not None)
                    self.assertIn("s" * 2780, out)
                    self.assertIn("h" * 1890, out)
                    self.assertNotIn("(cut here:", out)

    def test_the_logs_at_every_size_of_room(self):
        rooms = list(range(-5, 1200)) + list(range(1200, 9500, 97))
        sizes = [(a, b) for a in (0, 100, 600, 2500, 4400) for b in (0, 100, 600, 2500, 4400)]
        cases = [{"rooms": rooms, "logs": [(AHEAD, self.lines(a, "END-AHEAD", f)), (TODAY, self.lines(b, "END-TODAY", f))]}
                 for a, b in sizes for f in ("x", "\U0001f600")]
        cases += [{"rooms": rooms, "logs": [(TODAY, self.lines(b, "END-TODAY"))]} for b in (0, 100, 600, 2500, 4400)]
        for case, shown in zip(cases, json.loads(self.run_py(SWEEP, "session-start.py", WEST, json.dumps(cases)))):
            both = len(case["logs"]) == 2
            for room, text in shown:
                self.assertLessEqual(len(text.encode("utf-16-le")) // 2, max(room, 0))
                today = case["logs"][-1][1]
                if room >= min(200, len("--- DAILY LOG (%s) ---\n" % TODAY) + len(today.encode("utf-16-le")) // 2):
                    self.assertIn("END-TODAY", text, room)
                if both and room >= 260:                          # the later log is shown to its end, or named as left out
                    self.assertTrue("END-AHEAD" in text or "no room for memory/%s.md" % AHEAD in text, (room, text))
                if both and room >= 400:
                    self.assertIn("END-AHEAD", text, room)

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
