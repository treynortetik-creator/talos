#!/usr/bin/env python3
"""Pausing a job suppresses missed-run alerts for it alone."""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from api_helpers import Env, api, job  # noqa: E402

MON_0700 = "2026-10-05T07:00"


class PausedInTheList(unittest.TestCase):
    def setUp(self):
        self.e = Env([job("alpha", time="09:00"), job("beta", time="09:00"), job("off", time="09:00", enabled=False)])

    def tearDown(self):
        self.e.cleanup()

    def test_health_does_not_report_a_paused_job_as_missed(self):
        api(self.e, ["pause"], {"scope": {"id": "alpha"}, "paused": True}, now=MON_0700)
        h, _ = api(self.e, ["health"], now="2026-10-05T14:00")
        missed = [i.get("schedule_id") for i in h["issues"] if i["code"] == "missed_recently"]
        self.assertNotIn("alpha", missed)
        self.assertEqual(missed, ["beta"])


if __name__ == "__main__":
    unittest.main()
