#!/usr/bin/env python3
"""#2128: a one-shot whose run is done (or still going) and that the owner moves to a later time the SAME day runs at that time, once.
A one-shot that was not moved never runs twice."""
import itertools
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import unittest
import warnings
from unittest import mock

warnings.simplefilter("ignore", ResourceWarning)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from api_helpers import *  # noqa: E402,F401,F403
from test_chronos import FAKE  # noqa: E402
import chronos_runlog as RL  # noqa: E402
import chronos_write as W  # noqa: E402

DAY = "2026-10-05"
R = ["r_01JABCDEFGHJKMNPQRSTVWXYZ%d" % i for i in range(6)]


def stamp(e, name, wall):
    """Date a state file at a wall-clock moment of the fake day (New York)."""
    t = C.datetime.datetime.fromisoformat(wall + "-04:00").timestamp()
    os.utime(os.path.join(e.cfg["state_dir"], name), (t, t))


class Base(unittest.TestCase):
    def env(self, **kw):
        kw.setdefault("in_session", True)
        kw.setdefault("headless", False)
        kw.setdefault("time", "07:30")
        kw.setdefault("once", DAY + "T07:30")
        kw.setdefault("days", "daily")
        e = Env([job("remind", **kw)], session_runner="talos")
        self.addCleanup(e.cleanup)
        return e

    def claim(self, e, rid, now, **kw):
        req = dict({"run_id": rid, "ds": DAY, "runner": "session"}, **kw)
        return api(e, ["claim", "remind"], req, now=now)[0]

    def finish(self, e, rid, now, status="ok"):
        r, _ = api(e, ["finish", "remind"], {"run_id": rid, "status": status, "report": "done"}, now=now)
        self.assertTrue(r["ok"], r)

    def move(self, e, when, now, **more):
        when = {"type": "once", "at": when} if isinstance(when, str) else when
        s = dict({"when": when, "enabled": True}, **more)
        ch = {"op": "update", "id": "remind", "base_etag": sched(e, "remind", now=now)["etag"], "set": s}
        v = validated(e, ch, now=now)
        apply_ok(e, ch, now=now)
        return v["preview"]

    def offered(self, e, now):
        return [(d["ds"], d["fire_at"][11:16]) for d in api(e, ["due", "--for", "session"], now=now)[0]["due"]]

    def names(self, e, *kinds):
        return sorted(n for n in os.listdir(e.cfg["state_dir"]) if n.split("-")[0] in kinds)


class SessionRun(Base):
    def ran_at_0730(self, **kw):
        e = self.env(**kw)
        self.assertTrue(self.claim(e, R[0], DAY + "T07:31")["ok"])
        self.finish(e, R[0], DAY + "T07:35")
        return e

    def test_done_then_moved_later_runs_once_more(self):
        e = self.ran_at_0730()
        pv = self.move(e, DAY + "T17:00", DAY + "T09:00")
        self.assertEqual([x[:16] for x in pv["next_runs"]], [DAY + "T17:00"])        # the card names the run that will happen
        s = sched(e, "remind", now=DAY + "T09:01")
        self.assertEqual((s["enabled"], s["today"], (s["next_run"] or "")[:16]), (True, "pending", DAY + "T17:00"))
        self.assertEqual(s["last_run"]["run_id"], R[0])                              # the morning's run is still in the history
        self.assertEqual(self.offered(e, DAY + "T16:59"), [])
        self.assertEqual(self.claim(e, R[1], DAY + "T16:59")["reason"], "not_due")
        self.assertEqual(self.offered(e, DAY + "T17:00"), [(DAY, "17:00")])
        self.assertTrue(self.claim(e, R[1], DAY + "T17:01")["ok"])
        self.finish(e, R[1], DAY + "T17:05")
        self.assertEqual(self.offered(e, DAY + "T17:10"), [])
        self.assertEqual(self.claim(e, R[2], DAY + "T17:10")["ok"], False)
        self.assertFalse(sched(e, "remind", now=DAY + "T17:10")["enabled"])
        detail, _ = api(e, ["detail", "remind"], now=DAY + "T17:10")
        self.assertIn(R[0], json.dumps(detail))
        self.assertIn(R[1], json.dumps(detail))

    def test_not_moved_never_runs_twice(self):
        for change in ({"enabled": True}, {"enabled": True, "when": {"type": "once", "at": DAY + "T07:30"}}, {"enabled": True, "name": "New name"}):
            e = self.ran_at_0730()
            now = DAY + "T08:00"
            apply_ok(e, {"op": "update", "id": "remind", "base_etag": sched(e, "remind", now=now)["etag"], "set": change}, now=now)
            self.assertEqual(self.names(e, "ran"), ["ran-remind-" + DAY], change)
            self.assertEqual(self.offered(e, DAY + "T08:01"), [], change)
            self.assertEqual(self.claim(e, R[1], DAY + "T08:01")["reason"], "already_done", change)

    def test_moved_to_a_time_before_its_run_does_not_run_again(self):
        e = self.ran_at_0730()
        stamp(e, "ran-remind-" + DAY, DAY + "T07:35")
        self.move(e, DAY + "T07:00", DAY + "T08:00")
        self.assertEqual(self.offered(e, DAY + "T08:01"), [])

    def test_a_move_approved_just_after_its_new_time_still_runs(self):
        e = self.ran_at_0730()
        stamp(e, "ran-remind-" + DAY, DAY + "T07:35")
        self.move(e, DAY + "T17:00", DAY + "T17:02")
        self.assertEqual(self.offered(e, DAY + "T17:03"), [(DAY, "17:00")])

    def test_moved_away_and_back_the_same_day(self):
        e = self.ran_at_0730()
        self.move(e, "2026-10-06T07:30", DAY + "T09:00")
        self.move(e, DAY + "T17:00", DAY + "T09:05")
        self.assertEqual(self.offered(e, DAY + "T17:00"), [(DAY, "17:00")])

    def test_moved_while_the_run_is_going(self):
        for status in ("ok", "failed", "timed_out"):
            e = self.env()
            self.assertTrue(self.claim(e, R[0], DAY + "T07:31")["ok"])
            self.move(e, DAY + "T07:40", DAY + "T07:33")
            self.assertEqual(self.claim(e, R[1], DAY + "T07:41")["reason"], "running_elsewhere", status)     # the going run is not disturbed
            self.finish(e, R[0], DAY + "T07:45", status)
            s = sched(e, "remind", now=DAY + "T07:46")
            self.assertEqual((s["enabled"], s["today"], s["last_run"]["status"]), (True, "waiting", status))
            self.assertEqual(self.offered(e, DAY + "T07:46"), [(DAY, "07:40")], status)
            self.assertTrue(self.claim(e, R[1], DAY + "T07:46")["ok"], status)
            self.finish(e, R[1], DAY + "T07:50")
            self.assertEqual(self.offered(e, DAY + "T07:51"), [], status)

    def test_a_run_that_is_not_moved_keeps_its_markers(self):
        e = self.env()
        self.assertTrue(self.claim(e, R[0], DAY + "T07:31")["ok"])
        self.finish(e, R[0], DAY + "T07:45", "failed")
        self.assertEqual(self.names(e, "ran", "failed"), ["failed-remind-" + DAY])

    def test_moved_earlier_while_the_run_is_going_does_not_run_again(self):
        e = self.env()
        self.assertTrue(self.claim(e, R[0], DAY + "T07:31")["ok"])
        self.move(e, DAY + "T07:15", DAY + "T07:33")
        self.finish(e, R[0], DAY + "T07:45")
        self.assertEqual(self.offered(e, DAY + "T07:46"), [])

    def test_the_waiting_notice_is_free_for_the_new_time(self):
        e = self.ran_at_0730()
        open(os.path.join(e.cfg["state_dir"], "waitnotified-remind-" + DAY), "w").close()
        self.move(e, DAY + "T17:00", DAY + "T09:00")
        self.assertEqual(self.names(e, "waitnotified"), [])

    def test_a_recurring_job_that_ran_and_is_moved_later_still_runs_once_a_day(self):
        e = self.env(once=None)
        self.assertTrue(self.claim(e, R[0], DAY + "T07:31")["ok"])
        self.finish(e, R[0], DAY + "T07:35")
        self.move(e, {"type": "daily", "time": "17:00"}, DAY + "T09:00")
        self.assertEqual(self.names(e, "ran"), ["ran-remind-" + DAY])
        self.assertEqual(self.offered(e, DAY + "T17:01"), [])

    def test_a_recurring_job_that_ran_and_becomes_a_one_shot_today_runs(self):
        e = self.env(once=None)
        self.assertTrue(self.claim(e, R[0], DAY + "T07:31")["ok"])
        self.finish(e, R[0], DAY + "T07:35")
        self.move(e, DAY + "T17:00", DAY + "T09:00")
        self.assertEqual(self.offered(e, DAY + "T17:00"), [(DAY, "17:00")])

    def test_another_job_keeps_its_marker(self):
        e = self.ran_at_0730()
        other = os.path.join(e.cfg["state_dir"], "ran-remind-two-" + DAY)
        open(other, "w").close()
        self.move(e, DAY + "T17:00", DAY + "T09:00")
        self.assertTrue(os.path.exists(other))


class Undo(Base):
    """A time that did run stays run, whatever the owner moves the job to in between."""

    def ran_at_0730(self, **kw):
        e = self.env(**kw)
        self.assertTrue(self.claim(e, R[0], DAY + "T07:31")["ok"])
        self.finish(e, R[0], DAY + "T07:35")
        return e

    def not_again(self, e, now):
        self.assertEqual(self.offered(e, now), [])
        self.assertEqual(self.claim(e, R[5], now)["reason"], "already_done")

    def test_move_undone_does_not_run_the_done_time_again(self):
        e = self.ran_at_0730()
        self.move(e, DAY + "T17:00", DAY + "T09:00")
        self.assertEqual(self.move(e, DAY + "T07:30", DAY + "T09:05")["next_runs"], [])
        self.not_again(e, DAY + "T09:06")
        self.assertEqual(sched(e, "remind", now=DAY + "T09:06")["today"], "ran")

    def test_one_shot_made_daily_again_does_not_run_twice_that_day(self):
        for when in ({"type": "daily", "time": "07:30"}, {"type": "daily", "time": "09:30"}):
            e = self.ran_at_0730(once=None)
            self.move(e, DAY + "T17:00", DAY + "T09:00")
            pv = self.move(e, when, DAY + "T09:05")
            self.assertEqual(pv["next_runs"][0][:10], "2026-10-06", when)       # the card does not promise a run today
            self.not_again(e, DAY + "T09:31")

    def test_one_shot_made_a_job_with_times_does_not_repeat_its_first_slot(self):
        e = self.ran_at_0730()
        self.move(e, DAY + "T17:00", DAY + "T09:00")
        pv = self.move(e, {"type": "times", "days": "daily", "times": ["09:30", "11:00"]}, DAY + "T09:05")
        self.assertEqual(pv["next_runs"][0][:16], DAY + "T11:00")
        self.assertEqual(self.offered(e, DAY + "T09:31"), [])

    def test_a_move_undone_through_another_day(self):
        e = self.ran_at_0730()
        self.move(e, DAY + "T17:00", DAY + "T09:00")
        self.move(e, "2026-10-06T09:00", DAY + "T09:02")
        self.move(e, DAY + "T07:30", DAY + "T09:05")
        self.not_again(e, DAY + "T09:06")

    def test_a_run_that_straddles_the_new_time_does_not_stand_for_it(self):
        e = self.env()
        self.assertTrue(self.claim(e, R[0], DAY + "T07:31")["ok"])
        self.finish(e, R[0], DAY + "T07:45")
        self.move(e, DAY + "T07:40", DAY + "T07:50")
        self.assertEqual(self.offered(e, DAY + "T07:51"), [(DAY, "07:40")])

    def test_undone_while_the_second_run_is_going_and_that_run_fails(self):
        e = self.ran_at_0730()
        self.move(e, DAY + "T08:00", DAY + "T07:50")
        self.assertTrue(self.claim(e, R[1], DAY + "T08:01")["ok"])
        self.move(e, DAY + "T07:30", DAY + "T08:02")
        self.finish(e, R[1], DAY + "T08:05", "failed")
        self.move(e, DAY + "T07:30", DAY + "T08:06", name="Again")           # an edit clears today's failure
        self.assertEqual(self.offered(e, DAY + "T08:07"), [])

    def test_undone_while_the_second_run_is_going_and_that_run_dies(self):
        e = self.ran_at_0730()
        self.move(e, DAY + "T08:00", DAY + "T07:50")
        p = subprocess.Popen(["sleep", "60"])
        cp = C.claim_path(e.cfg, "remind", DAY)
        os.mkdir(cp)
        with mock.patch.dict(os.environ, {"TZ": NY}):       # the time is New York time, whatever zone this machine is in
            RL.write_owner(e.cfg, "remind", DAY, R[1], "headless", C.datetime.datetime(2026, 10, 5, 8, 1), extra=dict(RL._pid_record(p.pid), once=DAY + "T08:00"))
        self.move(e, DAY + "T07:30", DAY + "T08:02")
        self.assertTrue(os.path.isdir(cp))
        p.kill()
        p.wait()
        self.not_again(e, DAY + "T08:05")

    def test_the_end_of_an_older_run_leaves_the_new_day_alone(self):
        e, tue = self.env(), "2026-10-06"
        self.assertTrue(self.claim(e, R[0], DAY + "T07:31")["ok"])
        self.move(e, tue + "T07:30", DAY + "T07:40")
        self.assertTrue(self.claim(e, R[1], tue + "T07:31", ds=tue)["ok"])
        self.finish(e, R[1], tue + "T07:35", "failed")
        self.finish(e, R[0], tue + "T07:40")                                     # Monday's run ends only now
        self.assertEqual(self.names(e, "failed"), ["failed-remind-" + tue])
        self.assertEqual(self.offered(e, tue + "T07:41"), [])

    def test_a_new_job_with_the_same_id_starts_with_no_memory(self):
        e = self.ran_at_0730()
        self.move(e, DAY + "T17:00", DAY + "T09:00")
        now = DAY + "T09:10"
        apply_ok(e, {"op": "delete", "id": "remind", "base_etag": sched(e, "remind", now=now)["etag"]}, now=now)
        apply_ok(e, create_change("remind", when={"type": "once", "at": DAY + "T07:30"}), now=now)
        self.assertEqual(self.offered(e, DAY + "T09:11"), [(DAY, "07:30")])

    def test_done_from_inside_a_background_run_leaves_the_claim_to_its_script(self):
        e = self.env()
        os.makedirs(C.claim_path(e.cfg, "remind", DAY))
        with mock.patch.dict(os.environ, {"TZ": NY}):       # the time is New York time, whatever zone this machine is in
            RL.write_owner(e.cfg, "remind", DAY, R[0], "headless", C.datetime.datetime(2026, 10, 5, 7, 31), extra=dict(RL._pid_record(os.getpid()), once=DAY + "T07:30"))
        self.move(e, DAY + "T07:40", DAY + "T07:33")
        e.run([sys.executable, CLI, "done", "remind", DAY], CHRONOS_NOW=DAY + "T07:41", TZ=NY)
        self.assertEqual(self.claim(e, R[1], DAY + "T07:42")["ok"], False)          # still going: no second run beside it
        e.run([sys.executable, CLI, "release", "remind", DAY], CHRONOS_NOW=DAY + "T07:43", TZ=NY)
        self.assertEqual(self.offered(e, DAY + "T07:44"), [(DAY, "07:40")])


class EveryOrder(Base):
    """Every order of three edits, each with or without a run after it, against a plain rule: a one-shot is done when a run of its date ran as
    this very one-shot or started at or after its time; a daily job is done for a day that had a run."""

    TARGETS = [DAY + "T07:30", DAY + "T09:20", DAY + "T17:00", "2026-10-06T07:30", {"type": "daily", "time": "07:30"}, {"type": "daily", "time": "18:00"}]

    def test_every_order(self):
        old = {k: os.environ.get(k) for k in ("CHRONOS_NOW", "CHRONOS_TEST_MODE", "TZ")}
        self.addCleanup(lambda: ([os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v) for k, v in old.items()], time.tzset()))
        os.environ.update(CHRONOS_TEST_MODE="1", TZ=NY)
        time.tzset()
        e = self.env()
        with open(e.cfg["jobs_file"]) as fh:
            clean = fh.read()
        n = 0
        for first in ("06:00", "07:31", None):
            for a, b, c in itertools.product(self.TARGETS, repeat=3):
                if a == b or b == c:
                    continue
                for run2 in (False, True):
                    n += 1
                    self.one(e, clean, first, (a, b, c), run2, n)

    def at(self, hhmm):
        os.environ["CHRONOS_NOW"] = DAY + "T" + hhmm
        return C.now()

    def run_now(self, e, hhmm, n, runs, when):
        at = self.at(hhmm)
        rid = "r_01JABCDEFGHJKMNPQRST%06d" % (n * 2 + len(runs))
        r = RL.claim_run(e.cfg, "remind", {"run_id": rid, "runner": "session", "manual": True, "again": True}, at)
        self.assertTrue(r["ok"], r)
        self.assertTrue(RL.finish_run(e.cfg, "remind", {"run_id": rid, "status": "ok"}, at)["ok"])
        runs.append((r["ds"], when if isinstance(when, str) else None, DAY + "T" + hhmm))

    def one(self, e, clean, first, moves, run2, n):
        for f in os.listdir(e.cfg["state_dir"]) if os.path.isdir(e.cfg["state_dir"]) else []:
            if f.startswith(("ran-", "moved-", "failed-")):
                os.unlink(os.path.join(e.cfg["state_dir"], f))
        if os.path.exists(e.cfg["runs_file"]):
            os.unlink(e.cfg["runs_file"])
        with open(e.cfg["jobs_file"], "w") as fh:
            fh.write(clean)
        runs, when = [], DAY + "T07:30"
        if first:
            self.run_now(e, first, n, runs, when)
        for i, to in enumerate(moves):
            self.at("09:%02d" % (i * 2))
            job_now = next(j for j in W.read_jobs(e.cfg) if j["id"] == "remind")
            ch = {"op": "update", "id": "remind", "base_etag": C.job_etag(e.cfg, job_now),
                  "set": {"when": {"type": "once", "at": to} if isinstance(to, str) else to, "enabled": True}}
            v = W.validate_change(e.cfg, ch)
            W.apply_change(e.cfg, v["normalized"], v["expected_etag"])
            when = to
            if i == 1 and run2:
                self.run_now(e, "09:03", n, runs, when)
        fire = when if isinstance(when, str) else DAY + "T" + when["time"]
        ds, now = fire[:10], DAY + "T09:04"
        if isinstance(when, str):
            done = any(d == ds and (o == when or s >= fire) for d, o, s in runs)
        else:
            done = any(d == ds for d, _o, _s in runs)
        what = (first, moves, run2, runs)
        self.assertEqual(any(x[:16] == fire for x in v["preview"]["next_runs"]), fire > now and not done, what)
        due_at = C.datetime.datetime.fromisoformat(max(fire, now)) + C.datetime.timedelta(minutes=1)
        os.environ["CHRONOS_NOW"] = due_at.strftime("%Y-%m-%dT%H:%M")
        r = RL.claim_run(e.cfg, "remind", {"run_id": R[4], "ds": ds, "runner": "session"}, due_at)
        self.assertEqual(r.get("reason", "ok"), "already_done" if done else "ok", what)
        if r["ok"]:
            C.remove_claim(C.claim_path(e.cfg, "remind", ds))


class WebForm(Base):
    def test_the_web_ui_form_frees_the_day_too(self):
        # the UI server runs on the real clock, so the one-shot is tomorrow's: a Run now spent its date, and the owner moves its time
        day = (C.datetime.datetime.now(C.zone_info()) + C.datetime.timedelta(days=1)).strftime("%Y-%m-%d")
        e = Env([job("remind", once=day + "T07:30", time="07:30", days="daily")])
        self.addCleanup(e.cleanup)
        ran = os.path.join(e.cfg["state_dir"], "ran-remind-" + day)
        os.makedirs(e.cfg["state_dir"], exist_ok=True)
        open(ran, "w").close()
        ui = UIServer(e)
        try:
            st, r = ui.req("POST", "/api/jobs/remind/schedule", {"name": "Renamed"})
            self.assertEqual((st, os.path.exists(ran)), (200, True), r)
            st, r = ui.req("POST", "/api/jobs/remind/schedule", {"once": day + "T17:00", "enabled": True})
            self.assertEqual((st, os.path.exists(ran)), (200, False), r)
            self.assertIn(day + "T17:00", json.dumps(r["job"]["next_fires"]))
        finally:
            ui.stop()


class HeadlessRun(unittest.TestCase):
    """The background run script: moved to a later time the same day while its run is going."""

    def _run(self, move_to, fake_mode="ok", before_open=False):
        slow = tempfile.NamedTemporaryFile("w", suffix=".sh", delete=False)
        slow.write('#!/bin/bash\nuntil [ -e "$GO" ]; do sleep 0.05; done\n%s\nexec "$REAL_FAKE" "$@"\n' % ("exit 3" if fake_mode == "fail" else ""))
        slow.close()
        os.chmod(slow.name, 0o755)
        self.addCleanup(os.unlink, slow.name)
        one = dict(time="15:00", days="daily")
        e = Env([job("remind", once=DAY + "T15:00", **one)], claude_bin=slow.name)
        self.addCleanup(e.cleanup)
        go = os.path.join(e.tmp, "go")                       # the owner has made the edit: the run may end
        env = dict(CHRONOS_NOW=DAY + "T15:15", REAL_FAKE=FAKE, GO=go)
        e.run([sys.executable, CLI, "claim", "remind", DAY], **env)
        if before_open:
            e.set_jobs([job("remind", once=move_to, **one)])
        p = subprocess.Popen(["/bin/bash", os.path.join(ROOT, "bin", "chronos-run.sh"), "remind", DAY], env=e.env(**env),
                             stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        path, end, seen = C.owner_path(e.cfg, "remind", DAY), time.monotonic() + 30, False
        while time.monotonic() < end and p.poll() is None and not seen:
            try:
                with open(path) as fh:
                    seen = "once" in json.load(fh)
            except (OSError, ValueError):
                time.sleep(0.05)
        self.assertTrue(seen, "the run never wrote its owner file")
        if move_to and not before_open:
            e.set_jobs([job("remind", once=move_to, **one)])
        open(go, "w").close()
        out, _ = p.communicate(timeout=60)
        left = [n for n in os.listdir(e.cfg["state_dir"]) if re.match(r"(ran|failed|stalled|claim)-remind-", n)]
        with open(e.cfg["jobs_file"]) as fh:
            on = json.load(fh)[0]["enabled"]
        return e, out, sorted(left), on

    def test_moved_during_the_run_is_due_at_the_new_time(self):
        for mode, word in (("ok", "OK remind"), ("fail", "FAIL remind")):
            e, out, left, on = self._run(DAY + "T17:00", mode)
            self.assertIn(word, out)
            self.assertEqual((left, on), ([], True), out)
            self.assertEqual(e.due(DAY + "T16:59")[1], [])
            self.assertEqual(e.due(DAY + "T17:00")[1], ["remind|" + DAY], out)

    def test_moved_between_the_claim_and_the_run_is_due_at_the_new_time(self):
        e, out, left, on = self._run(DAY + "T17:00", before_open=True)
        self.assertEqual((left, on), ([], True), out)
        self.assertEqual(e.due(DAY + "T17:00")[1], ["remind|" + DAY], out)

    def test_not_moved_never_runs_twice(self):
        for mode, kind in (("ok", "ran"), ("fail", "failed")):
            e, out, left, on = self._run(None, mode)
            self.assertEqual((left, on), (["%s-remind-%s" % (kind, DAY)], mode == "fail"), out)
            self.assertEqual(e.due(DAY + "T15:30")[1], [])

    def test_a_claim_taken_right_after_the_release_is_left_alone(self):
        # the wrapper stands for the python every step runs: as soon as `chronos release` is done, another run takes the claim
        wrap = tempfile.NamedTemporaryFile("w", suffix=".sh", delete=False)
        wrap.write('#!/bin/bash\n"%s" "$@"; rc=$?\ncase " $* " in *" release remind "*) mkdir "$NEXT_CLAIM" && echo "{}" > "$NEXT_CLAIM.owner.json" ;; esac\nexit $rc\n' % sys.executable)
        wrap.close()
        os.chmod(wrap.name, 0o755)
        self.addCleanup(os.unlink, wrap.name)
        e = Env([job("remind", once=DAY + "T15:00", time="15:00", days="daily")])
        self.addCleanup(e.cleanup)
        env = dict(CHRONOS_NOW=DAY + "T15:15", CHRONOS_POLL_S="1")
        e.run([sys.executable, CLI, "claim", "remind", DAY], **env)
        cp = C.claim_path(e.cfg, "remind", DAY)
        r = e.run(["/bin/bash", os.path.join(ROOT, "bin", "chronos-run.sh"), "remind", DAY], TALOS_PYTHON=wrap.name, NEXT_CLAIM=cp, **env)
        self.assertIn("OK remind", r.stdout, r.stdout + r.stderr)
        self.assertTrue(os.path.isdir(cp) and os.path.exists(cp + ".owner.json"), "the next run's claim was removed")

    def test_a_launch_stall(self):
        for moved in (False, True):
            one = dict(time="15:00", days="daily")
            e = Env([job("remind", once=DAY + "T15:00", **one)], launch_timeout_s=2)
            self.addCleanup(e.cleanup)
            env = dict(CHRONOS_NOW=DAY + "T15:15", CHRONOS_POLL_S="1", FAKE_MODE="hang")
            e.run([sys.executable, CLI, "claim", "remind", DAY], **env)
            p = subprocess.Popen(["/bin/bash", os.path.join(ROOT, "bin", "chronos-run.sh"), "remind", DAY], env=e.env(**env),
                                 stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
            self.assertTrue(e.wait_for(lambda: os.path.exists(C.owner_path(e.cfg, "remind", DAY))))
            if moved:
                e.set_jobs([job("remind", once=DAY + "T17:00", **one)])
            out, _ = p.communicate(timeout=60)
            self.assertIn("STALLED remind", out)
            self.assertFalse(os.path.isdir(C.claim_path(e.cfg, "remind", DAY)))
            self.assertEqual(os.path.exists(C.stalled_path(e.cfg, "remind", DAY)), not moved, out)
            at = DAY + ("T17:00" if moved else "T15:30")
            self.assertEqual(e.due(at)[1], [])                       # background runs are blocked until Retry
            os.unlink(e.cfg["blocked_file"])
            self.assertEqual(e.due(at)[1], ["remind|" + DAY] if moved else [])


if __name__ == "__main__":
    unittest.main(verbosity=2)
