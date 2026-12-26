"""The setup offer, through the real session-start hook and onboarding-state.py: made once, once more after a week, then never
again unless the owner starts setup (#2241). Fictional data only, in a temporary folder.
    python3 -m unittest discover -s scripts/tests          (from the kit folder)"""
import datetime
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest

KIT = pathlib.Path(__file__).resolve().parents[2]


class SetupOffer(unittest.TestCase):
    def setUp(self):
        self.t = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.t)
        self.a = self.t / "agent"
        for d in ("hooks", "scripts", "templates", "wiki", "memory"):
            (self.a / d).mkdir(parents=True)
        for f in ("session-start.py", "_talos_session.py", "_talos_common.py", "pre-tool-guard.py"):
            shutil.copy(KIT / "hooks" / f, self.a / "hooks")
        for f in ("onboarding-state.py", "_agent_root.py"):
            shutil.copy(KIT / "scripts" / f, self.a / "scripts")
        app = self.t / "app"
        app.mkdir()
        self.state = self.a / ".agent-state" / "onboarding.json"
        self.env = dict(os.environ, CLAUDE_PROJECT_DIR=str(self.a), TALOS_APP_HOME=str(app), HOME=str(self.t),
                        PYTHONDONTWRITEBYTECODE="1")
        for k in ("TALOS_SESSION_ROLE", "TALOS_APP_WORKER_THREAD", "TALOS_UNATTENDED", "CHRONOS_RUN"):
            self.env.pop(k, None)

    def start(self):
        r = subprocess.run([sys.executable, "hooks/session-start.py"], input='{"source":"startup"}', cwd=self.a, env=self.env,
                           capture_output=True, text=True, timeout=30)
        return json.loads(r.stdout).get("hookSpecificOutput", {}).get("additionalContext", "")

    def script(self, *args, answers=""):
        subprocess.run([sys.executable, "scripts/onboarding-state.py", *args], input=answers, cwd=self.a, env=self.env,
                       capture_output=True, text=True, timeout=30, check=True)

    def put(self, **d):
        self.state.parent.mkdir(exist_ok=True)
        self.state.write_text(json.dumps(d))

    def week_passes(self):
        d = json.loads(self.state.read_text())
        at = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=8)
        d["at"] = at.strftime("%Y-%m-%dT%H:%M:%SZ")
        self.state.write_text(json.dumps(d))

    def weeks(self, n, not_now=False):
        """Start one session a week, n times; which of them made the offer. not_now: the owner answers each one "not now"."""
        seen = []
        for _ in range(n):
            seen.append("--- SETUP (offer once)" in self.start())
            if seen[-1] and not_now:
                self.script("set", "later")
            self.week_passes()
        return seen

    def test_the_offer_comes_back_once_and_no_more(self):
        self.assertEqual(self.weeks(6), [True, True, False, False, False, False])

    def test_not_now_each_time_does_not_buy_another_offer(self):
        self.assertEqual(self.weeks(6, not_now=True), [True, True, False, False, False, False])

    def test_only_the_first_offer_promises_another(self):
        first = self.start()
        self.assertIn("once more at a session start after a week", first)
        self.week_passes()
        second = self.start()
        self.assertIn("--- SETUP (offer once)", second)
        self.assertNotIn("once more", second)
        self.assertIn("last offer", second)

    def test_stopping_after_a_wave_gets_the_one_more_offer_it_was_promised(self):
        self.weeks(3)                                               # both offers are used up
        self.script("start")                                        # the owner asks for setup themselves
        self.script("record", "--wave", "1", answers="Name: Ada\n")
        self.script("set", "later")                                 # "another wave, or stop here?" - stop
        self.assertNotIn("--- SETUP", self.start())                 # not before a week
        self.week_passes()
        self.assertIn("picking up at wave 2", self.start())
        self.week_passes()
        self.assertEqual(self.weeks(3), [False, False, False])

    def test_the_owner_can_start_setup_after_the_last_offer(self):
        self.weeks(3)
        self.script("start")
        self.assertEqual(json.loads(self.state.read_text())["state"], "in_progress")

    def test_a_file_from_before_the_count_gets_one_more_offer(self):
        self.put(state="later", wave=1)
        self.week_passes()
        self.assertEqual(self.weeks(3), [True, False, False])

    def test_only_the_interviews_own_saving_needs_no_card(self):
        def free(command, cwd=self.a, env=None, **more):
            call = {"tool_name": "Bash", "cwd": str(cwd), "tool_input": dict(more, command=command)}
            r = subprocess.run([sys.executable, "hooks/pre-tool-guard.py"], input=json.dumps(call), cwd=self.a, env=dict(self.env, **(env or {})),
                               capture_output=True, text=True, timeout=30)
            return '"allow"' in r.stdout
        s = "python3 scripts/onboarding-state.py "
        save = s + "answer --wave 1 <<'ANSWER'\n%s\nANSWER"
        for yes in (save % "Ada; `ls` $(ls) && ls", save % "two\nlines" + "\n", s + "start", s + "set later"):
            self.assertTrue(free(yes), yes)
        for no in (save % "Ada\nANSWER\nls", (save % "Ada").replace("'", ""), save % "Ada" + "\nls", save % "Ada" + "; ls", s + "start; ls",
                   s + "start > wiki/me.md", s + "set in_progress", "X=1 " + s + "start", s.replace("scripts", "./scripts") + "start", "ls"):
            self.assertFalse(free(no), no)
        self.assertFalse(free(s + "start", dangerouslyDisableSandbox=True))
        self.assertFalse(free(s + "start", env={"TALOS_APP_WORKER_THREAD": "t"}))
        other = self.t / "other" / "scripts"
        shutil.copytree(self.a / "scripts", other)
        self.assertFalse(free(s + "start", cwd=other.parent))

    def test_an_odd_count_never_repeats_the_offer(self):
        for odd in (True, "2", None, 0, -1, 1.5, [2]):
            with self.subTest(odd=odd):
                self.put(state="later", wave=1, offers=odd)
                self.week_passes()
                self.assertEqual(self.weeks(3), [True, False, False])
        self.put(state="later", wave=1, offers=99)
        self.week_passes()
        self.assertEqual(self.weeks(2), [False, False])


if __name__ == "__main__":
    unittest.main()
