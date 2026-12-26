#!/usr/bin/env python3
"""#2129: a Run now just after midnight belongs to yesterday's run of the job, whatever became of it (failed, stalled, done, past its window), and
never uses up tonight's. A done run is only repeated with `again`. A Run now later in the day still counts as today's run, as the app says.
And at any hour a Run now never starts beside a run of the job that is still going, whatever date that run is under."""
import os
import subprocess
import sys
import time
import unittest
import warnings

warnings.simplefilter("ignore", ResourceWarning)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from api_helpers import *  # noqa: E402,F401,F403

Y, T = "2026-10-05", "2026-10-06"          # a Monday and the Tuesday after it
R = ["r_01JABCDEFGHJKMNPQRSTVWXYZ%d" % i for i in range(4)]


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

    def assertEveryRunNowRefused(self, e, now, msg=None):
        """All three ways in: a session's claim, a background start and the command line (also the web UI's)."""
        for again in (False, True):
            r = self.run_now(e, R[3], now, again=again)
            self.assertEqual((r["ok"], r.get("reason")), (False, "running_elsewhere"), (msg, again))
            out, _ = api(e, ["start", "nightly"], {"again": again}, now=now, CHRONOS_POLL_S="1")
            self.assertEqual((out["ok"], out.get("code")), (False, "already_running"), (msg, again))
            out = e.run([sys.executable, CLI, "run", "nightly"] + (["--again"] if again else []), CHRONOS_NOW=now, CHRONOS_POLL_S="1", TZ=NY)
            self.assertIn("already running", out.stderr, (msg, again))


class SessionRunNow(Base):
    def test_whatever_became_of_yesterdays_run_tonights_stays(self):
        for before in ("failed-nightly-" + Y, "stalled-nightly-" + Y, "ran-nightly-" + Y, None):
            for status in ("ok", "failed"):
                e = self.env(*([before] if before else []))
                r = self.run_now(e, R[0], T + "T00:30", again=bool(before and before.startswith("ran-")))
                self.assertEqual((r["ok"], r.get("ds")), (True, Y), (before, r))
                self.assertEqual(sched(e, "nightly", now=T + "T00:31")["today"], "running")
                self.finish(e, R[0], T + "T00:40", status)
                self.assertFalse([n for n in os.listdir(e.cfg["state_dir"]) if n.endswith(T)], before)
                last = sched(e, "nightly", now=T + "T00:41")["last_run"]
                self.assertEqual((last["run_id"], last["ds"], last["status"]), (R[0], Y, status))      # what the app's "Run again?" reads
                self.assertTonightRuns(e, (before, status))

    def test_a_done_run_is_repeated_only_with_again(self):
        # done by the clock at 23:50, or by a Run now since midnight: two taps must not do the work twice
        e = self.env("ran-nightly-" + Y)
        self.assertEqual(self.run_now(e, R[0], T + "T00:30").get("reason"), "already_done")
        e = self.env("failed-nightly-" + Y)
        self.assertTrue(self.run_now(e, R[0], T + "T00:30")["ok"])
        self.finish(e, R[0], T + "T00:33")
        self.assertEqual(self.run_now(e, R[1], T + "T00:34").get("reason"), "already_done")
        out, _ = api(e, ["start", "nightly"], {"again": False}, now=T + "T00:34")
        self.assertEqual((out["ok"], out.get("code")), (False, "schedule_invalid"))
        out = e.run([sys.executable, CLI, "run", "nightly"], CHRONOS_NOW=T + "T00:34", TZ=NY)
        self.assertIn("already ran for " + Y, out.stderr)
        self.assertFalse([n for n in os.listdir(e.cfg["state_dir"]) if n.endswith(T)])
        r = self.run_now(e, R[2], T + "T00:35", again=True)
        self.assertEqual((r["ok"], r.get("ds")), (True, Y))
        self.finish(e, R[2], T + "T00:38")
        self.assertTonightRuns(e)

    def test_a_run_that_failed_again_can_be_tried_again(self):
        e = self.env("failed-nightly-" + Y)
        for i, status in enumerate(("failed", "failed", "ok")):
            self.assertEqual(self.run_now(e, R[i], T + "T00:3%d" % (2 * i)).get("ds"), Y)
            self.finish(e, R[i], T + "T00:3%d" % (2 * i + 1), status)
        self.assertTonightRuns(e)

    def test_inside_yesterdays_window_the_tick_does_not_repeat_it(self):
        for before in ("failed-nightly-" + Y, "ran-nightly-" + Y):
            e = self.env(before, catchup_min=180)
            self.assertTrue(self.run_now(e, R[0], T + "T00:30", again=True)["ok"])
            self.finish(e, R[0], T + "T00:40")
            self.assertEqual(e.due(T + "T00:45")[1], [], before)
            self.assertTonightRuns(e, before)

    def test_later_in_the_day_it_counts_as_todays_run(self):
        for at, ds in ((T + "T11:49", Y), (T + "T11:50", T), (T + "T15:00", T), (T + "T23:55", T)):
            e = self.env("failed-nightly-" + Y)
            self.assertEqual(self.run_now(e, R[0], at)["ds"], ds, at)
        e = self.env("ran-nightly-" + T)
        self.assertEqual(self.run_now(e, R[0], T + "T15:00")["reason"], "already_done")      # and is refused once today's is done

    def test_once_todays_run_is_spent_a_run_now_is_about_that_one(self):
        # a job that ran at 00:10 and was then moved to 23:50: there is no run of today left to keep
        e = self.env("ran-nightly-" + T)
        self.assertEqual(self.run_now(e, R[0], T + "T00:30").get("reason"), "already_done")
        e = self.env("failed-nightly-" + T)
        self.assertEqual(self.run_now(e, R[0], T + "T00:30").get("ds"), T)

    def test_an_automatic_claim_is_not_a_run_now(self):
        e = self.env("ran-nightly-" + Y)
        r = self.run_now(e, R[0], T + "T00:30", manual=False)
        self.assertFalse(r["ok"], r)
        self.assertFalse([n for n in os.listdir(e.cfg["state_dir"]) if n.startswith("claim-")])


class WhichDay(Base):
    """The rule itself. apps/web/test/schedules/logic-and-socket.test.ts holds the app's text to the same cases."""
    CASES = (
        # (schedule, now, the date the Run now goes under)
        (dict(days="daily", time="23:50"), "2026-10-06T00:00", "2026-10-05"),
        (dict(days="daily", time="23:50"), "2026-10-06T11:49", "2026-10-05"),
        (dict(days="daily", time="23:50"), "2026-10-06T11:50", "2026-10-06"),
        (dict(days="daily", time="07:30"), "2026-10-06T00:30", "2026-10-06"),        # nearer to the coming run
        (dict(days="daily", time="00:10"), "2026-10-06T00:05", "2026-10-06"),
        (dict(days="weekdays", time="23:50"), "2026-10-10T00:30", "2026-10-09"),     # early on Saturday
        (dict(days="weekdays", time="23:50"), "2026-10-10T11:49", "2026-10-09"),
        (dict(days="weekdays", time="23:50"), "2026-10-10T11:50", "2026-10-10"),
        (dict(days="weekdays", time="23:50"), "2026-10-05T00:30", "2026-10-05"),     # early on Monday: no run of yesterday
        (dict(days="mon,tue", time="23:50"), "2026-10-06T00:30", "2026-10-05"),
        (dict(days="tue", time="23:50"), "2026-10-06T00:30", "2026-10-06"),
        (dict(days="dom:5,6", time="23:50"), "2026-10-06T00:30", "2026-10-05"),
        (dict(days="dom:6", time="23:50"), "2026-10-06T00:30", "2026-10-06"),
        (dict(days="dom:31", time="23:50"), "2027-01-01T00:30", "2026-12-31"),           # over a month and a year
        (dict(days="daily", time="12:30"), "2026-11-01T00:45", "2026-10-31"),        # the clocks go back: 12:45 away, not 11:45
        (dict(days="daily", time="13:00"), "2026-03-08T00:45", "2026-03-08"),        # and forward: 11:15 away, not 12:15
        (dict(days="sat", time="15:00"), "2026-03-08T03:30", "2026-03-07"),
        (dict(once="2026-10-06T23:50"), "2026-10-06T00:30", "2026-10-06"),
        (dict(times=["12:00", "23:50"], time="12:00"), "2026-10-06T00:30", "2026-10-06T0030"),
    )

    def test_the_date_a_run_now_goes_under(self):
        old = os.environ.get("TZ")
        os.environ["TZ"] = NY
        time.tzset()
        self.addCleanup(lambda: (os.environ.pop("TZ", None) if old is None else os.environ.__setitem__("TZ", old), time.tzset()))
        e = self.env()
        for sch, now, want in self.CASES:
            j = job("nightly", **sch)
            self.assertEqual(C.run_now_key(j, C.datetime.datetime.fromisoformat(now), e.cfg), want, (sch, now))


class NeverBesideALiveRun(Base):
    # (schedule, the claim of the session run that is going, when it was claimed, Run now at)
    LONG = (
        (dict(time="23:50"), Y, Y + "T23:51", T + "T00:30"),
        (dict(time="23:50"), Y, Y + "T23:51", T + "T00:50"),        # past its window (15 minutes) and past stale_claim_min (45)
        (dict(time="23:50"), Y, Y + "T23:51", T + "T11:55"),        # Run now is today's by then, the run is still yesterday's
        (dict(time="09:00"), Y, Y + "T09:01", Y + "T10:00"),        # by day, under the same date
        (dict(time="09:00"), Y, Y + "T09:01", Y + "T09:20"),
        (dict(time="12:00", times=["09:00", "12:00"]), Y + "T0900", Y + "T09:01", Y + "T10:00"),
        (dict(once=Y + "T09:00", time="09:00"), Y, Y + "T09:01", Y + "T10:00"),
    )

    def test_a_long_session_run_is_not_doubled(self):
        for sch, ds, claimed, now in self.LONG:
            e = self.env(**sch)
            r = api(e, ["claim", "nightly"], {"run_id": R[0], "ds": ds, "runner": "session"}, now=claimed)[0]
            self.assertTrue(r["ok"], (sch, r))
            self.assertEveryRunNowRefused(e, now, (sch, now))
            self.finish(e, R[0], now)                               # the run that was going still ends as its own
            self.assertIn("ran-nightly-" + ds, os.listdir(e.cfg["state_dir"]))

    def test_a_long_run_now_is_not_doubled(self):
        # started at 23:55 for a 00:30 job: under Monday's date, while the next Run now would be Tuesday's
        e = self.env(time="00:30")
        self.assertEqual(self.run_now(e, R[0], Y + "T23:55")["ds"], Y)
        self.assertEveryRunNowRefused(e, T + "T00:10")

    def test_a_live_background_run_under_another_date_is_not_doubled(self):
        e = self.env()
        os.makedirs(os.path.join(e.cfg["state_dir"], "claim-nightly-" + Y))
        p = subprocess.Popen(["sleep", "120"])
        self.addCleanup(lambda: (p.kill(), p.wait()))
        own = {"run_id": R[0], "id": "nightly", "ds": Y, "runner": "headless", "claimed_at": Y + "T23:51:00-04:00", "pid": p.pid,
               "pid_id": C.proc_identity(p.pid)}
        with open(os.path.join(e.cfg["state_dir"], "claim-nightly-%s.owner.json" % Y), "w") as fh:
            json.dump(own, fh)
        self.assertEveryRunNowRefused(e, T + "T11:55")
        p.kill()
        p.wait()
        self.assertEqual(self.run_now(e, R[1], T + "T11:55").get("ds"), T)       # it died: nothing is in the way

    def test_a_claim_nobody_stands_behind_does_not_block(self):
        # a background start that died before its script recorded a pid, and a session claim older than a day
        for own, now in (({"runner": "headless", "claimed_at": Y + "T23:51:00-04:00"}, T + "T00:50"),
                         ({"runner": "session", "claimed_at": "2026-10-04T23:51:00-04:00"}, T + "T00:50")):
            e = self.env()
            os.makedirs(os.path.join(e.cfg["state_dir"], "claim-nightly-" + Y))
            with open(os.path.join(e.cfg["state_dir"], "claim-nightly-%s.owner.json" % Y), "w") as fh:
                json.dump(dict({"run_id": R[0], "id": "nightly", "ds": Y}, **own), fh)
            r = self.run_now(e, R[1], now)
            self.assertEqual((r["ok"], r.get("ds")), (True, Y), (own, r))


class BackgroundRunNow(Base):
    def test_start_and_the_cli_run_under_yesterdays_key(self):
        for how, kinds in (("api start", ("failed", "stalled")), ("chronos run", ("ran",))):
            for before in (kind + "-nightly-" + Y for kind in kinds):
                e, again = self.env(before), before.startswith("ran-")
                if how == "api start":
                    out, _ = api(e, ["start", "nightly"], {"again": again}, now=T + "T00:30", CHRONOS_POLL_S="1")
                    self.assertEqual((out["ok"], out.get("ds")), (True, Y), out)
                else:
                    out = e.run([sys.executable, CLI, "run", "nightly"] + (["--again"] if again else []), CHRONOS_NOW=T + "T00:30", CHRONOS_POLL_S="1")
                    self.assertEqual(out.returncode, 0, out.stderr)
                state, end = e.cfg["state_dir"], time.monotonic() + 30
                while time.monotonic() < end and (not os.path.exists(os.path.join(e.cfg["home_dir"], "runs.jsonl"))
                                                  or any(n.startswith("claim-") for n in os.listdir(state))):
                    time.sleep(0.1)
                left = sorted(n for n in os.listdir(state) if n.split("-")[0] in ("ran", "failed", "stalled", "claim"))
                self.assertEqual(left, ["ran-nightly-" + Y], (how, before))
                self.assertTonightRuns(e, (how, before))


if __name__ == "__main__":
    unittest.main(verbosity=2)
