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
    def test_run_now_after_midnight_takes_the_open_fire(self):
        e = Env([job("nightly", days="daily", time="23:50", catchup_min=180)])
        try:
            self.assertEqual(e.due("2026-10-06T00:30")[1], ["nightly|2026-10-05"])
            r, _ = api(e, ["claim", "nightly"], {"run_id": RID, "manual": True, "runner": "session"}, now="2026-10-06T00:30")
            self.assertEqual((r["ok"], r["ds"]), (True, "2026-10-05"), r)
            r, _ = api(e, ["finish", "nightly"], {"run_id": RID, "status": "ok", "report": "done"}, now="2026-10-06T00:40")
            self.assertTrue(r["ok"], r)
            self.assertEqual(e.due("2026-10-06T00:45")[1], [])                       # yesterday is done: no second run
            self.assertEqual(e.due("2026-10-07T00:05")[1], ["nightly|2026-10-06"])    # tonight's 23:50 run is still to come
        finally:
            e.cleanup()

    def test_late_unattended_claim_takes_the_open_fire(self):
        for days in ("daily", "weekdays"):
            e = Env([job("night", days=days, time="23:50", catchup_min=180)])
            try:
                out = e.run([sys.executable, CLI, "claim", "night", "--unattended"], TZ="America/New_York", CHRONOS_NOW="2026-10-10T00:05")   # Saturday 00:05, Friday's fire
                self.assertEqual(out.stdout.strip(), "CLAIMED", (days, out.stdout, out.stderr))
                self.assertEqual(sorted(n for n in os.listdir(e.cfg["state_dir"]) if n.startswith("claim-")), ["claim-night-2026-10-09"])
            finally:
                e.cleanup()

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

    def test_run_now_during_yesterdays_run_is_refused(self):
        e = Env([job("nightly", days="daily", time="23:50", catchup_min=180)])
        try:
            self.assertTrue(api(e, ["claim", "nightly"], {"run_id": RID, "ds": "2026-10-05", "runner": "session"}, now="2026-10-06T00:01")[0]["ok"])
            r, _ = api(e, ["claim", "nightly"], {"run_id": "r_01JABCDEFGHJKMNPQRSTVWXYZ1", "manual": True, "runner": "session"}, now="2026-10-06T00:30")
            self.assertFalse(r["ok"], r)
            self.assertEqual(r.get("reason"), "running_elsewhere", r)
            self.assertFalse(any(n.endswith("2026-10-06") for n in os.listdir(e.cfg["state_dir"])), os.listdir(e.cfg["state_dir"]))
        finally:
            e.cleanup()

    def test_a_run_that_died_yesterday_does_not_make_run_now_use_yesterdays_key(self):
        e = Env([job("morning", days="daily", time="09:00", catchup_min=180)])
        try:
            self.assertTrue(api(e, ["claim", "morning"], {"run_id": RID, "ds": "2026-10-05", "runner": "session"}, now="2026-10-05T09:01")[0]["ok"])
            # the session died: its claim is still there the next morning
            r, _ = api(e, ["claim", "morning"], {"run_id": "r_01JABCDEFGHJKMNPQRSTVWXYZ1", "manual": True, "runner": "session"}, now="2026-10-06T09:05")
            self.assertEqual((r["ok"], r.get("ds")), (True, "2026-10-06"), r)
            r, _ = api(e, ["finish", "morning"], {"run_id": "r_01JABCDEFGHJKMNPQRSTVWXYZ1", "status": "ok", "report": "done"}, now="2026-10-06T09:20")
            self.assertTrue(r["ok"], r)
            self.assertEqual(e.due("2026-10-06T09:30")[1], [])                       # today is done: the job does not run a second time
        finally:
            e.cleanup()

    def test_a_session_run_that_is_quiet_is_left_alone_while_its_window_is_open(self):
        """Nothing tells a long session run from a dead one, so Run now never starts beside it (#2129), until its claim is a day old."""
        e = Env([job("nightly", days="daily", time="20:00", catchup_min=720)])
        try:
            self.assertTrue(api(e, ["claim", "nightly"], {"run_id": RID, "ds": "2026-10-05", "runner": "session"}, now="2026-10-05T20:01")[0]["ok"])
            r, _ = api(e, ["claim", "nightly"], {"run_id": "r_01JABCDEFGHJKMNPQRSTVWXYZ1", "manual": True, "runner": "session"}, now="2026-10-06T07:00")
            self.assertEqual((r["ok"], r.get("reason")), (False, "running_elsewhere"), r)
            self.assertFalse(any(n.endswith("2026-10-06") for n in os.listdir(e.cfg["state_dir"])), os.listdir(e.cfg["state_dir"]))
        finally:
            e.cleanup()

    def test_a_long_session_run_is_not_doubled_by_day_while_its_window_is_open(self):
        e = Env([job("morning", days="daily", time="09:00", catchup_min=180)])
        try:
            self.assertTrue(api(e, ["claim", "morning"], {"run_id": RID, "ds": "2026-10-05", "runner": "session"}, now="2026-10-05T09:01")[0]["ok"])
            r, _ = api(e, ["claim", "morning"], {"run_id": "r_01JABCDEFGHJKMNPQRSTVWXYZ1", "manual": True, "runner": "session"}, now="2026-10-05T10:00")
            self.assertEqual((r["ok"], r.get("reason")), (False, "running_elsewhere"), r)
            r, _ = api(e, ["finish", "morning"], {"run_id": RID, "status": "ok", "report": "done"}, now="2026-10-05T10:05")
            self.assertTrue(r["ok"], r)                                              # the first run's report is not lost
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
