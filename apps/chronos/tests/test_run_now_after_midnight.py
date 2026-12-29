#!/usr/bin/env python3
"""A manual retry after midnight must neither double a live job nor consume tonight’s run."""
import os
import sys
import unittest
import warnings

warnings.simplefilter("ignore", ResourceWarning)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from api_helpers import *  # noqa: E402,F401,F403

Y, T = "2026-10-05", "2026-10-06"          # a Monday and the Tuesday after it
R = ["r_01JABCDEFGHJKMNPQRSTVWXYZ%d" % i for i in range(2)]


class Base(unittest.TestCase):
    def env(self, *markers, **kw):
        kw = dict(dict(days="daily", time="23:50", catchup_min=15), **kw)
        e = Env([job("nightly", **kw)])
        self.addCleanup(e.cleanup)
        for m in markers:
            e.touch(e.cfg["state_dir"], m)
        return e

    def run_now(self, e, rid, now, **kw):
        return api(e, ["claim", "nightly"], dict({"run_id": rid, "manual": True, "runner": "session"}, **kw), now=now)[0]

    def finish(self, e, rid, now, status="ok"):
        self.assertTrue(api(e, ["finish", "nightly"], {"run_id": rid, "status": status, "report": "x"}, now=now)[0]["ok"])

    def assertTonightRuns(self, e, msg=None):
        s = sched(e, "nightly", now=T + "T01:30")
        self.assertEqual(s["next_run"][:16], T + "T23:50", msg)
        self.assertEqual(e.due("2026-10-07T00:01")[1], ["nightly|" + T], msg)


class SessionRunNow(Base):
    def test_a_retry_outside_the_window_does_not_consume_tonight(self):
        e = self.env("failed-nightly-" + Y)
        r = self.run_now(e, R[0], T + "T00:30")
        self.assertEqual((r["ok"], r.get("ds")), (True, Y))
        self.finish(e, R[0], T + "T00:40")
        last = sched(e, "nightly", now=T + "T00:41")["last_run"]
        self.assertEqual((last["run_id"], last["ds"]), (R[0], Y))
        self.assertTonightRuns(e)

    def test_inside_yesterdays_window_the_tick_does_not_repeat_it(self):
        e = self.env("ran-nightly-" + Y, catchup_min=180)
        self.assertTrue(self.run_now(e, R[0], T + "T00:30", again=True)["ok"])
        self.finish(e, R[0], T + "T00:40")
        self.assertEqual(e.due(T + "T00:45")[1], [])
        self.assertTonightRuns(e)

    def test_a_live_background_run_under_another_date_is_not_doubled(self):
        e = self.env()
        os.makedirs(os.path.join(e.cfg["state_dir"], "claim-nightly-" + Y))
        pid = os.getpid()
        own = {"run_id": R[0], "id": "nightly", "ds": Y, "runner": "headless", "claimed_at": Y + "T23:51:00-04:00", "pid": pid,
               "pid_id": C.proc_identity(pid)}
        with open(os.path.join(e.cfg["state_dir"], "claim-nightly-%s.owner.json" % Y), "w") as fh:
            json.dump(own, fh)
        result = self.run_now(e, R[1], T + "T11:55", again=True)
        self.assertEqual((result["ok"], result["reason"]), (False, "running_elsewhere"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
