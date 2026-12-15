#!/usr/bin/env python3
"""#452: during the repeated hour at fall back, the next run is a future instant, never an earlier one that only reads later."""
import os
import sys
import unittest
from datetime import datetime

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from api_helpers import Env, job, api  # noqa: E402


class FallBackNext(unittest.TestCase):
    def snap(self, j, now):
        e = Env([j])
        try:
            s, _ = api(e, ["snapshot"], now=now, tz="America/New_York")
            return s
        finally:
            e.cleanup()

    def test_second_pass_skips_first_occurrence(self):
        s = self.snap(job("sunday", days="sun", time="01:45"), "2026-11-01T01:10:00-05:00")
        as_of = datetime.fromisoformat(s["as_of"])
        nxt = datetime.fromisoformat(s["schedules"][0]["next_run"])
        self.assertGreater(nxt, as_of, (nxt.isoformat(), as_of.isoformat()))

    def test_first_pass_still_finds_first_occurrence(self):
        s = self.snap(job("sunday", days="sun", time="01:45"), "2026-11-01T01:10:00-04:00")
        self.assertEqual(s["schedules"][0]["next_run"], "2026-11-01T01:45:00-04:00")


if __name__ == "__main__":
    unittest.main()
