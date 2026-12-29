#!/usr/bin/env python3
"""#1799: just after midnight, while yesterday's fire is still open and has not run, a Run now (no date) or an unattended claim
(no date) takes that open fire's key, as the tick's `due` does. It never runs the job twice or spends tonight's key."""
import os
import sys
import unittest
import warnings

warnings.simplefilter("ignore", ResourceWarning)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from api_helpers import *  # noqa: E402,F401,F403
from test_chronos import CLI  # noqa: E402

RID = "r_01JABCDEFGHJKMNPQRSTVWXYZ0"


class OpenFireKey(unittest.TestCase):

    def test_late_unattended_claim_never_double_runs_yesterday(self):
        # yesterday's fire got its tick claim (running) or finished: a late 00:05 timer must not claim tonight's key
        for finish in (False, True):
            e = Env([job("night", days="daily", time="23:50", catchup_min=180)])
            try:
                self.assertEqual(api(e, ["claim", "night"], {"run_id": RID, "ds": "2026-10-09", "runner": "session"}, now="2026-10-10T00:01")[0]["ok"], True)
                if finish:
                    r, _ = api(e, ["finish", "night"], {"run_id": RID, "status": "ok", "report": "done"}, now="2026-10-10T00:03")
                    self.assertTrue(r["ok"], r)
                out = e.run([sys.executable, CLI, "claim", "night", "--unattended"], TZ="America/New_York", CHRONOS_NOW="2026-10-10T00:05")
                self.assertEqual(out.stdout.strip(), "ALREADY_DONE" if finish else "RUNNING_ELSEWHERE", (finish, out.stdout, out.stderr))
                self.assertFalse(any(n.endswith("2026-10-10") for n in os.listdir(e.cfg["state_dir"])), os.listdir(e.cfg["state_dir"]))
            finally:
                e.cleanup()

    def test_a_late_timer_never_runs_a_job_that_was_switched_off(self):
        e = Env([job("night", days="daily", time="23:50", catchup_min=180, enabled=False)])
        try:
            out = e.run([sys.executable, CLI, "claim", "night", "--unattended"], TZ="America/New_York", CHRONOS_NOW="2026-10-10T00:05")
            self.assertEqual(out.stdout.strip(), "NOT_DUE", (out.stdout, out.stderr))
            self.assertFalse(any(n.startswith("claim-") for n in os.listdir(e.cfg["state_dir"])))
        finally:
            e.cleanup()


if __name__ == "__main__":
    unittest.main(verbosity=2)
