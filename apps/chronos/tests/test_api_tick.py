#!/usr/bin/env python3
"""Session-only jobs, launch stalls, waiting notices and test-only overrides."""
import os
import sys
import time
import unittest
import warnings

warnings.simplefilter("ignore", ResourceWarning)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from api_helpers import *  # noqa: E402,F401,F403

D = "2026-10-05"
NOW = D + "T09:30"


class TickHonoursHeadlessFalse(unittest.TestCase):
    def test_due_never_lists_a_session_only_job_and_the_tick_never_spawns_it(self):
        e = Env([job("sess", in_session=True, headless=False, time="08:30"), job("hl", time="08:30")])
        try:
            r, lines = e.due(NOW)
            self.assertEqual([l.split("|")[0] for l in lines], ["hl"])
            e.run(["/bin/bash", TICK], CHRONOS_NOW=NOW)
            self.assertTrue(e.wait_for(lambda: os.path.exists(os.path.join(e.cfg["state_dir"], "ran-hl-" + D))))
            self.assertFalse([n for n in os.listdir(e.cfg["state_dir"]) if "sess" in n])
        finally:
            e.cleanup()


class HeldClaim(unittest.TestCase):
    """The claim a stall keeps: owner file gone, sticky bit set, dated at the moment it ends."""

    def setUp(self):
        self.e = Env([job("alpha", time=None, times=["09:00", "09:20"])])
        self.p = lambda *a: os.path.join(self.e.cfg["state_dir"], *a)
        self.cp = self.p("claim-alpha-" + D + "T0900")
        os.makedirs(self.cp)
        os.chmod(self.cp, 0o1700)
        os.utime(self.cp, (time.time() + 3600,) * 2)

    def tearDown(self):
        self.e.cleanup()

    def test_it_holds_back_a_later_slot_only_until_its_hour_ends_though_nobody_claims_its_key_again(self):
        at = D + "T09:30"
        self.assertEqual(self.e.due(at)[1], [])
        self.assertEqual([n for _i, n in C.busy_claims(self.e.cfg)], [os.path.basename(self.cp)])
        os.utime(self.cp, (time.time() - 1,) * 2)
        self.assertEqual(C.busy_claims(self.e.cfg), [])
        self.assertEqual([l.split("|")[:2] for l in self.e.due(at)[1]], [["alpha", D + "T0920"]])
        self.assertTrue(os.path.isdir(self.cp), "due is a read")
        r = self.e.run([sys.executable, CLI, "claim", "alpha", D + "T0920"], CHRONOS_NOW=at)
        self.assertIn("CLAIMED", r.stdout, r.stdout + r.stderr)
        self.assertFalse(os.path.isdir(self.cp))


class SessionWaitNotify(unittest.TestCase):
    def test_only_a_stale_session_gets_one_notice_for_the_waiting_job(self):
        e = Env([job("morning", time="07:30", in_session=True, headless=False)], session_runner="talos")
        self.addCleanup(e.cleanup)

        def notices(at):
            r = e.run([sys.executable, CLI, "runlog", "wait-notify"], CHRONOS_NOW=D + "T" + at, TZ=NY)
            self.assertEqual(r.returncode, 0, r.stderr)
            return [line.split("|")[:2] for line in r.stdout.splitlines()]

        self.assertEqual(notices("07:45"), [])
        api(e, ["session-beat"], now=D + "T08:04")
        self.assertEqual(notices("08:05"), [])
        self.assertEqual(notices("08:10"), [["morning", D]])
        self.assertEqual(notices("08:15"), [])


class TestSeamsNeedTestMode(unittest.TestCase):
    def test_the_launchctl_seam_is_empty_without_test_mode_and_set_with_it(self):
        from unittest.mock import patch
        with patch.dict(os.environ, {"CHRONOS_LAUNCHCTL": "/tmp/x"}, clear=True):
            self.assertFalse(C.test_seam("CHRONOS_LAUNCHCTL"))
            os.environ["CHRONOS_TEST_MODE"] = "1"
            self.assertEqual(C.test_seam("CHRONOS_LAUNCHCTL"), "/tmp/x")


if __name__ == "__main__":
    unittest.main()
