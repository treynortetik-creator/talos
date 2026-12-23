#!/usr/bin/env python3
"""#1604: a catch-up window is elapsed real time everywhere. The tick, session claims, the API and the retry verdict agree with
window_end() across spring forward and fall back.

    python3 tests/test_window_dst.py        (also run by tests/run.sh)
"""
import datetime
import os
import sys
import time
import unittest
import warnings

warnings.simplefilter("ignore", ResourceWarning)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from api_helpers import C, Env, HOOK, NY, api, job  # noqa: E402
from test_api_runs import claim_req, RID1  # noqa: E402

RL = __import__("chronos_runlog")


class Base(unittest.TestCase):
    def env(self, *jobs, **cfg):
        e = Env(list(jobs), **cfg)
        self.addCleanup(e.cleanup)
        return e

    def due(self, e, now):
        _r, lines = e.due(now, TZ=NY)
        return lines

    def new_york(self):
        """For calls made in this process (the zone comes from TZ)."""
        old = os.environ.get("TZ")

        def back():
            if old is None:
                os.environ.pop("TZ", None)
            else:
                os.environ["TZ"] = old
            time.tzset()

        self.addCleanup(back)
        os.environ["TZ"] = NY
        time.tzset()


class TheRepeatedHour(Base):
    """2026-11-01: 01:59 EDT is followed by 01:00 EST. A fire that has come stays come while the wall clock shows the hour again."""

    def test_the_tick_starts_a_job_whose_grace_ends_in_the_second_pass(self):
        e = self.env(job("fall", time="01:55", days="daily", catchup_min=60, in_session=True))       # grace 10 min: 01:05 EST; window closes 01:55 EST
        self.assertEqual(self.due(e, "2026-11-01T01:58:00-04:00"), [])
        self.assertEqual(self.due(e, "2026-11-01T01:02:00-05:00"), [])
        self.assertEqual(self.due(e, "2026-11-01T01:07:00-05:00"), ["fall|2026-11-01"])
        self.assertEqual(self.due(e, "2026-11-01T01:52:00-05:00"), ["fall|2026-11-01"])
        self.assertEqual(self.due(e, "2026-11-01T01:55:00-05:00"), [])

    def test_a_waiting_session_job_is_still_offered_and_claimable(self):
        e = self.env(job("fall", time="01:30", days="daily", catchup_min=45, in_session=True, headless=False), session_runner="talos")
        now = "2026-11-01T01:05:00-05:00"                                            # 35 real minutes after 01:30 EDT
        self.assertEqual([d["id"] for d in api(e, ["due", "--for", "session"], now=now)[0]["due"]], ["fall"])
        self.assertEqual(api(e, ["snapshot"], now=now)[0]["schedules"][0]["today"], "waiting")
        out, _ = api(e, ["claim", "fall"], claim_req(RID1, ds="2026-11-01", fire_at="2026-11-01T01:30:00-04:00"), now=now)
        self.assertTrue(out["ok"], out)

    def test_a_slot_of_a_times_job_keeps_its_place(self):
        e = self.env(job("fall", time="01:15", times=["01:15", "01:45"], days="daily", catchup_min=120))
        e.touch(e.cfg["state_dir"], "ran-fall-2026-11-01T0145")
        self.assertEqual(self.due(e, "2026-11-01T01:26:00-05:00"), [])               # 01:45 EDT ran and covers 01:15 EDT


class SpringForward(Base):
    """01:30 EST + 60 real minutes closes at 03:30 EDT."""

    def jobs(self, **kw):
        return job("spring", time="01:30", days="daily", catchup_min=60, **kw)

    def test_the_tick_starts_it_until_the_window_really_closes(self):
        e = self.env(self.jobs())
        for now in ("2026-03-08T03:05", "2026-03-08T03:25"):
            self.assertEqual(self.due(e, now), ["spring|2026-03-08"], now)
        self.assertEqual(self.due(e, "2026-03-08T03:30"), [])

    def test_a_session_claim_is_accepted_when_the_job_is_offered(self):
        e = self.env(self.jobs(in_session=True, headless=False), session_runner="talos")
        now = "2026-03-08T03:05:00-04:00"
        self.assertEqual([d["id"] for d in api(e, ["due", "--for", "session"], now=now)[0]["due"]], ["spring"])
        out, _ = api(e, ["claim", "spring"], claim_req(RID1, ds="2026-03-08", fire_at="2026-03-08T01:30:00-05:00"), now=now)
        self.assertTrue(out["ok"], out)

    def test_the_snapshot_reports_the_same_window_end(self):
        e = self.env(self.jobs())
        s = api(e, ["snapshot"], now="2026-03-08T03:05:00-04:00")[0]["schedules"][0]
        self.assertEqual((s["today"], s["window_ends"]), ("waiting", "2026-03-08T03:30:00-04:00"))

    def test_the_session_start_hook_still_calls_it_overdue(self):
        e = self.env(self.jobs(in_session=True))
        r = e.run([sys.executable, HOOK], CHRONOS_NOW="2026-03-08T03:05", TZ=NY)
        self.assertIn("OVERDUE (fire time passed, not run yet): spring", r.stdout)

    def test_a_usage_limit_hold_ending_inside_the_window_is_a_retry(self):
        self.new_york()
        e = self.env(self.jobs())
        j = C.load_jobs(e.cfg)[0]
        at = datetime.datetime(2026, 3, 8, 3, 5)
        self.assertEqual(RL.retry_verdict(e.cfg, j, "2026-03-08", "schedule", 600, at), "retry")
        self.assertEqual(RL.retry_verdict(e.cfg, j, "2026-03-08", "schedule", 1500, at), "late")    # 03:30, the window's end

    def test_a_stalled_slot_is_listed_while_its_window_is_open(self):
        self.new_york()
        e = self.env(self.jobs())
        open(C.stalled_path(e.cfg, "spring", "2026-03-08"), "w").close()
        self.assertEqual(RL.stalled_in_window(e.cfg, datetime.datetime(2026, 3, 8, 3, 5)), [{"id": "spring", "ds": "2026-03-08"}])
        self.assertEqual(RL.stalled_in_window(e.cfg, datetime.datetime(2026, 3, 8, 3, 30)), [])


class FallBack(Base):
    """00:45 EDT + 120 real minutes closes at 01:45 EST, the second time the clock reads 01:45."""

    def jobs(self, **kw):
        return job("fall", time="00:45", days="daily", catchup_min=120, **kw)

    def test_the_tick_does_not_start_a_run_the_ui_calls_missed(self):
        e = self.env(self.jobs())
        for now in ("2026-11-01T02:00:00-05:00", "2026-11-01T02:30:00-05:00", "2026-11-01T01:45:00-05:00"):
            self.assertEqual(self.due(e, now), [], now)

    def test_the_window_stays_open_through_the_first_pass_of_the_repeated_hour(self):
        e = self.env(self.jobs())
        for now in ("2026-11-01T01:50:00-04:00", "2026-11-01T01:40:00-05:00"):
            self.assertEqual(self.due(e, now), ["fall|2026-11-01"], now)
            self.assertEqual(api(e, ["snapshot"], now=now)[0]["schedules"][0]["today"], "waiting", now)


if __name__ == "__main__":
    unittest.main(verbosity=2)
