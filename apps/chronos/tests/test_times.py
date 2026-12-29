#!/usr/bin/env python3
"""Several firing times on a single day share a job and run independently."""
import datetime
import json
import os
import sys
import unittest
import warnings
import zoneinfo

warnings.simplefilter("ignore", ResourceWarning)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from api_helpers import *  # noqa: E402,F401,F403

MON = "2026-10-05"                      # a Monday
SLOTS = ["09:45", "12:15", "14:45", "17:15"]
K = [MON + "T0945", MON + "T1215", MON + "T1445", MON + "T1715"]
RID = ["r_" + "0" * 25 + str(i) for i in range(1, 9)]


def hb(**kw):
    """A session job with four slots and a window long enough that every slot stays open all day (only the newest one runs; older ones are superseded)."""
    j = job("hb", time="09:45", times=list(SLOTS), days="weekdays", catchup_min=1440, in_session=True, headless=False)
    j.update(kw)
    if "times" in kw and "time" not in kw:
        j["time"] = kw["times"][0]
    return j


def claim_req(rid, ds, **kw):
    r = {"run_id": rid, "ds": ds, "fire_at": None, "manual": False, "again": False, "runner": "session", "bridge_instance": "inst"}
    r.update(kw)
    return r


class Base(unittest.TestCase):
    jobs = None
    cfg = {"session_runner": "talos"}

    def setUp(self):
        self.e = Env(self.jobs if self.jobs is not None else [hb()], **self.cfg)
        self.st = self.e.cfg["state_dir"]

    def tearDown(self):
        self.e.cleanup()

    def p(self, *parts):
        return os.path.join(self.st, *parts)

    def claim(self, rid, ds, now, jid="hb", expect=0, tz=NY, **kw):
        return api(self.e, ["claim", jid], claim_req(rid, ds, **kw), now=now, expect=expect, tz=tz)[0]

    def finish(self, rid, now, status="ok", report="done\n", jid="hb"):
        return api(self.e, ["finish", jid], {"run_id": rid, "status": status, "report": report}, now=now)[0]

    def cli(self, *args, **env):
        return self.e.run([sys.executable, CLI] + list(args), **env)


NOWS = [MON + "T09:50", MON + "T12:20", MON + "T14:50", MON + "T17:20"]       # just after each slot starts


class SlotsAreIndependent(Base):
    NOW = MON + "T17:20"

    def test_four_slots_claim_finish_and_report_independently_in_one_day(self):
        for i, k in enumerate(K):
            self.assertEqual(self.claim(RID[i], k, NOWS[i]), {"ok": True, "run_id": RID[i], "ds": k})
            self.assertTrue(os.path.isdir(self.p("claim-hb-" + k)))
            self.assertFalse(os.path.exists(self.p("claim-hb-" + MON)))                  # never the date key
            self.assertEqual(self.finish(RID[i], NOWS[i], report="report %d\n" % i), {"ok": True})
        for i, k in enumerate(K):
            self.assertTrue(os.path.exists(self.p("ran-hb-" + k)), k)
            self.assertEqual(open(self.p("reports", "hb-%s.md" % k)).read(), "report %d\n" % i)
            self.assertEqual(open(self.p("reports", "hb-%s-%s.md" % (k, RID[i]))).read(), "report %d\n" % i)
            self.assertFalse(os.path.exists(self.p("claim-hb-" + k)))
        self.assertFalse(os.path.exists(self.p("ran-hb-" + MON)))
        rep, _ = api(self.e, ["report", "hb", "--date", K[1]], now=self.NOW)
        self.assertEqual((rep["date_key"], rep["report"]), (K[1], "report 1\n"))

    def test_a_second_claim_on_one_slot_is_running_elsewhere_and_a_job_runs_one_slot_at_a_time(self):
        self.e.set_jobs([hb(times=["09:45", "10:00"])])
        k0, k1 = MON + "T0945", MON + "T1000"
        self.claim(RID[0], k0, MON + "T09:50")
        self.assertEqual(self.claim(RID[1], k0, MON + "T09:50")["reason"], "running_elsewhere")
        self.assertEqual(self.claim(RID[1], k1, MON + "T10:05")["reason"], "running_elsewhere")      # slot 2 starts while slot 1 still runs: it waits
        self.finish(RID[0], MON + "T10:06")
        self.assertTrue(self.claim(RID[1], k1, MON + "T10:07")["ok"])


class Midnight(Base):
    jobs = [hb(times=["09:45", "23:30"], catchup_min=60)]

    def test_a_2330_slot_with_a_60_minute_window_is_offered_at_0005_on_yesterdays_key(self):
        out, _ = api(self.e, ["due", "--for", "session"], now="2026-10-06T00:05")
        self.assertEqual([(d["id"], d["ds"]) for d in out["due"]], [("hb", MON + "T2330")])
        self.assertTrue(self.claim(RID[0], MON + "T2330", "2026-10-06T00:05")["ok"])
        self.assertTrue(os.path.isdir(self.p("claim-hb-" + MON + "T2330")))


class Meta(Base):
    jobs = []
    cfg = {"session_runner": "talos", "approval_required": True}

    def make(self, **kw):
        apply_ok(self.e, create_change("hb2", when={"type": "times", "days": "weekdays", "times": SLOTS}, runner="headless", **kw), now=MON + "T08:00")

    def hash(self):
        return sched(self.e, "hb2", now=MON + "T08:00")["content_hash"]

    def edit_job(self, **kw):
        jobs = json.load(open(self.e.cfg["jobs_file"]))
        jobs[0].update(kw)
        json.dump(jobs, open(self.e.cfg["jobs_file"], "w"))

    def test_a_meta_edit_holds_the_job_and_a_times_edit_does_not(self):
        self.make(meta={"sources": ["a"]})
        self.assertEqual(sched(self.e, "hb2", now=MON + "T08:00")["today"], "pending")
        h0 = self.hash()
        self.edit_job(times=["09:45", "12:15", "14:45"])
        self.assertEqual(self.hash(), h0)
        self.assertEqual(sched(self.e, "hb2", now=MON + "T08:00")["today"], "pending")        # not held
        self.edit_job(meta={"sources": ["a", "b"]})
        self.assertNotEqual(self.hash(), h0)
        self.assertEqual(sched(self.e, "hb2", now=MON + "T08:00")["today"], "held")


class TheUiKeepsTimes(Base):
    jobs = [hb(in_session=False, headless=True, name="Multi Run")]

    def setUp(self):
        Base.setUp(self)
        self.ui = UIServer(self.e)

    def tearDown(self):
        self.ui.stop()
        Base.tearDown(self)

    def rec(self):
        return json.load(open(self.e.cfg["jobs_file"]))[0]

    def test_saving_with_a_different_single_time_is_refused_not_silently_dropped(self):
        st, r = self.ui.req("POST", "/api/jobs/hb/schedule", {"time": "08:00", "days": "weekdays", "catchup_min": 120})
        self.assertEqual(st, 422, r)
        self.assertEqual(self.rec()["times"], SLOTS)


NY = "America/New_York"


def hl(**kw):
    """A headless job with the given slots."""
    j = hb(in_session=False, headless=True)
    j.update(kw)
    if "times" in kw and "time" not in kw:
        j["time"] = kw["times"][0]
    return j


class CatchUpRunsOnlyTheNewestSlot(Base):
    jobs = [hl(times=["09:00", "09:15", "09:30", "09:45", "10:00", "10:15", "10:30"], catchup_min=180)]

    def test_a_mac_that_wakes_late_runs_one_slot_not_seven(self):
        r, lines = self.e.due(MON + "T11:00")
        self.assertEqual(lines, ["hb|" + MON + "T1030"], r.stderr)


class SwitchingBetweenTimeAndTimes(Base):
    jobs = [job("cv", time="09:45", days="daily", catchup_min=180)]

    def ran_at(self, clock, day=MON):
        """The plain run's done-marker for MON, dated when that run ended (what a finished run leaves), on the fake clock."""
        self.e.touch(self.st, "ran-cv-" + MON)
        t = datetime.datetime.fromisoformat("%sT%s" % (day, clock)).replace(tzinfo=zoneinfo.ZoneInfo(NY)).timestamp()
        os.utime(self.p("ran-cv-" + MON), (t, t))

    def switch(self, *times, **kw):
        self.e.set_jobs([job("cv", time=times[0], times=list(times), days="daily", catchup_min=180, **kw)])

    def test_every_slot_is_done_exactly_when_its_time_had_come_when_the_plain_run_ended(self):
        times = ["00:05", "09:00", "13:00", "17:00", "23:30"]
        for ended, day, done in (("00:01", MON, 0), ("08:59", MON, 1), ("09:00", MON, 2), ("12:59", MON, 2), ("17:20", MON, 4),
                                 ("23:59", MON, 5), ("00:10", "2026-10-06", 5)):
            self.ran_at(ended, day)
            for i, t in enumerate(times):
                for first in (0, i):                # the slot in its place in the list, and as the first of the list
                    self.switch(*times[first:])
                    h, m = t.split(":")
                    at = (datetime.datetime.fromisoformat(MON + "T" + t) + datetime.timedelta(minutes=11)).isoformat(timespec="minutes")
                    want = [] if i < done else ["cv|%sT%s%s" % (MON, h, m)]
                    self.assertEqual(self.e.due(at, TZ=NY)[1], want, (ended, day, t, first))

    def test_going_back_to_plain_after_a_slot_ran_does_not_run_the_day_again(self):
        self.e.touch(self.st, "ran-cv-" + MON + "T0945")
        r, lines = self.e.due(MON + "T10:00")
        self.assertEqual(lines, [])
        self.assertEqual(self.cli("claim", "cv", CHRONOS_NOW=MON + "T10:00").stdout.strip(), "ALREADY_DONE")


class SpringForwardGap(Base):
    jobs = [hl(times=["01:45", "02:15", "02:45", "03:00"], days="daily", catchup_min=120)]

    def test_slots_folded_onto_one_instant_start_once(self):
        r, lines = self.e.due("2026-03-08T03:11", TZ=NY)
        self.assertEqual(lines, ["hb|2026-03-08T0215"], r.stderr)


class MidnightGap(unittest.TestCase):
    def test_the_gap_across_midnight_is_checked_when_days_can_follow_each_other(self):
        sys.path.insert(0, os.path.join(ROOT, "lib"))
        bad = ["00:05", "23:55"]
        for days in ("daily", "weekdays", "mon,tue", "sun,mon"):
            _c, errs = C.validate_schedule({"times": bad, "days": days, "catchup_min": 60})
            self.assertTrue(errs, days)
        for days in ("sat", "sat,mon", "mon,wed,fri"):
            _c, errs = C.validate_schedule({"times": bad, "days": days, "catchup_min": 60})
            self.assertEqual(errs, [], days)
        _c, errs = C.validate_schedule({"times": ["00:05", "23:50"], "days": "daily", "catchup_min": 60})
        self.assertEqual(errs, [])                                                    # exactly 15 minutes
        with self.assertRaises(ValueError):
            C.validate_job_record({"id": "wr", "times": bad, "days": "daily"})


class SessionTimesJobsNeedTheTalosRunner(Base):
    jobs = [hb()]

    def test_switching_to_the_hook_runner_is_refused_while_a_times_job_runs_in_a_session(self):
        out, r = api(self.e, ["config", "set"], {"session_runner": "hook"}, expect=1)
        e = err(r)
        self.assertEqual(e["code"], "schedule_invalid")
        self.assertIn("hb", e["message"])
        self.assertEqual(json.load(open(self.e.cfg_path)).get("session_runner"), "talos")


if __name__ == "__main__":
    unittest.main(verbosity=1)
