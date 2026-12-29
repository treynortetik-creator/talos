#!/usr/bin/env python3
"""Completed jobs show elapsed time and report availability."""
import os
import sys
import unittest
import warnings

warnings.simplefilter("ignore", ResourceWarning)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from api_helpers import *  # noqa: E402,F401,F403

from test_api_runs import DS, RID1, RID2, Base, claim_req  # noqa: E402


class DetailRuns(Base):
    def test_detail_lists_the_finished_run_with_its_times(self):
        self.claim()
        self.finish(now="2026-10-05T07:50")
        out, _ = api(self.e, ["detail", "morning"], now="2026-10-05T08:00")
        r = out["runs"][0]
        self.assertEqual(r["run_id"], RID1)
        self.assertEqual(r["duration_s"], 300)
        self.assertTrue(r["has_report"])

    def test_an_older_failed_run_does_not_borrow_the_days_report(self):
        self.claim()
        self.finish(status="failed", report="", now="2026-10-05T07:50")
        old = [{k: v for k, v in r.items() if k != "has_report"} for r in self.rows()]
        open(self.e.cfg["runs_file"], "w").write("".join(json.dumps(r) + "\n" for r in old))
        later = DS + "T07:55"
        self.claim(claim_req(RID2, manual=True, again=True), now=later)
        self.finish(RID2, now=later)
        out, _ = api(self.e, ["detail", "morning"], now="2026-10-05T08:00")
        self.assertEqual([r["has_report"] for r in out["runs"]], [True, False])


if __name__ == "__main__":
    unittest.main(verbosity=2, warnings="ignore")
