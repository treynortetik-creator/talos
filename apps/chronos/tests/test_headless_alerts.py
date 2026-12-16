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
from test_api_tick import blocked  # noqa: E402
import chronos_runlog as RL  # noqa: E402

D = "2026-10-05"


class Stalls(unittest.TestCase):
    """FAKE_MODE=hang makes no output and no CPU; launch_timeout_s=2 and a 1 s poll make that a stall in about 3 s."""

    def setUp(self):
        self.e = None
        self.rebuild([job("alpha", time="09:00")])

    def rebuild(self, jobs, notify=True, **cfg):
        if self.e is not None:
            self.e.cleanup()
        self.e = Env(jobs, notify=notify, **dict(dict(launch_timeout_s=2), **cfg))
        self.st = self.e.cfg["state_dir"]
        self.p = lambda *a: os.path.join(self.st, *a)
        self.fail_flag = os.path.join(self.e.tmp, "notify-fails")
        notify_sh = os.path.join(self.e.tmp, "notify.sh")
        if notify:
            with open(notify_sh, "w") as fh:     # the line is recorded as job|event|text; it fails while the flag file is there
                fh.write('#!/bin/bash\n[ -e "%s" ] && exit 1\necho "${CHRONOS_JOB:-none}|${CHRONOS_EVENT:-}|$1" >> "%s"\n' % (self.fail_flag, self.e.notify_file))
        self.chronos_log = os.path.join(self.e.cfg["logs_dir"], "chronos.log")

    def tearDown(self):
        self.e.cleanup()

    def tick(self, at="T09:15", **extra):
        return self.e.run(["/bin/bash", TICK], CHRONOS_NOW=D + at, **extra)

    def notes(self):
        return open(self.e.notify_file).read().splitlines() if os.path.exists(self.e.notify_file) else []

    def block_notes(self):
        return [n for n in self.notes() if "|headless_blocked|" in n]

    def stalled(self, **extra):
        self.tick(FAKE_MODE="hang", **extra)
        self.assertTrue(self.e.wait_for(lambda: blocked(self.e) is not None, 30), "no block")
        self.assertTrue(self.e.wait_for(lambda: not os.path.isdir(self.p("claim-alpha-" + D))), "claim kept")

    # ---- a block tells the owner, once
    def test_a_block_posts_one_plain_line_to_the_owners_own_thread(self):
        self.stalled()
        self.assertTrue(self.e.wait_for(lambda: len(self.block_notes()) == 1, 30), self.notes())
        job_, event, text = self.block_notes()[0].split("|", 2)
        self.assertEqual(job_, "none", "the line must not name a job, or it lands in that job's own thread")
        for word in ("paused", "Retry"):
            self.assertIn(word, text)
        self.assertIn(D, text)
        self.assertNotIn("headless.blocked", text)

    def test_a_failed_send_is_tried_again_on_later_ticks_until_it_goes_out_once(self):
        open(self.fail_flag, "w").close()
        self.stalled()
        time.sleep(1)
        self.assertEqual(self.block_notes(), [])
        self.assertTrue(self.e.wait_for(lambda: "headless_blocked" in open(self.chronos_log).read(), 20), "the failed send was not logged")
        self.tick("T09:20")                                   # still failing: nothing out, nothing lost
        time.sleep(1)
        self.assertEqual(self.block_notes(), [])
        os.remove(self.fail_flag)
        self.tick("T09:25")
        self.assertTrue(self.e.wait_for(lambda: len(self.block_notes()) == 1, 30), self.notes())
        for at in ("T09:30", "T09:35"):
            self.tick(at)
        time.sleep(2)
        self.assertEqual(len(self.block_notes()), 1, "the line went out again")

    def test_a_new_block_after_a_retry_is_told_again(self):
        self.stalled()
        self.assertTrue(self.e.wait_for(lambda: len(self.block_notes()) == 1, 30))
        os.remove(self.e.cfg["blocked_file"])                  # what a successful Retry does
        with open(self.e.cfg["blocked_file"], "w") as fh:
            fh.write('{"reason": "launch_stalled", "since": "2026-10-05T11:00:00-07:00", "id": "alpha", "ds": "%s", "run_id": null}' % D)
        self.tick("T11:05")
        self.assertTrue(self.e.wait_for(lambda: len(self.block_notes()) == 2, 30), self.notes())

    # ---- a stall that is the plan's limit
    RUN_KEYS = {"run_id", "ds", "started_at", "runner", "trigger", "status", "duration_s", "ended_at", "cost_usd", "summary", "late_note", "has_report"}
    OLD_STATUSES = {"running", "ok", "failed", "timed_out", "launch_stalled", "session_ended", "skipped"}   # packages/protocol RunStatus, as an older Talos reads it

    def limited(self, at="T09:15", **extra):
        self.tick(at, FAKE_MODE="hang_limited", FAKE_RATE_FILE=self.e.cfg["rate_file"], **extra)
        self.assertTrue(self.e.wait_for(lambda: os.path.exists(self.e.cfg["runs_file"]), 30), "no run row")
        return [json.loads(l) for l in open(self.e.cfg["runs_file"])][-1]

    def hold_file(self):
        return self.p("limited-alpha")

    def hold_left(self):
        self.assertTrue(self.e.wait_for(lambda: os.path.exists(self.hold_file()), 30), "no hold written")
        return float(open(self.hold_file()).read().strip()) - time.time()

    def reset_state(self):
        for f in (self.e.cfg["blocked_file"], self.e.cfg["rate_file"], self.e.cfg["runs_file"], self.p("stalled-alpha-" + D), self.hold_file()):
            if os.path.exists(f):
                os.remove(f)

    def test_a_usage_limited_run_keeps_a_status_every_older_reader_accepts(self):
        row = self.limited(FAKE_RESETS_IN="7200")
        self.assertEqual((row["status"], row["ok"], row.get("reason")), ("launch_stalled", False, "usage_limited"))
        run = RL.schedule_run(self.e.cfg, row)
        self.assertIn(run["status"], self.OLD_STATUSES)
        self.assertLessEqual(set(run), self.RUN_KEYS, "a key the protocol's strict ScheduleRun does not know")
        self.assertIn("usage limit", run["summary"])
        self.assertLessEqual(len(run["summary"]), 280)
        self.assertEqual(RL.closed_run(self.e.cfg, row["run_id"])["run_id"], row["run_id"])
        self.assertIsNone(blocked(self.e))
        self.assertFalse(os.path.exists(self.p("stalled-alpha-" + D)))
        self.assertEqual(self.block_notes(), [])
        self.assertTrue(self.e.wait_for(lambda: any("usage limit" in n for n in self.notes()), 30), self.notes())

    def test_a_usage_limited_day_is_not_missed_once_its_window_has_closed(self):
        self.limited(FAKE_RESETS_IN="7200", FAKE_RATE_TYPE="five_hour")      # 09:15, rests until about 11:15; the window closes at 12:00
        self.hold_left()
        self.assertTrue(self.e.wait_for(lambda: not os.path.isdir(self.p("claim-alpha-" + D)), 20))
        job_ = json.load(open(self.e.cfg["jobs_file"]))[0]
        at = datetime.datetime(2026, 10, 5, 12, 30)
        self.assertNotEqual(C.day_state(self.e.cfg, job_, at.date(), at), "missed")
        out, _ = api(self.e, ["snapshot"], now=D + "T12:30")
        sched = [x for x in out["schedules"] if x["id"] == "alpha"][0]
        self.assertNotEqual(sched["today"], "missed")
        self.assertEqual(sched["last_run"]["status"], "launch_stalled")
        self.assertIn("usage limit", sched["last_run"]["summary"])
        # a day with no run at all is still missed (control)
        os.remove(self.p("usagelimit-alpha-" + D))
        out, _ = api(self.e, ["snapshot"], now=D + "T12:30")
        self.assertEqual([x for x in out["schedules"] if x["id"] == "alpha"][0]["today"], "missed")

    def test_a_usage_limited_slot_of_a_times_job_is_not_missed_either(self):
        self.rebuild([job("alpha", time="09:00", times=["09:00"], catchup_min=60)])
        self.limited(FAKE_RESETS_IN="7200", FAKE_RATE_TYPE="five_hour")
        self.hold_left()
        self.assertTrue(self.e.wait_for(lambda: not [n for n in os.listdir(self.st) if n.startswith("claim-")], 20))
        job_ = json.load(open(self.e.cfg["jobs_file"]))[0]
        at = datetime.datetime(2026, 10, 5, 12, 30)
        self.assertNotEqual(C.day_state(self.e.cfg, job_, at.date(), at), "missed")

    def test_the_hold_follows_only_the_rejected_window_and_is_capped(self):
        H, DAY = 3600, 86400
        cases = (("five hour rejected, weekly reset is far", dict(FAKE_RATE_TYPE="five_hour", FAKE_RESETS_IN=str(2 * H), FAKE_SEVEN_RESETS_IN=str(5 * DAY)), 2 * H + 60),
                 ("five hour reset implausibly far is capped at 6 h", dict(FAKE_RATE_TYPE="five_hour", FAKE_RESETS_IN=str(20 * H)), 6 * H),
                 ("weekly rejected follows the weekly reset", dict(FAKE_RATE_TYPE="seven_day", FAKE_RESETS_IN=str(H), FAKE_SEVEN_RESETS_IN=str(3 * DAY)), 3 * DAY + 60),
                 ("weekly reset implausibly far is capped at 8 days", dict(FAKE_RATE_TYPE="seven_day", FAKE_SEVEN_RESETS_IN=str(30 * DAY)), 8 * DAY),
                 ("an untyped record uses the nearest reset, never the farthest", dict(FAKE_RESETS_IN=str(2 * H), FAKE_SEVEN_RESETS_IN=str(5 * DAY)), 2 * H + 60))
        for name, extra, want in cases:
            with self.subTest(name):
                self.reset_state()
                self.limited(**extra)
                left = self.hold_left()
                self.assertTrue(want - 120 < left <= want + 5, "%s: held %d s, wanted about %d" % (name, left, want))
                self.assertTrue(self.e.wait_for(lambda: not os.path.isdir(self.p("claim-alpha-" + D)), 20))

    def test_the_hold_is_no_run_claim_so_run_now_and_updates_are_not_refused(self):
        self.limited(FAKE_RESETS_IN="7200")
        self.hold_left()
        self.assertTrue(self.e.wait_for(lambda: not os.path.isdir(self.p("claim-alpha-" + D)), 20), "a claim still stands")
        self.assertEqual(self.e.run([sys.executable, CLI, "busy"]).stdout.strip(), "", "a held job counts as busy for an update")
        out, _ = api(self.e, ["start", "alpha"], {"again": False}, now=D + "T09:20")
        self.assertTrue(out.get("ok"), out)
        self.assertTrue(self.e.wait_for(lambda: os.path.exists(self.p("ran-alpha-" + D + "T0920")) or any(n.startswith("ran-alpha") for n in os.listdir(self.st)), 30), "Run now did not run")

    def test_the_tick_waits_out_the_hold_and_the_job_runs_again_after_the_reset(self):
        self.limited(FAKE_RESETS_IN="7200")
        self.hold_left()
        starts = lambda: open(self.e.fake_log).read().count("TASK-BODY-alpha")
        self.assertEqual(starts(), 1)
        self.tick("T09:20", FAKE_MODE="ok")
        time.sleep(1.5)
        self.assertEqual(starts(), 1, "the job started again before the reset")
        with open(self.hold_file(), "w") as fh:                 # the reset has passed
            fh.write(str(int(time.time()) - 5))
        self.tick("T09:25", FAKE_MODE="ok")
        self.assertTrue(self.e.wait_for(lambda: starts() == 2, 30), "the job did not run after the hold ended")

    def test_the_limit_text_in_the_runs_output_is_evidence_too_and_is_held_for_an_hour_without_a_reset_time(self):
        for name, text in (("claude's usage-limit line", "Claude usage limit reached. Your limit will reset at 9pm."),
                           ("the hit-your-limit line", "You've hit your limit - resets 3pm"),
                           ("the five hour line", "5-hour limit reached - resets 9pm")):
            with self.subTest(name):
                self.reset_state()
                self.tick(FAKE_MODE="hang_text", FAKE_ERR_TEXT=text)
                self.assertTrue(self.e.wait_for(lambda: os.path.exists(self.e.cfg["runs_file"]), 30), "no run row")
                row = [json.loads(l) for l in open(self.e.cfg["runs_file"])][-1]
                self.assertEqual((row["status"], row.get("reason")), ("launch_stalled", "usage_limited"))
                self.assertIsNone(blocked(self.e))
                self.assertTrue(3500 < self.hold_left() <= 3660)
                self.assertTrue(self.e.wait_for(lambda: not os.path.isdir(self.p("claim-alpha-" + D)), 20))

    def test_other_tools_rate_limit_words_are_not_evidence(self):
        for name, text in (("gh", "gh: API rate limit exceeded for user ID 1. (HTTP 403)"),
                           ("an mcp server", "mcp server 'tickets' failed: rate limit exceeded, retry in 30s"),
                           ("a usage limit of another service", "billing: usage limit exceeded for this API key")):
            with self.subTest(name):
                self.reset_state()
                self.tick(FAKE_MODE="hang_text", FAKE_ERR_TEXT=text)
                self.assertTrue(self.e.wait_for(lambda: blocked(self.e) is not None, 30), name + ": a launch stall was not blocked")
                self.assertFalse(os.path.exists(self.hold_file()))
                self.assertTrue(self.e.wait_for(lambda: not os.path.isdir(self.p("claim-alpha-" + D)), 20))

    def test_no_evidence_is_todays_behaviour_the_block(self):
        for name, extra in (("an old rejected record", dict(FAKE_CAPTURED="1000000")), ("a warning that is not a rejection", dict(FAKE_RATE_STATUS="allowed_warning", FAKE_UTIL="0.97")),
                            ("no record at all", None)):
            with self.subTest(name):
                for f in (self.e.cfg["blocked_file"], self.e.cfg["rate_file"], self.p("stalled-alpha-" + D)):
                    if os.path.exists(f):
                        os.remove(f)
                if extra is None:
                    self.tick(FAKE_MODE="hang")
                else:
                    self.tick(FAKE_MODE="hang_limited", FAKE_RATE_FILE=self.e.cfg["rate_file"], **extra)
                self.assertTrue(self.e.wait_for(lambda: blocked(self.e) is not None, 30), name + ": no block")
                self.assertTrue(self.e.wait_for(lambda: not os.path.isdir(self.p("claim-alpha-" + D))))


    # ---- one block, one line (R1-7)
    def test_one_continuous_block_is_told_once_across_two_stalling_jobs_and_failed_retries(self):
        self.rebuild([job("alpha", time="09:00"), job("beta", time="09:00")])
        self.tick(FAKE_MODE="hang")                            # both jobs are due at once and both stall
        self.assertTrue(self.e.wait_for(lambda: blocked(self.e) is not None, 30), "no block")
        self.assertTrue(self.e.wait_for(lambda: not [d for d in os.listdir(self.st) if d.startswith("claim-")], 40), "claims kept")
        self.assertTrue(self.e.wait_for(lambda: len(self.block_notes()) >= 1, 30), self.notes())
        first = blocked(self.e)
        for i, at in enumerate(("T09:20", "T09:25", "T09:30")):
            self.tick(at, FAKE_MODE="hang")
            # what a failed Retry does: it writes the block again, from a later clock
            r = self.e.run([sys.executable, "-c", "import chronoslib as C, chronos_runlog as RL, datetime; "
                            "RL.write_block(C.load_config(), datetime.datetime(2026,10,5,9,%d), 'beta', '%s', None, 'probe', tcc_suspected=True)" % (20 + 5 * i, D)],
                           PYTHONPATH=os.path.join(ROOT, "lib"), CHRONOS_NOW=D + at)
            self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(blocked(self.e)["since"], first["since"], "a failed retry moved the block's start")
        self.assertEqual(blocked(self.e)["id"], first["id"])
        time.sleep(2)
        self.assertEqual(len(self.block_notes()), 1, self.block_notes())
        # cleared, then a new block even in the same second: told again
        os.remove(self.e.cfg["blocked_file"])
        self.tick("T10:00")
        time.sleep(1)
        with open(self.e.cfg["blocked_file"], "w") as fh:
            json.dump({"reason": "launch_stalled", "since": first["since"], "id": "beta", "ds": D, "run_id": None}, fh)
        self.tick("T10:05")
        self.assertTrue(self.e.wait_for(lambda: len(self.block_notes()) == 2, 30), self.notes())

    # ---- the words say only what is true (R1-3)
    def stall_note(self):
        self.assertTrue(self.e.wait_for(lambda: any("usage limit" in n for n in self.notes()), 30), self.notes())
        return [n for n in self.notes() if "usage limit" in n][-1].split("|", 2)[2]

    def test_a_clock_job_inside_its_window_is_told_it_will_run_again(self):
        self.limited(FAKE_RESETS_IN="900")                     # resets in 15 min, the window runs to 12:00
        text = self.stall_note()
        self.assertIn("run again by itself", text)
        self.assertNotIn("Run now", text)

    def test_a_clock_job_whose_window_ends_before_the_reset_is_not_promised_a_retry(self):
        self.rebuild([job("alpha", time="09:00", catchup_min=30)])
        row = self.limited(FAKE_RESETS_IN="7200")              # the window ended at 09:30
        text = self.stall_note()
        self.assertNotIn("run again by itself", text)
        self.assertIn("Run now", text)
        self.assertIn("will not run by itself", RL.schedule_run(self.e.cfg, row)["summary"], "the run's own row must say it is not coming back")

    def test_a_one_time_job_past_its_window_is_not_lost_silently(self):
        self.rebuild([job("alpha", time="09:00", days="weekdays", once=D + "T09:00", catchup_min=30)])
        row = self.limited(FAKE_RESETS_IN="7200")
        text = self.stall_note()
        self.assertIn("one-time", text)
        self.assertIn("Run now", text)
        self.assertNotIn("run again by itself", text)
        self.assertIn("will not run by itself", RL.schedule_run(self.e.cfg, row)["summary"])
        enabled = [j for j in json.load(open(self.e.cfg["jobs_file"])) if j["id"] == "alpha"][0]["enabled"]
        self.assertTrue(enabled, "the one-time job switched itself off without having run")

    def test_the_verdict_per_kind(self):
        j = job("alpha", time="09:00", catchup_min=60)
        at = datetime.datetime(2026, 10, 5, 9, 15)
        v = lambda kind, hold, ds=D: RL.retry_verdict(self.e.cfg, j if kind != "event" else j, ds, kind, hold, at)
        self.assertEqual(v("schedule", 600), "retry")
        self.assertEqual(v("schedule", 7200), "late")
        self.assertEqual(v("event", 600), "event")
        self.assertEqual(v("schedule", 600, D + "T0917"), "manual")        # a Run now key is never replayed by the tick

    # ---- a failed marker write does not repeat the line every tick (R1-5)
    def test_a_marker_that_cannot_be_written_logs_once_and_backs_off(self):
        os.makedirs(os.path.join(self.e.cfg["home_dir"], "headless.blocked.notified"))   # a directory where the marker file goes
        self.stalled()
        self.assertTrue(self.e.wait_for(lambda: len(self.block_notes()) == 1, 30), self.notes())
        for at in ("T09:20", "T09:25", "T09:30", "T09:35"):
            self.tick(at)
        time.sleep(2)
        self.assertEqual(len(self.block_notes()), 1, "the line was sent again on a later tick: %s" % self.block_notes())
        self.assertEqual(open(self.chronos_log).read().count("NOTIFY-MARKER-FAILED"), 1)

    # ---- a send that cannot happen is not a sent line (R1-6)
    def test_no_notify_command_is_logged_as_not_told_and_does_not_log_every_tick(self):
        self.rebuild([job("alpha", time="09:00")], notify=False)
        self.stalled()
        self.assertTrue(self.e.wait_for(lambda: "NOTIFY-UNCONFIGURED" in open(self.chronos_log).read(), 30), "not said")
        for at in ("T09:20", "T09:25"):
            self.tick(at)
        time.sleep(2)
        log = open(self.chronos_log).read()
        self.assertEqual(log.count("NOTIFY-UNCONFIGURED"), 1)
        self.assertNotIn("NOTIFY-FAILED", log)
        self.assertFalse(os.path.exists(os.path.join(self.e.cfg["home_dir"], "headless.blocked.notified")), "marked as told when nothing was sent")

    def test_chronos_notify_strict_tells_a_missing_command_and_a_broken_config_apart(self):
        notify = os.path.join(ROOT, "bin", "chronos-notify")
        run = lambda strict, **extra: self.e.run(["/bin/bash", notify, "hello"], **dict(extra, **({"CHRONOS_NOTIFY_STRICT": "1"} if strict else {})))
        self.rebuild([job("alpha")], notify=False)
        self.assertEqual(run(False).returncode, 0, "the lenient call changed")
        self.assertEqual(run(True).returncode, 4, "no command set must not read as sent")
        bad = os.path.join(self.e.tmp, "broken.json")
        open(bad, "w").write("{not json")
        self.assertEqual(run(False, CHRONOS_CONFIG=bad).returncode, 0, "the lenient call changed")
        self.assertEqual(run(True, CHRONOS_CONFIG=bad).returncode, 3, "an unreadable config must not read as sent")


class SignInFailures(unittest.TestCase):
    """A run that failed because Claude Code found no sign-in says so plainly (issue 1780): the owner and Main must not read it as a
    permissions problem and widen the job's permissions."""
    SAID = "sign-in was not found"

    def setUp(self):
        self.e = Env([job("alpha", time="09:00")], notify=True)
        notify_sh = os.path.join(self.e.tmp, "notify.sh")
        with open(notify_sh, "w") as fh:
            fh.write('#!/bin/bash\necho "${CHRONOS_JOB:-none}|${CHRONOS_EVENT:-}|$1" >> "%s"\n' % self.e.notify_file)

    def tearDown(self):
        self.e.cleanup()

    def run_job(self, mode, at="T09:15"):
        self.e.run(["/bin/bash", TICK], CHRONOS_NOW=D + at, FAKE_MODE=mode)
        self.assertTrue(self.e.wait_for(lambda: os.path.exists(self.e.cfg["runs_file"]), 30), "no run row")
        self.assertTrue(self.e.wait_for(lambda: not os.path.isdir(os.path.join(self.e.cfg["state_dir"], "claim-alpha-" + D)), 20))
        return [json.loads(l) for l in open(self.e.cfg["runs_file"])][-1]

    def notes(self):
        return open(self.e.notify_file).read() if os.path.exists(self.e.notify_file) else ""

    def test_a_login_failure_says_the_sign_in_was_not_found_and_not_a_permission_problem(self):
        row = self.run_job("notlogged")
        self.assertEqual((row["status"], row["ok"], row.get("reason")), ("failed", False, "not_signed_in"))
        said = RL.schedule_run(self.e.cfg, row)["summary"]
        self.assertIn(self.SAID, said)
        self.assertIn("not a permissions problem", said)
        self.assertLessEqual(len(said), 280)
        self.assertTrue(self.e.wait_for(lambda: self.SAID in self.notes(), 30), self.notes())

    def not_called_a_missing_sign_in(self, mode):
        row = self.run_job(mode)
        self.assertNotEqual(row.get("reason"), "not_signed_in")
        self.assertNotIn("summary", RL.schedule_run(self.e.cfg, row))

    def test_an_ordinary_failure_is_not_called_a_missing_sign_in(self):
        self.not_called_a_missing_sign_in("fail")

    def test_a_successful_run_whose_answer_says_run_login_is_not_called_a_missing_sign_in(self):
        row = self.run_job("loginwords")
        self.assertNotEqual(row.get("reason"), "not_signed_in")

    def test_a_tools_not_logged_into_message_with_no_result_is_not_called_a_missing_sign_in(self):
        self.not_called_a_missing_sign_in("toolnotlogged")

    def test_a_timed_out_run_is_never_called_a_missing_sign_in(self):
        a = type("A", (), {"timed_out": 1})()
        res = {"is_error": True, "result": "Not logged in \u00b7 Please run /login"}
        self.assertFalse(RL.login_failure(a, {"result": res, "parsed": 1}, "", ""))

    def test_the_pattern_is_claude_codes_phrasing(self):
        a = type("A", (), {"timed_out": 0})()
        for text, want in (("Not logged in \u00b7 Please run /login", True), ("not logged into any GitHub hosts", False),
                           ("Invalid API key \u00b7 Please run /login", True), ("you are not logged in to gh", False)):
            with self.subTest(text):
                self.assertEqual(RL.login_failure(a, {"result": None, "parsed": 0}, text, ""), want)

    def test_an_error_the_model_reported_is_not_called_a_missing_sign_in(self):
        self.not_called_a_missing_sign_in("iserror")


if __name__ == "__main__":
    unittest.main()
