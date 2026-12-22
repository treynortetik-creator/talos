#!/usr/bin/env python3
"""`chronos doctor`: a read-only, plain-words check (tick loaded, last tick, paused, stuck run, next step). Exit 0 healthy, 1 not.
launchctl is a stand-in script (a CHRONOS_TEST_MODE=1 seam), so this runs on Linux too."""
import json
import os
import subprocess
import sys
import unittest
import warnings

warnings.simplefilter("ignore", ResourceWarning)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from api_helpers import *  # noqa: E402,F401,F403

NOW = "2026-10-05T09:00:00-04:00"
RID = "r_01J00000000000000000000000"


class Doctor(unittest.TestCase):
    def setUp(self):
        self.e = Env([job("bg", time="07:30")])
        self.addCleanup(self.e.cleanup)
        self.stub = os.path.join(self.e.tmp, "stub.sh")
        self.calls = os.path.join(self.e.tmp, "calls.log")

    def stand_in(self, loaded):
        body = 'echo active; exit 0' if loaded else 'echo inactive; exit 3'
        with open(self.stub, "w") as f:
            f.write('#!/bin/bash\necho "$*" >> "%s"\n%s\n' % (self.calls, body))
        os.chmod(self.stub, 0o755)

    def beat(self, stamp):
        with open(self.e.cfg["beat_file"], "w") as f:
            f.write(stamp + "\n")

    def doctor(self, loaded=True, **extra):
        self.stand_in(loaded)
        env = self.e.env(CHRONOS_NOW=NOW, TZ="America/New_York", CHRONOS_LAUNCHCTL=self.stub, **extra)
        r = subprocess.run([sys.executable, CLI, "doctor"], env=env, capture_output=True, text=True, timeout=60)
        return r

    def test_healthy_exits_0(self):
        self.beat("2026-10-05T08:58:00-04:00")
        r = self.doctor()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("Tick: loaded", r.stdout)
        self.assertIn("Last tick: 2 minutes ago", r.stdout)
        self.assertIn("Paused: no", r.stdout)
        self.assertIn("All good", r.stdout)

    def test_it_asks_launchd_and_changes_nothing(self):
        self.beat("2026-10-05T08:58:00-04:00")
        self.doctor()
        calls = open(self.calls).read().splitlines()
        self.assertTrue(calls[0].startswith("print gui/") and calls[0].endswith("/io.github.chronos.tick"), calls)
        self.assertEqual(len(calls), 1)

    def test_unloaded_tick_says_so_and_gives_one_step(self):
        self.beat("2026-10-05T08:58:00-04:00")
        r = self.doctor(loaded=False)
        self.assertEqual(r.returncode, 1)
        self.assertIn("Tick: NOT loaded", r.stdout)
        self.assertEqual(r.stdout.count("Next step:"), 1)

    def test_the_unloaded_line_is_whole(self):
        self.beat("2026-10-05T08:58:00-04:00")
        self.assertIn("Tick: NOT loaded. Launchd does not list it, so nothing starts on its own.\n", self.doctor(loaded=False).stdout)

    def test_a_stale_tick_gets_the_restart_step(self):
        self.beat("2026-10-05T08:00:00-04:00")
        r = self.doctor()
        self.assertEqual(r.returncode, 1)
        self.assertIn("Last tick: 60 minutes ago", r.stdout)
        self.assertIn("launchctl kickstart -k gui/$(id -u)/io.github.chronos.tick", r.stdout)

    def test_never_ticked(self):
        r = self.doctor()
        self.assertEqual(r.returncode, 1)
        self.assertIn("Last tick: never", r.stdout)

    def test_paused(self):
        self.beat("2026-10-05T08:58:00-04:00")
        open(self.e.cfg["pause_all"], "w").close()
        r = self.doctor()
        self.assertEqual(r.returncode, 1)
        self.assertIn("Paused: yes", r.stdout)
        self.assertIn("Resume", r.stdout)

    def test_a_stuck_run_names_job_pid_and_age(self):
        self.beat("2026-10-05T08:58:00-04:00")
        st = self.e.cfg["state_dir"]
        os.makedirs(os.path.join(st, "claim-bg-2026-10-05"))
        with open(os.path.join(st, "claim-bg-2026-10-05.owner.json"), "w") as fh:
            json.dump({"run_id": RID, "ds": "2026-10-05", "runner": "headless", "claimed_at": "2026-10-05T07:30:00-04:00", "pid": 4242}, fh)
        r = self.doctor()
        self.assertEqual(r.returncode, 1)
        self.assertIn("Stuck run: bg, pid 4242, running for 1.5 hours", r.stdout)
        self.assertIn("Next step:", r.stdout)

    def _owner(self, **fields):
        st = self.e.cfg["state_dir"]
        os.makedirs(os.path.join(st, "claim-bg-2026-10-05"))
        with open(os.path.join(st, "claim-bg-2026-10-05.owner.json"), "w") as fh:
            json.dump(dict({"run_id": RID, "ds": "2026-10-05", "runner": "headless"}, **fields), fh)

    def test_an_owner_file_with_a_non_text_claimed_at_does_not_crash_it(self):
        self.beat("2026-10-05T08:58:00-04:00")
        self._owner(claimed_at=123, pid=4242)
        r = self.doctor()
        self.assertNotIn("Traceback", r.stderr)
        self.assertEqual(r.returncode, 0)

    def test_a_boolean_pid_is_not_a_pid(self):
        self.beat("2026-10-05T08:58:00-04:00")
        self._owner(claimed_at="2026-10-05T07:30:00-04:00", pid=True)
        r = self.doctor()
        self.assertIn("pid unknown", r.stdout)
        self.assertNotIn("pid True", r.stdout)

    def test_the_never_step_does_not_name_a_bare_chronos(self):
        r = self.doctor()
        self.assertNotIn("chronos doctor", r.stdout)


if __name__ == "__main__":
    unittest.main(verbosity=1)
