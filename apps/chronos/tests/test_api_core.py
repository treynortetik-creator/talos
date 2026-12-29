#!/usr/bin/env python3
"""A truncated prompt is read-only and the next fire respects clock changes."""
import os
import sys
import unittest
import warnings

warnings.simplefilter("ignore", ResourceWarning)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from api_helpers import *  # noqa: E402,F401,F403


class LongPrompt(unittest.TestCase):
    def setUp(self):
        self.e = Env([job("alpha", time="09:00")])

    def tearDown(self):
        self.e.cleanup()

    def test_detail_truncates_a_long_prompt_and_marks_it_read_only(self):
        big = "x" * (70 * 1024)
        open(os.path.join(self.e.cfg["jobs_dir"], "alpha", "prompt.md"), "w").write(big)
        out, _ = api(self.e, ["detail", "alpha"])
        self.assertTrue(out["prompt_truncated"])
        self.assertLessEqual(len(out["prompt"].encode()), 64 * 1024)
        self.assertFalse(out["schedule"]["editable"])


class Times(unittest.TestCase):
    def test_fall_back_day_offsets_and_a_0130_job_fires_once(self):
        e = Env([job("early", time="01:30", days="daily")])
        try:
            out = snap(e, now="2026-11-01T00:30", tz=NY)
            s = out["schedules"][0]
            self.assertEqual(s["next_run"], "2026-11-01T01:30:00-04:00")        # first occurrence of the repeated hour
            self.assertEqual(out["tz"], NY)
            after = snap(e, now="2026-11-01T03:00", tz=NY)["schedules"][0]
            self.assertEqual(after["next_run"], "2026-11-02T01:30:00-05:00")    # then standard time
            # due once: the repeated 01:30-01:59 hour lists it, a done-marker stops the second pass
            r, lines = e.due("2026-11-01T01:45", TZ=NY)
            self.assertEqual(lines, ["early|2026-11-01"])
            e.touch(e.cfg["state_dir"], "ran-early-2026-11-01")
            r, lines = e.due("2026-11-01T01:45", TZ=NY)
            self.assertEqual(lines, [])
        finally:
            e.cleanup()

    def test_spring_forward_gap_fires_at_the_next_valid_minute(self):
        e = Env([job("gap", time="02:30", days="daily")])
        try:
            s = snap(e, now="2026-03-08T00:10", tz=NY)["schedules"][0]
            self.assertEqual(s["next_run"], "2026-03-08T03:00:00-04:00")
        finally:
            e.cleanup()


if __name__ == "__main__":
    unittest.main(verbosity=2, warnings="ignore")
