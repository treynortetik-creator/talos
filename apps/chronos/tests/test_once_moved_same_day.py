#!/usr/bin/env python3
"""#2128: a one-shot whose run is done (or still going) and that the owner moves to a later time the SAME day runs at that time, once.
A one-shot that was not moved never runs twice."""
import json
import os
import sys
import tempfile
import unittest
import warnings

warnings.simplefilter("ignore", ResourceWarning)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from api_helpers import *  # noqa: E402,F401,F403

DAY = "2026-10-05"
R = ["r_01JABCDEFGHJKMNPQRSTVWXYZ%d" % i for i in range(6)]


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

    def ran_at_0730(self, **kw):
        e = self.env(**kw)
        self.assertTrue(self.claim(e, R[0], DAY + "T07:31")["ok"])
        self.finish(e, R[0], DAY + "T07:35")
        return e


class SessionRun(Base):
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


class Zone(Base):
    def test_the_same_clock_time_in_another_zone_is_another_moment(self):
        # 09:00 in London is 04:00 here in New York; the owner moves it to 09:00 here while that run is going
        at = DAY + "T09:00"
        e = self.env(once=at, time="09:00", once_zone="Europe/London")
        self.assertTrue(self.claim(e, R[0], DAY + "T04:01")["ok"])
        self.move(e, at, DAY + "T04:02")
        self.finish(e, R[0], DAY + "T04:05")
        self.assertTrue(sched(e, "remind", now=DAY + "T04:06")["enabled"])
        self.assertEqual(self.offered(e, DAY + "T09:00"), [(DAY, "09:00")])
        self.assertTrue(self.claim(e, R[1], DAY + "T09:01")["ok"])
        self.finish(e, R[1], DAY + "T09:05")
        self.assertFalse(sched(e, "remind", now=DAY + "T09:06")["enabled"])


class Undo(Base):
    """A time that did run stays run, whatever the owner moves the job to in between."""

    def not_again(self, e, now):
        self.assertEqual(self.offered(e, now), [])
        self.assertEqual(self.claim(e, R[5], now)["reason"], "already_done")

    def test_move_undone_does_not_run_the_done_time_again(self):
        e = self.ran_at_0730()
        self.move(e, DAY + "T17:00", DAY + "T09:00")
        self.assertEqual(self.move(e, DAY + "T07:30", DAY + "T09:05")["next_runs"], [])
        self.not_again(e, DAY + "T09:06")
        self.assertEqual(sched(e, "remind", now=DAY + "T09:06")["today"], "ran")

    def test_undone_while_the_second_run_is_going_and_that_run_fails(self):
        e = self.ran_at_0730()
        self.move(e, DAY + "T08:00", DAY + "T07:50")
        self.assertTrue(self.claim(e, R[1], DAY + "T08:01")["ok"])
        self.move(e, DAY + "T07:30", DAY + "T08:02")
        self.finish(e, R[1], DAY + "T08:05", "failed")
        self.move(e, DAY + "T07:30", DAY + "T08:06", name="Again")           # an edit clears today's failure
        self.assertEqual(self.offered(e, DAY + "T08:07"), [])


class HeadlessRun(unittest.TestCase):
    """The background run script: moved to a later time the same day while its run is going."""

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


if __name__ == "__main__":
    unittest.main(verbosity=2)
