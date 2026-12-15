#!/usr/bin/env python3
"""Claim age is elapsed real time (#451): across spring forward a five-minute-old session claim is not stale.

    python3 tests/test_claim_age_dst.py        (also run by tests/run.sh)
"""
import os
import sys
import unittest
import warnings

warnings.simplefilter("ignore", ResourceWarning)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from api_helpers import Env, api, job  # noqa: E402
from test_api_runs import claim_req, RID1, RID2  # noqa: E402


class ClaimAgeAcrossSpringForward(unittest.TestCase):
    def take(self, e, rid, now, fire="01:50"):
        return api(e, ["claim", "sunday"], claim_req(rid, ds="2026-03-08", fire_at="2026-03-08T%s:00-05:00" % fire),
                   now=now, tz="America/New_York")[0]

    def test_a_five_minute_old_session_claim_still_blocks_across_spring_forward(self):
        e = Env([job("sunday", days="sun", time="01:50", in_session=True)], stale_claim_min=45)
        self.addCleanup(e.cleanup)
        self.assertTrue(self.take(e, RID1, "2026-03-08T01:59:00-05:00")["ok"])
        self.assertEqual(self.take(e, RID2, "2026-03-08T03:04:00-04:00"), {"ok": False, "reason": "running_elsewhere"})

    def test_a_claim_really_older_than_the_threshold_is_still_swept_across_spring_forward(self):
        e = Env([job("sunday", days="sun", time="00:50", in_session=True)], stale_claim_min=45)
        self.addCleanup(e.cleanup)
        self.assertTrue(self.take(e, RID1, "2026-03-08T01:10:00-05:00", "00:50")["ok"])
        self.assertTrue(self.take(e, RID2, "2026-03-08T03:04:00-04:00", "00:50")["ok"])    # 54 real minutes later


if __name__ == "__main__":
    unittest.main(verbosity=2)
