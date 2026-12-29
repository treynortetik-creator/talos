#!/usr/bin/env python3
"""Held events, timeouts, simultaneous finishes and report preservation."""
import json
import os
import re
import signal
import subprocess
import sys
import threading
import time
import unittest
from unittest import mock
import warnings

warnings.simplefilter("ignore", ResourceWarning)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_chronos import Env, job, event_job, make_old, C, CLI, TICK, RUN  # noqa: E402,F401
import chronos_runlog as RL  # noqa: E402
import chronos_triggers as TR  # noqa: E402
from api_helpers import api  # noqa: E402
import chronos_write as W  # noqa: E402


def slurp(path):
    with open(path) as fh:
        return fh.read()


def jsonl(path):
    with open(path) as fh:
        return [json.loads(l) for l in fh]


def today():
    return C.day_str(C.now().date())


class HeldJobsWebhookStaysQueued(unittest.TestCase):
    """A webhook to a job that is held (its prompt differs from what was approved) used to be deleted from the queue by the tick, then
    refused by the claim. The delivery was lost. It now stays queued until the job is released, and is deleted only once it is claimed."""

    def setUp(self):
        self.e = Env([event_job("hooked", [{"type": "webhook"}])], approval_required=True)
        self.addCleanup(self.e.cleanup)
        self.st = self.e.cfg["state_dir"]

    def runs(self):
        try:
            return slurp(self.e.fake_log).count("ARGS:")
        except OSError:
            return 0

    def ran_markers(self):
        return [n for n in os.listdir(self.st) if n.startswith("ran-hooked-%s-" % today())]

    def test_a_webhook_to_a_held_job_stays_queued_and_runs_once_when_the_job_is_released(self):
        h = TR.enqueue_webhook(self.e.cfg, "hooked", '{"a": 1}', "application/json", "127.0.0.1")
        self.e.run(["/bin/bash", TICK])
        self.e.run(["/bin/bash", TICK])
        self.assertEqual(TR.queue_len(self.e.cfg, "hooked"), 1, "the delivery was deleted while the job was held")
        self.assertEqual(self.runs(), 0)
        W.approve_on_disk(self.e.cfg, "hooked", "test")                       # the owner releases the job
        self.e.run(["/bin/bash", TICK])
        self.assertTrue(self.e.wait_for(lambda: bool(self.ran_markers())), "the held delivery never ran after the release")
        self.assertEqual(self.ran_markers(), ["ran-hooked-%s-%s" % (today(), h)])
        self.assertEqual(TR.queue_len(self.e.cfg, "hooked"), 0)
        self.assertTrue(self.e.wait_for(lambda: not [n for n in os.listdir(self.st) if n.startswith("claim-hooked")]))
        self.e.run(["/bin/bash", TICK])
        self.e.run(["/bin/bash", TICK])
        self.assertEqual(self.runs(), 1, "the delivery ran twice")

    def test_a_delivery_whose_claim_is_busy_is_not_deleted(self):
        W.approve_on_disk(self.e.cfg, "hooked", "test")
        h = TR.enqueue_webhook(self.e.cfg, "hooked", "{}")
        os.makedirs(os.path.join(self.st, "claim-hooked-%s-%s" % (today(), h)))      # another run holds this event right now
        self.e.run(["/bin/bash", TICK])
        self.assertEqual(self.runs(), 0)
        self.assertEqual(TR.queue_len(self.e.cfg, "hooked"), 1, "the delivery was deleted without a claim")


D = "2026-10-05"          # a Monday


def alive(pid):
    try:
        os.kill(pid, 0)
    except OSError:
        return False
    st = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True).stdout.strip()   # POSIX ps: same on Linux and macOS
    return bool(st) and not st.startswith("Z")                                                              # a zombie is dead


class TimeoutKillsGrandchildren(unittest.TestCase):
    """When the watchdog times a run out it sent TERM to the runner and its direct children, and when the runner then exited it skipped the
    kill -9 of the rest. A grandchild that ignores TERM kept running, unwatched, after the claim was released."""

    def grandchild_survives_after_timeout(self, command):
        """Run `command` as a command job that times out after about 2 s. The command writes the pid of the process that ignores TERM to
        $PIDF. -> whether that process is still alive once the run has timed out and released its claim."""
        e = Env([job("cmd", kind="command", command=command)], timeout_min=0.03)
        self.addCleanup(e.cleanup)
        pidf = os.path.join(e.tmp, "grandchild.pid")

        def reap():     # only the pids this test started: the grandchild and its own children
            if not os.path.exists(pidf):
                return
            gp = int(slurp(pidf) or 0)
            kids = subprocess.run(["pgrep", "-P", str(gp)], capture_output=True, text=True).stdout.split()
            for p in [int(k) for k in kids] + [gp]:
                try:
                    os.kill(p, signal.SIGKILL)
                except OSError:
                    pass
        self.addCleanup(reap)
        e.run(["/bin/bash", TICK], CHRONOS_NOW=D + "T09:30", PIDF=pidf)
        failed = os.path.join(e.cfg["state_dir"], "failed-cmd-" + D)
        claim = os.path.join(e.cfg["state_dir"], "claim-cmd-" + D)
        self.assertTrue(e.wait_for(lambda: os.path.exists(failed) and not os.path.isdir(claim), 40), "the run never timed out and released its claim")
        self.assertTrue(os.path.exists(pidf), "the grandchild never started")
        gp = int(slurp(pidf))
        return not e.wait_for(lambda: not alive(gp), 5)

    def test_a_grandchild_orphaned_before_the_timeout_is_reached_by_the_group_kill(self):
        # The subshell exits at once, so the grandchild is re-parented away from the runner long before the timeout: the list of the runner's
        # descendants no longer holds it, and only the kill of the whole process group (the child leads its own group, `set -m`) can reach it.
        self.assertFalse(self.grandchild_survives_after_timeout(
            "( bash -c 'trap \"\" TERM; echo $$ > \"$PIDF\"; exec sleep 85' & ); sleep 85"),
            "an orphaned grandchild survived: the process group was not killed")


RID = "r_" + "0" * 25 + "1"


class TwoFinishesOfOneRun(unittest.TestCase):
    """The bridge closes a session run as timed_out at the same moment the agent finishes it. Both finishes found the run open and both
    wrote: two result rows, and both the done and the failed marker. The first finish now wins and the second is a late note."""

    def setUp(self):
        self.e = Env([job("morning", time="07:30", in_session=True, headless=False)])
        self.addCleanup(self.e.cleanup)
        self.st = self.e.cfg["state_dir"]
        claim = {"run_id": RID, "ds": D, "fire_at": D + "T07:30:00-04:00", "manual": False, "again": False, "runner": "session",
                 "bridge_instance": "inst-a"}
        self.assertEqual(api(self.e, ["claim", "morning"], claim, now=D + "T07:45")[0]["ok"], True)

    def rows(self):
        p = self.e.cfg["runs_file"]
        return jsonl(p) if os.path.exists(p) else []

    def test_two_finishes_at_once_leave_one_result_and_one_marker(self):
        real = RL.append_row
        writing = threading.Event()
        competing = threading.Event()

        def slow(cfg, row):
            writing.set()
            if not competing.wait(10):
                raise AssertionError("the second finish never started")
            return real(cfg, row)

        out = {}

        def fin(name, status):
            if name == "bridge":
                competing.set()
            out[name] = RL.finish_run(self.e.cfg, "morning", {"run_id": RID, "status": status, "report": "from " + name + "\n"},
                                      at=C.datetime.datetime(2026, 10, 5, 7, 50))
        with mock.patch.object(RL, "append_row", slow):
            ts = [threading.Thread(target=fin, args=("agent", "ok")), threading.Thread(target=fin, args=("bridge", "timed_out"))]
            ts[0].start()
            self.assertTrue(writing.wait(10))
            ts[1].start()
            for t in ts:
                t.join(30)
        self.assertEqual(sorted(r["ok"] for r in out.values()), [False, True], out)
        self.assertEqual([r for r in out.values() if not r["ok"]], [{"ok": False, "reason": "late"}])
        self.assertEqual(len([r for r in self.rows() if r.get("run_id") == RID]), 1, "two result rows for one run")
        marks = [n for n in os.listdir(self.st) if n.startswith(("ran-morning-", "failed-morning-"))]
        self.assertEqual(marks, ["ran-morning-" + D], "the first finish (ok) must be the only marker")
        self.assertEqual([r["status"] for r in self.rows() if r.get("run_id") == RID], ["ok"])


def add_row(e, rid, **kw):
    """A runs.jsonl row for an earlier attempt of job alpha on D."""
    row = {"job": "alpha", "kind": "schedule", "run_id": rid, "ds": D, "start_ts": int(time.time()) - 30, "duration_s": 20, "status": "failed", "ok": False,
           "trigger": None, "trigger_kind": "clock", "runner": "headless"}
    row.update(kw)
    RL.append_row(e.cfg, row)


class RetryKeepsTheOnlyCopyOfAnEarlierReport(unittest.TestCase):
    """A retry clears the per-day report so the new attempt starts with none. When that file is the only copy of the earlier attempt's report
    (the attempt died before its own per-run copy was made), it is moved to that attempt's own report, not deleted."""

    def setUp(self):
        self.e = Env([job("alpha")])
        self.addCleanup(self.e.cleanup)
        self.reports = os.path.join(self.e.cfg["state_dir"], "reports")
        os.makedirs(self.reports)
        self.first = "r_" + "0" * 25 + "7"

    def retry(self):
        r = self.e.run(["/bin/bash", RUN, "alpha", D], FAKE_MODE="fail")
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_the_per_day_report_becomes_the_earlier_attempts_own_report(self):
        add_row(self.e, self.first)
        with open(os.path.join(self.reports, "alpha-%s.md" % D), "w") as fh:
            fh.write("ONLY COPY\n")
        self.retry()
        own = os.path.join(self.reports, "alpha-%s-%s.md" % (D, self.first))
        self.assertTrue(os.path.exists(own), "the earlier attempt's report was deleted")
        self.assertEqual(slurp(own), "ONLY COPY\n")
        self.assertFalse(os.path.exists(os.path.join(self.reports, "alpha-%s.md" % D)))       # the retry itself starts with none

    def test_a_report_from_a_killed_attempt_is_not_filed_under_an_earlier_attempt(self):
        # attempt 1 finished two hours ago and wrote no report; attempt 2 wrote this file and was killed before it was recorded (no row);
        # attempt 3 is the retry below. The file is not from attempt 1's time, so it must not become attempt 1's report.
        add_row(self.e, self.first, start_ts=int(time.time()) - 7200, duration_s=10)
        with open(os.path.join(self.reports, "alpha-%s.md" % D), "w") as fh:
            fh.write("ATTEMPT 2, KILLED\n")
        self.retry()
        self.assertFalse(os.path.exists(os.path.join(self.reports, "alpha-%s-%s.md" % (D, self.first))), "a later attempt's report was filed as the first's")
        self.assertFalse(os.path.exists(os.path.join(self.reports, "alpha-%s.md" % D)))


NOTICE_25 = "25 files arrived while this job was on hold; the newest 20 will run. The rest were skipped."


class HeldJobFileBacklog(unittest.TestCase):
    """Events for a held job wait for the release. For a file trigger the backlog is capped at the newest 20 (as a webhook queue is); the rest
    are skipped, not run later, and the owner is told how many files there were."""

    def arm(self, **cfg):
        self.e = Env([], approval_required=True, **cfg)
        self.addCleanup(self.e.cleanup)
        self.st = self.e.cfg["state_dir"]
        self.watch = os.path.join(self.e.tmp, "watch")
        os.makedirs(self.watch)
        self.e.set_jobs([event_job("fwatch", [{"type": "file", "path": self.watch, "glob": "*.txt"}])])
        W.approve_on_disk(self.e.cfg, "fwatch", "test")
        self.e.run(["/bin/bash", TICK])                                    # the baseline: the folder is empty

    def hold(self):
        with open(os.path.join(self.e.cfg["jobs_dir"], "fwatch", "prompt.md"), "a") as fh:
            fh.write("An edit made outside the app.\n")

    def drop(self, count):
        for i in range(1, count + 1):                                      # f01 is the oldest file, the last one the newest
            make_old(os.path.join(self.watch, "f%02d.txt" % i), "x", age=2000 - i * 5)

    def test_25_files_while_held_offer_the_newest_20_once_each_and_the_notice_says_25(self):
        self.arm(event_rate_per_hour=20)
        self.hold()
        self.drop(25)

        def check():                                                       # what the tick asks, without starting 20 runs; it claims each event
            lines = [l.split("|") for l in self.e.run([sys.executable, CLI, "triggers"]).stdout.splitlines()]
            events = [l for l in lines if l[0] != "NOTICE"]
            for l in events:
                self.assertEqual(self.e.run([sys.executable, CLI, "claim-event", l[0], l[1]]).stdout.strip(), "CLAIMED")
            return sorted(re.search(r"^name: (.*)$", slurp(l[2]), re.M).group(1) for l in events), [l[2] for l in lines if l[0] == "NOTICE"]
        self.assertEqual(check(), ([], []))                                # held: nothing runs, nothing is said
        W.approve_on_disk(self.e.cfg, "fwatch", "test")
        self.assertEqual(check(), (["f%02d.txt" % i for i in range(6, 26)], [NOTICE_25]))      # the 5 oldest are skipped
        self.assertEqual(check(), ([], []))                                # skipped is skipped, said once


if __name__ == "__main__":
    unittest.main()
