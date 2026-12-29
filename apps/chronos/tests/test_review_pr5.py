#!/usr/bin/env python3
"""Each schedule shows only its own history, even after an interrupted write."""
import unittest

from api_helpers import api, job
from test_api_runs import Base, RID1, RID2, claim_req


class DetailRuns(Base):
    def test_history_excludes_similar_jobs_and_survives_a_partial_write(self):
        self.e.set_jobs([job(jid, time="07:30", days="daily", in_session=True, headless=False)
                         for jid in ("morning", "morning-news")])
        self.assertTrue(self.claim()["ok"])
        self.assertTrue(self.finish()["ok"])
        self.assertTrue(self.claim(claim_req(RID2), jid="morning-news")["ok"])
        self.assertTrue(self.finish(RID2, jid="morning-news")["ok"])
        with open(self.e.cfg["runs_file"], "a") as fh:
            fh.write('{"job": "morning", "run_id": "r_tr')
        out, _ = api(self.e, ["detail", "morning"])
        self.assertEqual([r["run_id"] for r in out["runs"]], [RID1])


if __name__ == "__main__":
    unittest.main()
