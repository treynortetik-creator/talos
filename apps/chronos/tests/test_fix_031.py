#!/usr/bin/env python3
"""Completed jobs show elapsed time and report availability."""
import os
import sys
import unittest
import warnings

warnings.simplefilter("ignore", ResourceWarning)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from api_helpers import *  # noqa: E402,F401,F403

from test_api_runs import Base, RID1  # noqa: E402


class DetailRuns(Base):
    def test_detail_lists_the_finished_run_with_its_times(self):
        self.claim()
        self.finish(now="2026-10-05T07:50")
        out, _ = api(self.e, ["detail", "morning"], now="2026-10-05T08:00")
        r = out["runs"][0]
        self.assertEqual(r["run_id"], RID1)
        self.assertEqual(r["duration_s"], 300)
        self.assertTrue(r["has_report"])


if __name__ == "__main__":
    unittest.main(verbosity=2, warnings="ignore")
