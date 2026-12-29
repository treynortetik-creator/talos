#!/usr/bin/env python3
"""One-shot `date_key` in the snapshot, and the read-only `chronos api report` verb. Real CLI, throwaway home, fixed clock."""
import os
import sys
import unittest
import warnings

warnings.simplefilter("ignore", ResourceWarning)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from api_helpers import *  # noqa: E402,F401,F403
DS = "2026-10-05"
RID1 = "r_" + "0" * 25 + "1"


def claim_req(rid, ds=DS, fire="07:30"):
    return {"run_id": rid, "ds": ds, "fire_at": ds + "T" + fire + ":00-04:00", "manual": False, "again": False, "runner": "session", "bridge_instance": "inst-a"}


class Report(unittest.TestCase):
    def setUp(self):
        self.e = Env([job("morning", time="07:30", in_session=True, headless=False), job("quiet", time="08:00", in_session=True, headless=False)])

    def tearDown(self):
        self.e.cleanup()

    def run_one(self, rid, report, ds=DS, status="ok", jid="morning"):
        api(self.e, ["claim", jid], claim_req(rid, ds), now=ds + "T07:45")
        api(self.e, ["finish", jid], {"run_id": rid, "status": status, "report": report}, now=ds + "T07:50")

    def rep(self, *args, **kw):
        return api(self.e, ["report"] + list(args), now="2026-10-08T09:00", **kw)

    def test_by_run_id_returns_that_runs_report(self):
        self.run_one(RID1, "First run report.\n")
        out, _ = self.rep("morning", "--run", RID1)
        self.assertEqual((out["job_id"], out["date_key"], out["run_id"], out["status"]), ("morning", DS, RID1, "ok"))
        self.assertEqual(out["report"], "First run report.\n")
        self.assertIs(out["truncated"], False)

    def test_date_and_run_that_disagree_is_not_found(self):
        self.run_one(RID1, "x\n")
        out, r = self.rep("morning", "--date", "2026-10-06", "--run", RID1, expect=1)
        self.assertEqual(out["error"]["code"], "not_found")

    def test_a_path_traversal_attempt_reads_nothing(self):
        self.run_one(RID1, "x\n")
        out, _ = self.rep("morning", "--date", "../../../etc/passwd", expect=1)
        self.assertEqual(out["error"]["code"], "bad_request")

    def test_a_one_shot_report_is_found_under_its_date_key(self):
        e = Env([job("remind", once="2026-10-06T15:00", time="15:00", days="daily", in_session=True, headless=False)], session_runner="talos")
        try:
            api(e, ["claim", "remind"], claim_req(RID1, "2026-10-06", "15:00"), now="2026-10-06T15:05")
            api(e, ["finish", "remind"], {"run_id": RID1, "status": "ok", "report": "Reminded.\n"}, now="2026-10-06T15:06")
            key = sched(e, "remind", now="2026-10-08T09:00")["date_key"]
            out, _ = api(e, ["report", "remind", "--date", key], now="2026-10-08T09:00")
            self.assertEqual((out["date_key"], out["run_id"], out["report"]), ("2026-10-06", RID1, "Reminded.\n"))
        finally:
            e.cleanup()


if __name__ == "__main__":
    unittest.main()
