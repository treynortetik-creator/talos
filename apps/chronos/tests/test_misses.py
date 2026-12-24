#!/usr/bin/env python3
"""`misses` in the snapshot: each job's latest miss, today's or the one `today` no longer shows, and `quiet` for one nobody expected to run
(the job was paused, held, or not yet as it is now when the window closed). Real API, throwaway HOME."""
import datetime
import os
import sys
import unittest
from zoneinfo import ZoneInfo

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from api_helpers import C, NY, Env, UIServer, api, err, job, snap  # noqa: E402,F401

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

    def test_a_day_that_ran_failed_or_stalled_is_not_a_miss(self):
        for kind in ("ran", "failed", "stalled", "usagelimit"):
            with self.subTest(kind):
                self.assertEqual(self.misses(time="22:00", markers=[kind + "-alpha-2026-10-05"]), [])

    def test_a_one_shot(self):
        self.assertEqual(self.misses(once="2026-10-05T22:00"), TOLD)
        self.assertEqual(self.misses(once="2026-10-05T22:00", enabled=False), [])
        self.assertEqual(self.misses(once="2026-10-05T22:00", now="2026-10-12T08:00"), TOLD)                         # a week later
        self.assertEqual(self.misses(once="2026-10-05T22:00", now="2026-10-13T08:00"), [])                           # history by now

    def test_a_friday_job_is_told_on_the_weekend_and_on_monday(self):
        self.assertEqual(self.misses(time="22:00", days="weekdays", now="2026-10-04T08:00"), [("alpha", "2026-10-02", False)])
        self.assertEqual(self.misses(time="22:00", days="weekdays", now="2026-10-05T08:00"), [("alpha", "2026-10-02", False)])
        self.assertEqual(self.misses(time="22:00", days="weekdays", now="2026-10-05T08:00", markers=["ran-alpha-2026-10-02"]), [])

    def test_a_job_made_or_changed_after_the_window_missed_nothing(self):
        # made today: last night is before its first day (#2215), so there is no miss to list at all
        self.assertEqual(self.misses(time="22:00", created="2026-10-06T07:00:00", updated="2026-10-06T07:00:00"), [])
        self.assertEqual(self.misses(time="22:00", created="2026-10-05T07:00:00", updated="2026-10-05T07:00:00"), TOLD)   # made in time
        self.assertEqual(self.misses(time="22:00", updated="2026-10-06T07:00:00"), QUIET)
        self.assertEqual(self.misses(time="22:00", updated="2026-10-06T00:59:00"), TOLD)                             # it could still run

    def test_one_miss_at_a_time(self):
        self.assertEqual(self.misses(time="09:00", now="2026-10-06T15:00"), [("alpha", "2026-10-06", False)])         # today's own


class SeveralTimes(Box):
    """The day of a job with `times` is told by its last slot, unless a slot that took it over (it started before the window closed) did run."""

    NIGHT = ("alpha", "2026-10-05T2200", False)

    def test_the_last_slot_speaks_for_the_day(self):
        self.assertEqual(self.misses(times=["12:00", "22:00"], **TIMES), [self.NIGHT])
        self.assertEqual(self.misses(times=["12:00", "22:00"], markers=["ran-alpha-2026-10-05T2200"], **TIMES), [])

    def test_a_slot_whose_successor_was_missed_too_is_told(self):
        self.assertEqual(self.misses(times=["00:30", "22:00"], **TIMES), [self.NIGHT])
        self.assertEqual(self.misses(times=["00:30", "03:00", "22:00"], **TIMES), [self.NIGHT])

    def test_a_successor_that_ran_failed_stalled_or_is_running_covers_it(self):
        for kind in ("ran", "failed", "stalled", "usagelimit"):
            with self.subTest(kind):
                self.assertEqual(self.misses(times=["00:30", "22:00"], markers=[kind + "-alpha-2026-10-06T0030"], **TIMES), [])
        # down a chain of them: 03:00 took over 00:30, which had taken over 22:00
        self.assertEqual(self.misses(times=["00:30", "03:00", "22:00"], markers=["ran-alpha-2026-10-06T0300"], **TIMES), [])
        e = self.env(times=["00:30", "22:00"], **TIMES)
        os.makedirs(C.claim_path(e.cfg, "alpha", "2026-10-06T0030"))
        self.assertEqual(self.read(e, "2026-10-06T04:00"), [])

    def test_a_successor_that_can_still_run_covers_it_until_its_own_window_closes(self):
        e = self.env(times=["00:30", "22:00"], markers=["ran-alpha-2026-10-04T2200"], **TIMES)
        self.assertEqual(self.read(e, "2026-10-06T03:29"), [])
        self.assertEqual(self.read(e, "2026-10-06T03:30"), [self.NIGHT])

    def test_a_later_slot_that_did_not_take_it_over_does_not_hide_it(self):
        self.assertEqual(self.misses(times=["05:00", "22:00"], markers=["ran-alpha-2026-10-06T0500"], **TIMES), [self.NIGHT])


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

    def test_a_pause_that_is_still_on_counts_from_when_it_began(self):
        for scope in (None, "all"):
            for on, want in (("2026-10-05T19:00", QUIET), ("2026-10-06T07:00", TOLD)):
                with self.subTest(scope=scope, on=on):
                    e = self.env(time="22:00")
                    self.pause(e, on, True, scope)
                    self.assertEqual(self.read(e), want)

    def test_a_marker_made_by_hand_and_still_there_counts_from_its_own_time(self):
        for since, want in (("2026-10-05T19:00", QUIET), ("2026-10-06T07:00", TOLD)):
            for key in ("paused_dir", "pause_all"):
                with self.subTest(since=since, key=key):
                    e = self.env(time="22:00")
                    p = os.path.join(e.cfg["paused_dir"], "alpha") if key == "paused_dir" else e.cfg["pause_all"]
                    os.makedirs(os.path.dirname(p), exist_ok=True)
                    open(p, "w").close()
                    os.utime(p, (epoch(since), epoch(since)))
                    self.assertEqual(self.read(e), want)

    def test_a_pause_that_was_not_on_at_the_close_hides_nothing(self):
        for on, off in (("2026-10-05T19:00", "2026-10-05T21:00"), ("2026-10-05T19:00", "2026-10-06T00:59"), ("2026-10-06T07:00", "2026-10-06T07:30")):
            with self.subTest(on=on, off=off):
                e = self.env(time="22:00")
                self.pause(e, on, True)
                self.pause(e, off, False)
                self.assertEqual(self.read(e), TOLD)

    def test_a_later_short_pause_or_a_second_tap_does_not_forget_the_night(self):
        e = self.env(time="22:00")
        for now, paused in (("2026-10-05T19:00", True), ("2026-10-06T07:00", True), ("2026-10-06T07:10", False), ("2026-10-06T07:20", True),
                            ("2026-10-06T07:30", False), ("2026-10-06T07:40", False)):
            self.pause(e, now, paused)
        self.assertEqual(self.read(e), QUIET)
        e = self.env(time="22:00")
        for now, paused in (("2026-10-05T19:00", True), ("2026-10-06T07:00", True), ("2026-10-06T07:10", False)):
            self.pause(e, now, paused, "all")
        self.assertEqual(self.read(e), QUIET)

    def test_one_job_s_pause_says_nothing_of_another(self):
        e = self.env(time="22:00")
        e.set_jobs([job("alpha", **dict(OLD, time="22:00")), job("beta", **dict(OLD, time="22:00"))])
        self.pause(e, "2026-10-05T19:00", True, {"id": "beta"})
        self.pause(e, "2026-10-06T07:00", False, {"id": "beta"})
        self.assertEqual(sorted(self.read(e)), [("alpha", MON, False), ("beta", MON, True)])

    def test_a_marker_made_by_hand_counts_from_its_own_time(self):
        for since, want in (("2026-10-05T19:00", QUIET), ("2026-10-06T07:00", TOLD)):
            for where in (("paused_dir", "alpha", None), ("pause_all", None, "all")):
                with self.subTest(since=since, where=where):
                    e = self.env(time="22:00")
                    p = os.path.join(e.cfg[where[0]], where[1]) if where[1] else e.cfg[where[0]]
                    e.touch(*([e.cfg[where[0]]] + ([where[1]] if where[1] else [])))
                    os.utime(p, (epoch(since), epoch(since)))
                    self.pause(e, "2026-10-06T07:30", False, where[2])
                    self.assertEqual(self.read(e), want)

    def test_the_web_ui_s_pause_is_remembered_too(self):
        e = self.env(time="22:00")
        code = "import sys; sys.path.insert(0, sys.argv[1]); import server; server.set_paused('alpha', sys.argv[2] == 'on')"
        import subprocess
        for now, to in (("2026-10-05T19:00", "on"), ("2026-10-06T07:00", "off")):
            subprocess.run([sys.executable, "-c", code, os.path.join(os.path.dirname(C.__file__), "..", "ui"), to],
                           env=e.env(CHRONOS_NOW=now, TZ=NY), check=True, capture_output=True)
        self.assertEqual(self.read(e), QUIET)

    def test_an_update_s_own_hold_is_not_the_owner_s_pause(self):
        e = self.env(time="22:00")
        with open(e.cfg["pause_all"], "w") as fh:
            fh.write(C.HOLD_NOTE)
        os.utime(e.cfg["pause_all"], (epoch("2026-10-05T19:00"),) * 2)
        self.assertEqual(self.read(e), TOLD)
        self.pause(e, "2026-10-06T07:00", False, "all")
        self.assertEqual(self.read(e), TOLD)

    def test_an_unreadable_record_never_stops_a_resume_or_a_snapshot(self):
        for text in ("{", "[]", '{"alpha": 3, "*": [1, ["x", "y"], [null]]}'):
            with self.subTest(text):
                e = self.env(time="22:00")
                with open(os.path.join(e.cfg["home_dir"], "pauses.json"), "w") as fh:
                    fh.write(text)
                self.assertEqual(self.read(e), TOLD)
                self.pause(e, "2026-10-05T19:00", True)
                self.pause(e, "2026-10-06T07:00", False)
                self.assertEqual(self.read(e), QUIET)
        e = self.env(time="22:00")
        os.makedirs(os.path.join(e.cfg["home_dir"], "pauses.json"))
        self.pause(e, "2026-10-05T19:00", True)
        self.pause(e, "2026-10-06T07:00", False)
        self.assertFalse(C.is_paused(e.cfg, "alpha"))

    def test_a_date_out_of_range_never_doubles_or_hides_the_job(self):
        far = "0001-01-01T00:00:00+14:00"
        for where in ("pauses", "marker", "updated"):
            with self.subTest(where):
                e = self.env(time="22:00", **({"updated": far} if where == "updated" else {}))
                if where == "pauses":
                    with open(os.path.join(e.cfg["home_dir"], "pauses.json"), "w") as fh:
                        fh.write('{"alpha": [["%s", "%s"]]}' % (far, far))
                elif where == "marker":
                    os.makedirs(e.cfg["paused_dir"], exist_ok=True)
                    with open(os.path.join(e.cfg["paused_dir"], "alpha"), "w") as fh:
                        fh.write(far)
                s = snap(e, now=TUE_0800)
                self.assertEqual([(x["id"], x.get("error")) for x in s["schedules"]], [("alpha", None)])
                self.assertEqual([(m["id"], m["ds"]) for m in s["misses"]], [("alpha", MON)])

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

    def test_a_job_approved_before_the_close_is_told(self):
        e = self.held(time="22:00")
        self.adopt(e, "2026-10-06T00:30")
        self.assertEqual(self.read(e), TOLD)

    def test_a_held_job_put_back_as_it_was_approved_is_quiet(self):
        e = self.held(time="22:00")
        p = C.prompt_file(e.cfg, "alpha")
        with open(p, "w") as fh:
            fh.write(C.read_approved(e.cfg, "alpha")["prompt"])
        os.utime(p, (epoch("2026-10-06T07:30"),) * 2)
        self.assertEqual(self.read(e), QUIET)
        os.utime(p, (epoch("2026-10-05T12:00"),) * 2)
        self.assertEqual(self.read(e), TOLD)


if __name__ == "__main__":
    unittest.main()
