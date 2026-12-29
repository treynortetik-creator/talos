#!/usr/bin/env python3
"""Session eligibility, midnight claims and heartbeat expiry."""
import os
import sys
import unittest
import warnings

warnings.simplefilter("ignore", ResourceWarning)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from api_helpers import *  # noqa: E402,F401,F403


def due_session(e, now, **kw):
    out, _ = api(e, ["due", "--for", "session"], now=now, **kw)
    return out


class DueForSession(unittest.TestCase):
    def setUp(self):
        self.e = Env([job("morning", time="07:30", in_session=True, headless=False),
                      job("night", time="23:50", days="daily", in_session=True, headless=False, catchup_min=180),
                      job("bg", time="07:30", in_session=False)])

    def tearDown(self):
        self.e.cleanup()

    def ids(self, now, **kw):
        return [(d["id"], d["ds"]) for d in due_session(self.e, now, **kw)["due"]]

    def test_midnight_yesterdays_claim_and_marker_leave_todays_fire_untouched(self):
        st = self.e.cfg["state_dir"]
        self.e.touch(st, "ran-night-2026-10-05")
        self.assertEqual(self.ids("2026-10-06T00:05"), [])                                # yesterday's fire is done
        self.assertEqual(self.ids("2026-10-06T23:55"), [("night", "2026-10-06")])         # today's 23:50 is a separate day
        os.makedirs(os.path.join(st, "claim-night-2026-10-06"))
        self.assertEqual(self.ids("2026-10-06T23:55"), [])

    def test_paused_job_pause_all_and_disabled_job_are_not_offered(self):
        self.e.touch(self.e.cfg["paused_dir"], "morning")
        self.assertEqual(self.ids("2026-10-05T08:00"), [])
        os.remove(os.path.join(self.e.cfg["paused_dir"], "morning"))
        self.e.touch(self.e.cfg["pause_all"])
        self.assertEqual(self.ids("2026-10-05T08:00"), [])
        os.remove(self.e.cfg["pause_all"])
        jobs = json.load(open(self.e.cfg["jobs_file"]))
        jobs[0]["enabled"] = False
        json.dump(jobs, open(self.e.cfg["jobs_file"], "w"))
        self.assertEqual(self.ids("2026-10-05T08:00"), [])

    def test_restricted_command_and_event_only_jobs_are_never_session_jobs(self):
        self.e.set_jobs([job("rest", time="07:30", restricted=True, allowed_tools=["Read"], in_session=False),
                         job("cmd", time="07:30", kind="command", command="true"),
                         job("ev", time="07:30", clock=False, in_session=True, triggers=[{"type": "webhook"}])])
        self.assertEqual(self.ids("2026-10-05T08:00"), [])


class OneShotsAndTheBeat(unittest.TestCase):
    def test_one_shots_are_session_jobs_only_under_talos(self):
        jobs = [job("remind", once="2026-10-05T09:00", time="09:00", days="daily", in_session=True, headless=False)]
        e = Env(jobs)
        try:
            self.assertEqual(due_session(e, "2026-10-05T09:00")["due"], [])               # session_runner hook: the 0.2 rule stands
        finally:
            e.cleanup()
        e = Env(jobs, session_runner="talos")
        try:
            d = due_session(e, "2026-10-05T09:00")["due"]
            self.assertEqual([(x["id"], x["ds"]) for x in d], [("remind", "2026-10-05")])
            self.assertEqual(d[0]["window_ends"], "2026-10-05T12:00:00-04:00")
            # a one-shot whose window crosses midnight keeps its own date
            d = due_session(e, "2026-10-05T11:59")["due"]
            self.assertEqual(d[0]["ds"], "2026-10-05")
        finally:
            e.cleanup()

    def test_the_beat_is_written_by_due_and_by_session_beat_and_ages(self):
        e = Env([job("morning", time="07:30", in_session=True, headless=False)])
        try:
            self.assertIsNone(snap(e)["session_beat_age_s"])
            out = due_session(e, "2026-10-05T07:00")
            self.assertRegex(out["beat"], RFC3339)                                        # due refreshes the heartbeat (S7.4)
            self.assertEqual(snap(e, now="2026-10-05T07:00")["session_beat_age_s"], 0)
            self.assertEqual(snap(e, now="2026-10-05T07:02:30")["session_beat_age_s"], 150)
            out, _ = api(e, ["session-beat"], now="2026-10-05T07:10")
            self.assertTrue(out["ok"])
            self.assertEqual(snap(e, now="2026-10-05T07:10")["session_beat_age_s"], 0)
        finally:
            e.cleanup()


if __name__ == "__main__":
    unittest.main(verbosity=2, warnings="ignore")
