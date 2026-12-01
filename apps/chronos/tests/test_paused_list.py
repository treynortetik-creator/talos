#!/usr/bin/env python3
"""A pause leaves `enabled` alone, so `chronos list` and `health` have to read the pause markers too: a job nothing will start
must not read `on`, and its passed slot is not a miss anybody should hear about. Runs the real CLI in a throwaway HOME."""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from api_helpers import Env, api, job  # noqa: E402
from test_review_pr5 import cli  # noqa: E402

MON_0700 = "2026-10-05T07:00"


class PausedInTheList(unittest.TestCase):
    def setUp(self):
        self.e = Env([job("alpha", time="09:00"), job("beta", time="09:00"), job("off", time="09:00", enabled=False)])

    def tearDown(self):
        self.e.cleanup()

    def rows(self):
        r = cli(self.e, ["list"])
        self.assertEqual(r.returncode, 0, r.stderr)
        return dict((ln.split()[0], (ln[60:69].strip(), ln.split("next: ")[1])) for ln in r.stdout.splitlines())

    def test_a_paused_job_reads_paused_with_no_next_time(self):
        self.assertEqual(self.rows()["alpha"][0], "on")
        api(self.e, ["pause"], {"scope": {"id": "alpha"}, "paused": True}, now=MON_0700)
        self.assertEqual(self.rows()["alpha"], ("paused", "-"))
        self.assertEqual(self.rows()["beta"][0], "on")
        api(self.e, ["pause"], {"scope": {"id": "alpha"}, "paused": False}, now=MON_0700)
        self.assertEqual(self.rows()["alpha"][0], "on")

    def test_pause_all_reads_paused_and_disabled_stays_disabled(self):
        api(self.e, ["pause"], {"scope": "all", "paused": True}, now=MON_0700)
        api(self.e, ["pause"], {"scope": {"id": "off"}, "paused": True}, now=MON_0700)
        rows = self.rows()
        self.assertEqual((rows["alpha"], rows["beta"]), (("paused", "-"), ("paused", "-")))
        self.assertEqual(rows["off"], ("disabled", "-"))

    def test_health_does_not_report_a_paused_job_as_missed(self):
        api(self.e, ["pause"], {"scope": {"id": "alpha"}, "paused": True}, now=MON_0700)
        h, _ = api(self.e, ["health"], now="2026-10-05T14:00")
        missed = [i.get("schedule_id") for i in h["issues"] if i["code"] == "missed_recently"]
        self.assertNotIn("alpha", missed)
        self.assertEqual(missed, ["beta"])

    def test_health_reports_nothing_missed_under_pause_all(self):
        api(self.e, ["pause"], {"scope": "all", "paused": True}, now=MON_0700)
        h, _ = api(self.e, ["health"], now="2026-10-05T14:00")
        self.assertEqual([i["code"] for i in h["issues"]], ["paused_all"])
        api(self.e, ["pause"], {"scope": "all", "paused": False}, now="2026-10-05T14:00")
        h, _ = api(self.e, ["health"], now="2026-10-05T14:00")
        self.assertEqual(sorted(i["schedule_id"] for i in h["issues"] if i["code"] == "missed_recently"), ["alpha", "beta"])


if __name__ == "__main__":
    unittest.main()
