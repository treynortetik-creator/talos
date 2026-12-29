#!/usr/bin/env python3
"""`misses` in the snapshot: each job's latest miss, today's or the one `today` no longer shows, and `quiet` for one nobody expected to run
(the job was paused, held, or not yet as it is now when the window closed). Real API, throwaway HOME."""
import datetime
import os
import sys
import unittest
from zoneinfo import ZoneInfo

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from api_helpers import C, NY, Env, api, job, snap  # noqa: E402,F401

TUE_0800 = "2026-10-06T08:00"
MON = "2026-10-05"
OLD = {"created": "2026-09-01T09:00:00", "updated": "2026-09-01T09:00:00"}
TOLD, QUIET = [("alpha", MON, False)], [("alpha", MON, True)]
TIMES = {"time": None, "in_session": False}


def epoch(local):
    return datetime.datetime.fromisoformat(local).replace(tzinfo=ZoneInfo(NY)).timestamp()


class Box(unittest.TestCase):
    def env(self, markers=(), cfg=None, **kw):
        e = Env([job("alpha", **dict(OLD, **kw))], **(cfg or {}))
        self.addCleanup(e.cleanup)
        for m in markers:
            e.touch(e.cfg["state_dir"], m)
        return e

    def read(self, e, now=TUE_0800):
        return [(m["id"], m["ds"], m["quiet"]) for m in snap(e, now=now)["misses"]]

    def misses(self, now=TUE_0800, **kw):
        return self.read(self.env(**kw), now)


class Misses(Box):
    def test_a_late_window_is_seen_the_next_day_and_not_before(self):
        self.assertEqual(self.misses(time="22:00"), TOLD)
        self.assertEqual(self.misses(time="22:00", now="2026-10-06T00:30", markers=["ran-alpha-2026-10-04"]), [])     # still open
        self.assertEqual(self.misses(time="22:00", now="2026-10-06T01:00"), TOLD)

    def test_a_job_made_or_changed_after_the_window_missed_nothing(self):
        # made today: last night is before its first day (#2215), so there is no miss to list at all
        self.assertEqual(self.misses(time="22:00", created="2026-10-06T07:00:00", updated="2026-10-06T07:00:00"), [])
        self.assertEqual(self.misses(time="22:00", created="2026-10-05T07:00:00", updated="2026-10-05T07:00:00"), TOLD)   # made in time
        self.assertEqual(self.misses(time="22:00", updated="2026-10-06T07:00:00"), QUIET)
        self.assertEqual(self.misses(time="22:00", updated="2026-10-06T00:59:00"), TOLD)                             # it could still run


class SeveralTimes(Box):
    """The day of a job with `times` is told by its last slot, unless a slot that took it over (it started before the window closed) did run."""

    def test_a_successor_that_ran_failed_stalled_or_is_running_covers_it(self):
        for kind in ("ran", "failed", "stalled", "usagelimit"):
            with self.subTest(kind):
                self.assertEqual(self.misses(times=["00:30", "22:00"], markers=[kind + "-alpha-2026-10-06T0030"], **TIMES), [])
        # down a chain of them: 03:00 took over 00:30, which had taken over 22:00
        self.assertEqual(self.misses(times=["00:30", "03:00", "22:00"], markers=["ran-alpha-2026-10-06T0300"], **TIMES), [])
        e = self.env(times=["00:30", "22:00"], **TIMES)
        os.makedirs(C.claim_path(e.cfg, "alpha", "2026-10-06T0030"))
        self.assertEqual(self.read(e, "2026-10-06T04:00"), [])


class Off(Box):
    """Paused, held: the state that counts is the one at the close of the window, not the one now."""

    def pause(self, e, now, paused, scope=None):
        api(e, ["pause"], {"scope": scope or {"id": "alpha"}, "paused": paused}, now=now)

    def test_a_job_or_everything_paused_when_the_window_closed_is_quiet_after_the_resume(self):
        for scope in (None, "all"):
            for when, at, ds in (({"time": "22:00"}, TUE_0800, MON), ({"time": "04:00"}, TUE_0800, "2026-10-06"),
                                 ({"once": "2026-10-05T22:00"}, TUE_0800, MON), (dict(TIMES, times=["12:00", "22:00"]), TUE_0800, MON + "T2200")):
                with self.subTest(scope=scope, when=when):
                    e = self.env(**when)
                    self.pause(e, "2026-10-05T19:00", True, scope)
                    self.pause(e, "2026-10-06T07:59", False, scope)
                    self.assertEqual(self.read(e, at), [("alpha", ds, True)])

    def test_an_update_s_own_hold_is_not_the_owner_s_pause(self):
        e = self.env(time="22:00")
        with open(e.cfg["pause_all"], "w") as fh:
            fh.write(C.HOLD_NOTE)
        os.utime(e.cfg["pause_all"], (epoch("2026-10-05T19:00"),) * 2)
        self.assertEqual(self.read(e), TOLD)
        self.pause(e, "2026-10-06T07:00", False, "all")
        self.assertEqual(self.read(e), TOLD)

    def held(self, **when):
        e = self.env(cfg={"approval_required": True}, **when)
        for now, text in (("2026-09-01T09:00", None), (None, "Edited outside.\n")):
            if text:
                with open(C.prompt_file(e.cfg, "alpha"), "w") as fh:
                    fh.write(text)
            else:
                self.adopt(e, now)
        return e

    def adopt(self, e, now):
        chash = snap(e, now=now)["schedules"][0]["content_hash"]
        change = {"op": "adopt", "id": "alpha", "content_hash": chash}
        v, _ = api(e, ["validate"], change, now=now)
        api(e, ["apply"], {"change": v["normalized"], "expected_etag": v["expected_etag"]}, now=now)

    def test_a_held_job_is_quiet_while_held_and_after_the_approval(self):
        for when, ds in (({"time": "22:00"}, MON), ({"time": "11:00"}, MON), ({"once": "2026-10-05T22:00"}, MON),
                         (dict(TIMES, times=["12:00", "22:00"]), MON + "T2200")):
            with self.subTest(when=when):
                e = self.held(**when)
                self.assertEqual(self.read(e), [("alpha", ds, True)])
                self.adopt(e, "2026-10-06T08:01")
                self.assertEqual(self.read(e, "2026-10-06T08:02"), [("alpha", ds, True)])
        e = self.held(time="04:00")                                                                                  # today's own miss
        self.adopt(e, "2026-10-06T08:01")
        self.assertEqual(self.read(e, "2026-10-06T08:02"), [("alpha", "2026-10-06", True)])


if __name__ == "__main__":
    unittest.main()
