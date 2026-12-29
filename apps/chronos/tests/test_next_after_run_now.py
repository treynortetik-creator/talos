#!/usr/bin/env python3
"""#1607: once a date (or slot) key is ran, failed or stalled the tick will not take it, so no "next run" may name it."""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from api_helpers import Env, job, api  # noqa: E402

NOW = "2026-10-05T10:00"                                  # a Monday
TODAY, TOMORROW = "2026-10-05T17:00:00-04:00", "2026-10-06T17:00:00-04:00"


class NextAfterRunNow(unittest.TestCase):
    def env(self, j, *markers):
        e = Env([j])
        self.addCleanup(e.cleanup)
        for m in markers:
            e.touch(e.cfg["state_dir"], m)
        return e

    def snap_next(self, e, now=NOW):
        return api(e, ["snapshot"], now=now)[0]["schedules"][0]["next_run"]

    def test_a_spent_date_key_is_not_the_next_run(self):
        for kind in ("ran", "failed", "stalled"):
            with self.subTest(kind):
                e = self.env(job("digest", days="daily", time="17:00"), "%s-digest-2026-10-05" % kind)
                self.assertEqual(self.snap_next(e), TOMORROW)
                self.assertEqual(api(e, ["detail", "digest"], now=NOW)[0]["next_runs"][0], TOMORROW)

    def test_a_job_with_times_skips_only_the_spent_slot(self):
        j = job("digest", days="daily", time="12:00", times=["12:00", "17:00"])
        e = self.env(j, "ran-digest-2026-10-05T1200")
        self.assertEqual(self.snap_next(e), TODAY)
        e.touch(e.cfg["state_dir"], "ran-digest-2026-10-05T1700")
        self.assertEqual(self.snap_next(e), "2026-10-06T12:00:00-04:00")


if __name__ == "__main__":
    unittest.main()
