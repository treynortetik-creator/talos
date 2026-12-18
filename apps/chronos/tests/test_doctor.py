#!/usr/bin/env python3
"""`chronos doctor`: a read-only, plain-words check (tick loaded, last tick, paused, stuck run, next step). Exit 0 healthy, 1 not.
launchctl and systemctl are stand-in scripts (CHRONOS_TEST_MODE=1 seams), so this runs on Linux too."""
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
        if loaded == "nobus":
            # the real text and exit code of `systemctl --user is-active` with no user bus: nothing on stdout, one line on stderr, exit 1
            body = 'echo "Failed to connect to user scope bus via local transport: No such file or directory" >&2; exit 1'
        else:
            body = 'echo active; exit 0' if loaded else 'echo inactive; exit 3'
        with open(self.stub, "w") as f:
            f.write('#!/bin/bash\necho "$*" >> "%s"\n%s\n' % (self.calls, body))
        os.chmod(self.stub, 0o755)

    def beat(self, stamp):
        with open(self.e.cfg["beat_file"], "w") as f:
            f.write(stamp + "\n")

    def doctor(self, kind, loaded=True, **extra):
        self.stand_in(loaded)
        env = self.e.env(CHRONOS_NOW=NOW, TZ="America/New_York", CHRONOS_TEST_PLATFORM=kind, CHRONOS_LAUNCHCTL=self.stub, CHRONOS_SYSTEMCTL=self.stub, **extra)
        r = subprocess.run([sys.executable, CLI, "doctor"], env=env, capture_output=True, text=True, timeout=60)
        return r

    def test_healthy_on_both_platforms_exits_0(self):
        for kind in ("mac", "linux"):
            self.beat("2026-10-05T08:58:00-04:00")
            r = self.doctor(kind)
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
            self.assertIn("Tick: loaded", r.stdout)
            self.assertIn("Last tick: 2 minutes ago", r.stdout)
            self.assertIn("Paused: no", r.stdout)
            self.assertIn("All good", r.stdout)

    def test_it_asks_the_right_tool_and_changes_nothing(self):
        self.beat("2026-10-05T08:58:00-04:00")
        self.doctor("mac")
        self.doctor("linux")
        calls = open(self.calls).read().splitlines()
        self.assertTrue(calls[0].startswith("print gui/") and calls[0].endswith("/io.github.chronos.tick"), calls)
        self.assertEqual(calls[1], "--user is-active chronos-tick.timer")
        self.assertEqual(len(calls), 2)

    def test_unloaded_tick_says_so_and_gives_one_step(self):
        self.beat("2026-10-05T08:58:00-04:00")
        r = self.doctor("mac", loaded=False)
        self.assertEqual(r.returncode, 1)
        self.assertIn("Tick: NOT loaded", r.stdout)
        self.assertEqual(r.stdout.count("Next step:"), 1)
        r = self.doctor("linux", loaded=False)
        self.assertIn("systemctl --user enable --now chronos-tick.timer", r.stdout)

    def test_the_unloaded_line_is_whole_on_both_platforms(self):
        self.beat("2026-10-05T08:58:00-04:00")
        self.assertIn("Tick: NOT loaded. Launchd does not list it, so nothing starts on its own.\n", self.doctor("mac", loaded=False).stdout)
        self.assertIn("Tick: NOT loaded. The systemd timer does not list it, so nothing starts on its own.\n", self.doctor("linux", loaded=False).stdout)

    def test_no_systemd_user_session_is_said_plainly_and_is_not_NOT_loaded(self):
        self.beat("2026-10-05T08:58:00-04:00")
        r = self.doctor("linux", loaded="nobus")
        self.assertEqual(r.returncode, 1)
        self.assertEqual(r.stdout.splitlines()[0], "Tick: there is no systemd user session here, so the timer cannot run.")
        self.assertNotIn("NOT loaded", r.stdout)
        self.assertEqual(r.stdout.count("Next step:"), 1)
        step = r.stdout.splitlines()[-1]
        self.assertIn("/etc/wsl.conf", step)
        self.assertIn("systemd=true", step)
        self.assertIn("loginctl enable-linger", step)
        self.assertNotIn("enable --now", r.stdout)

    def test_no_session_with_no_beat_does_not_say_wait_five_minutes(self):
        r = self.doctor("linux", loaded="nobus")
        self.assertEqual(r.returncode, 1)
        self.assertNotIn("Wait five minutes", r.stdout)
        self.assertIn("/etc/wsl.conf", r.stdout.splitlines()[-1])

    def test_a_stale_tick_gets_the_restart_step_per_platform(self):
        self.beat("2026-10-05T08:00:00-04:00")
        r = self.doctor("mac")
        self.assertEqual(r.returncode, 1)
        self.assertIn("Last tick: 60 minutes ago", r.stdout)
        self.assertIn("launchctl kickstart -k gui/$(id -u)/io.github.chronos.tick", r.stdout)
        self.assertIn("systemctl --user start --no-block chronos-tick.service", self.doctor("linux").stdout)

    def test_never_ticked(self):
        r = self.doctor("linux")
        self.assertEqual(r.returncode, 1)
        self.assertIn("Last tick: never", r.stdout)

    def test_paused(self):
        self.beat("2026-10-05T08:58:00-04:00")
        open(self.e.cfg["pause_all"], "w").close()
        r = self.doctor("linux")
        self.assertEqual(r.returncode, 1)
        self.assertIn("Paused: yes", r.stdout)
        self.assertIn("Resume", r.stdout)

    def test_a_stuck_run_names_job_pid_and_age(self):
        self.beat("2026-10-05T08:58:00-04:00")
        st = self.e.cfg["state_dir"]
        os.makedirs(os.path.join(st, "claim-bg-2026-10-05"))
        with open(os.path.join(st, "claim-bg-2026-10-05.owner.json"), "w") as fh:
            json.dump({"run_id": RID, "ds": "2026-10-05", "runner": "headless", "claimed_at": "2026-10-05T07:30:00-04:00", "pid": 4242}, fh)
        r = self.doctor("linux")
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
        r = self.doctor("linux")
        self.assertNotIn("Traceback", r.stderr)
        self.assertEqual(r.returncode, 0)

    def test_a_boolean_pid_is_not_a_pid(self):
        self.beat("2026-10-05T08:58:00-04:00")
        self._owner(claimed_at="2026-10-05T07:30:00-04:00", pid=True)
        r = self.doctor("linux")
        self.assertIn("pid unknown", r.stdout)
        self.assertNotIn("pid True", r.stdout)

    def test_the_never_step_does_not_name_a_bare_chronos(self):
        r = self.doctor("linux")
        self.assertNotIn("chronos doctor", r.stdout)


if __name__ == "__main__":
    unittest.main(verbosity=1)
