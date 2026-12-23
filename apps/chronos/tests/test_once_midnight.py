#!/usr/bin/env python3
"""#454: a one-shot whose catch-up window is still open after midnight is `waiting` on its scheduled date in the snapshot,
with the same run key and window end the live session is offered."""
import os
import sys
import unittest
import warnings

warnings.simplefilter("ignore", ResourceWarning)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from api_helpers import *  # noqa: E402,F401,F403


class OnceAcrossMidnight(unittest.TestCase):
    def test_snapshot_matches_the_session_offer_at_00_05(self):
        e = Env([job("night", once="2026-10-05T23:50", time="23:50", days="daily", catchup_min=60, in_session=True)], session_runner="talos")
        try:
            now = "2026-10-06T00:05"
            due, _ = api(e, ["due", "--for", "session"], now=now)
            snapshot, _ = api(e, ["snapshot"], now=now)
            row = snapshot["schedules"][0]
            self.assertEqual(due["due"][0]["ds"], "2026-10-05", due)
            self.assertEqual((row["today"], row["ds"]), ("waiting", due["due"][0]["ds"]))
            self.assertEqual(row["window_ends"], due["due"][0]["window_ends"])
        finally:
            e.cleanup()


class CreatedAfterMidnight(unittest.TestCase):
    """A job made at 00:30 for 23:30 every day starts tonight, as its preview says; last night's 23:30 was before the job existed."""

    def made(self, when, runner="headless", **cfg):
        e = Env([], **cfg)
        self.addCleanup(e.cleanup)
        self.assertTrue(apply_ok(e, create_change("nite", when=when, runner=runner), now="2026-10-06T00:30")["ok"])
        return e

    def test_the_tick_does_not_start_it_for_the_night_before(self):
        for when, key in (({"type": "daily", "time": "23:30"}, "2026-10-06"),
                          ({"type": "times", "days": "daily", "times": ["12:00", "23:30"]}, "2026-10-06T2330")):
            e = self.made(when)
            self.assertEqual(e.due("2026-10-06T00:35", TZ=NY)[1], [], when)
            self.assertEqual(api(e, ["snapshot"], now="2026-10-06T00:35")[0]["schedules"][0]["today"], "pending")
            self.assertEqual(e.due("2026-10-06T23:41", TZ=NY)[1], ["nite|" + key])
            self.assertEqual(e.due("2026-10-07T00:35", TZ=NY)[1], ["nite|" + key])        # its own first night still catches up

    def test_a_live_session_is_not_offered_it_and_cannot_claim_it(self):
        e = self.made({"type": "daily", "time": "23:30"}, runner="session", session_runner="talos")
        self.assertEqual(api(e, ["due", "--for", "session"], now="2026-10-06T00:35")[0]["due"], [])
        req = {"run_id": "r_" + "0" * 26, "ds": "2026-10-05", "runner": "session"}
        self.assertEqual(api(e, ["claim", "nite"], req, now="2026-10-06T00:35")[0], {"ok": False, "reason": "not_due"})


if __name__ == "__main__":
    unittest.main(verbosity=2)
