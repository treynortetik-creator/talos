#!/usr/bin/env python3
"""A headless block tells the owner once (and again on later ticks only until it went out); a stall that is really the plan's usage
limit is recorded as usage_limited and does not block every headless run."""
import datetime
import json
import os
import sys
import time
import unittest
import warnings

warnings.simplefilter("ignore", ResourceWarning)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from api_helpers import *  # noqa: E402,F401,F403
import chronos_runlog as RL  # noqa: E402

D = "2026-10-05"


class Stalls(unittest.TestCase):
    """FAKE_MODE=hang makes no output and no CPU; launch_timeout_s=2 and a 1 s poll make that a stall in about 3 s."""

    def setup_job(self, **kw):
        self.e = Env([job("alpha", time="09:00", **kw)], notify=True, launch_timeout_s=2)
        self.addCleanup(self.e.cleanup)
        self.st = self.e.cfg["state_dir"]
        self.p = lambda *a: os.path.join(self.st, *a)
        self.fail_flag = os.path.join(self.e.tmp, "notify-fails")
        notify_sh = os.path.join(self.e.tmp, "notify.sh")
        with open(notify_sh, "w") as fh:
            fh.write('#!/bin/bash\n[ -e "%s" ] && exit 1\necho "${CHRONOS_JOB:-none}|${CHRONOS_EVENT:-}|$1" >> "%s"\n' % (self.fail_flag, self.e.notify_file))

    def tick(self, at="T09:15", **extra):
        return self.e.run(["/bin/bash", TICK], CHRONOS_NOW=D + at, **extra)

    def notes(self):
        return open(self.e.notify_file).read().splitlines() if os.path.exists(self.e.notify_file) else []

    def block_notes(self):
        return [n for n in self.notes() if "|headless_blocked|" in n]

    def test_stall_releases_claim_and_retries_owner_notice_once(self):
        self.setup_job()
        open(self.fail_flag, "w").close()
        self.tick(FAKE_MODE="hang")
        self.assertTrue(self.e.wait_for(lambda: os.path.exists(self.e.cfg["blocked_file"]), 30))
        self.e.idle()
        self.assertFalse(os.path.exists(self.p("claim-alpha-" + D)))
        self.assertTrue(os.path.exists(self.p("stalled-alpha-" + D)))
        self.assertFalse(os.path.exists(self.p("failed-alpha-" + D)))
        block = json.load(open(self.e.cfg["blocked_file"]))
        self.assertEqual((block["reason"], block["id"], block["ds"]), ("launch_stalled", "alpha", D))
        row = [json.loads(line) for line in open(self.e.cfg["runs_file"])][-1]
        self.assertEqual((row["status"], row["run_id"]), ("launch_stalled", block["run_id"]))
        self.assertEqual(self.block_notes(), [])
        os.remove(self.fail_flag)
        self.tick("T09:25")
        self.assertTrue(self.e.wait_for(lambda: len(self.block_notes()) == 1, 30), self.notes())
        self.assertEqual(self.block_notes()[0].split("|")[0], "none")
        self.tick("T09:30")
        self.e.idle()
        self.assertEqual(len(self.block_notes()), 1, "the line went out again")

    def limited(self):
        self.tick(FAKE_MODE="hang_limited", FAKE_RATE_FILE=self.e.cfg["rate_file"], FAKE_RESETS_IN="7200")

    def test_the_tick_waits_out_the_hold_and_the_job_runs_again_after_the_reset(self):
        self.setup_job()
        open(self.fail_flag, "w").close()
        self.tick(FAKE_MODE="limited")
        hold = self.p("limited-alpha")
        self.assertTrue(self.e.wait_for(lambda: os.path.exists(hold), 30))
        starts = lambda: open(self.e.fake_log).read().count("TASK-BODY-alpha")
        self.assertEqual(starts(), 1)
        self.tick("T09:20", FAKE_MODE="ok")
        self.e.idle()
        self.assertEqual(starts(), 1, "the job started again before the reset")
        self.assertEqual([n["outcome"] for n in snap(self.e)["unsent"]], ["retry"])
        with open(hold, "w") as fh:                 # the reset has passed
            fh.write(str(int(time.time()) - 5))
        self.tick("T09:25", FAKE_MODE="ok")
        self.assertTrue(self.e.wait_for(lambda: starts() == 2, 30), "the job did not run after the hold ended")

    def test_a_one_time_job_past_its_window_is_not_lost_silently(self):
        self.setup_job(days="weekdays", once=D + "T09:00", catchup_min=30)
        self.limited()
        self.assertTrue(self.e.wait_for(lambda: any(n.startswith("alpha|") for n in self.notes()), 30))
        self.assertNotIn("unsent", snap(self.e))
        enabled = [j for j in json.load(open(self.e.cfg["jobs_file"])) if j["id"] == "alpha"][0]["enabled"]
        self.assertTrue(enabled, "the one-time job switched itself off without having run")

    def test_the_verdict_per_kind(self):
        self.setup_job(catchup_min=60)
        j = job("alpha", time="09:00", catchup_min=60)
        at = datetime.datetime(2026, 10, 5, 9, 15)
        v = lambda kind, hold, ds=D: RL.retry_verdict(self.e.cfg, j, ds, kind, hold, at)
        self.assertEqual(v("schedule", 600), "retry")
        self.assertEqual(v("schedule", 7200), "late")
        self.assertEqual(v("event", 600), "event")
        self.assertEqual(v("schedule", 600, D + "T0917"), "manual")        # a Run now key is never replayed by the tick


class SignInFailures(unittest.TestCase):
    def setUp(self):
        self.e = Env([job("alpha", time="09:00")])

    def tearDown(self):
        self.e.cleanup()

    def run_job(self, mode, at="T09:15"):
        self.e.run(["/bin/bash", TICK], CHRONOS_NOW=D + at, FAKE_MODE=mode)
        self.assertTrue(self.e.wait_for(lambda: os.path.exists(self.e.cfg["runs_file"]), 30), "no run row")
        self.assertTrue(self.e.wait_for(lambda: not os.path.isdir(os.path.join(self.e.cfg["state_dir"], "claim-alpha-" + D)), 20))
        return [json.loads(l) for l in open(self.e.cfg["runs_file"])][-1]

    def test_a_login_failure_says_the_sign_in_was_not_found_and_not_a_permission_problem(self):
        row = self.run_job("notlogged")
        self.assertEqual((row["status"], row["ok"], row.get("reason")), ("failed", False, "not_signed_in"))

    def test_a_successful_run_whose_answer_says_run_login_is_not_called_a_missing_sign_in(self):
        row = self.run_job("loginwords")
        self.assertNotEqual(row.get("reason"), "not_signed_in")


if __name__ == "__main__":
    unittest.main()
