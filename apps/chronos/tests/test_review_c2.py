#!/usr/bin/env python3
"""Session-only jobs, launch permissions and private reports."""
import os
import tempfile

os.environ["HOME"] = tempfile.mkdtemp(prefix="chronos-review-home-")      # never the real HOME (set before chronoslib is imported)

import json  # noqa: E402
import signal  # noqa: E402
import subprocess  # noqa: E402
import sys  # noqa: E402
import unittest  # noqa: E402
import warnings  # noqa: E402

warnings.simplefilter("ignore", ResourceWarning)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from api_helpers import *  # noqa: E402,F401,F403
from test_chronos import CLI, TICK, ROOT, make_old  # noqa: E402
D = "2026-10-05"


def launches(e):
    return open(e.fake_log).read().count("ARGS:") if os.path.exists(e.fake_log) else 0


def kill_tree_of(e):
    # Kill by PID only: list the processes under this test's own temp dir, then signal each PID.
    r = subprocess.run(["pgrep", "-f", e.tmp], capture_output=True, text=True)
    for pid in r.stdout.split():
        if pid.isdigit() and int(pid) != os.getpid():
            try:
                os.kill(int(pid), signal.SIGTERM)
            except ProcessLookupError:
                pass


class SessionEventGuard(unittest.TestCase):
    def test_the_tick_never_spawns_a_headless_false_job_for_an_event(self):
        e = Env([], session_runner="talos", approval_required=False)
        try:
            self.assertTrue(apply_ok(e, create_change("sess-ev", runner="session"), now=D + "T07:00").get("ok"))
            w = os.path.join(e.tmp, "watch")
            os.makedirs(w)
            jobs = json.load(open(e.cfg["jobs_file"]))
            jobs[0]["triggers"] = [{"type": "file", "path": w, "glob": "*.txt"}]
            json.dump(jobs, open(e.cfg["jobs_file"], "w"))
            e.run([sys.executable, CLI, "triggers"])                     # baseline
            make_old(os.path.join(w, "new.txt"), "hello")
            e.run(["/bin/bash", TICK], CHRONOS_NOW=D + "T07:01")
            e.idle()
            self.assertEqual(launches(e), 0, "the tick launched a session-only job headless (event run)")
        finally:
            e.cleanup()


class ManualRunGuard(unittest.TestCase):
    def test_chronos_run_refuses_a_session_only_job(self):
        e = Env([job("sess", time="08:00", in_session=True, headless=False)], session_runner="talos")
        try:
            r = e.run([sys.executable, CLI, "run", "sess"], CHRONOS_NOW=D + "T08:45")
            self.assertNotEqual(r.returncode, 0, r.stdout)
            self.assertEqual(launches(e), 0, "a session-only job was run headless")
        finally:
            e.cleanup()


class InterruptedProbe(unittest.TestCase):
    def test_a_probe_killed_before_it_answers_leaves_the_block_in_place(self):
        e = Env([job("bg", time="07:30")], probe_timeout_s=30)
        lc = os.path.join(e.tmp, "launchd")
        try:
            open(e.cfg["blocked_file"], "w").write(json.dumps({"reason": "launch_stalled", "id": "bg", "ds": D}))
            env = e.env(CHRONOS_NOW=D + "T08:00", FAKE_MODE="hang", CHRONOS_LAUNCHCTL=os.path.join(ROOT, "tests", "fake-launchctl.sh"),
                        FAKE_LAUNCHCTL_DIR=lc)
            p = subprocess.Popen([sys.executable, CLI, "api", "probe"], env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
            self.assertTrue(e.wait_for(lambda: os.path.exists(os.path.join(lc, "calls.log"))), "the probe never started its job")
            p.send_signal(signal.SIGKILL)                                    # the bridge's adapter deadline
            p.wait()
            self.assertTrue(os.path.exists(e.cfg["blocked_file"]), "headless.blocked was cleared by a probe that never answered")
        finally:
            kill_tree_of(e)
            e.cleanup()


class HeadlessEnvironment(unittest.TestCase):
    def test_api_start_does_not_pass_the_callers_secrets_to_claude(self):
        e = Env([job("alpha", time="09:00")])
        dump = os.path.join(e.tmp, "envdump.txt")
        fake = os.path.join(e.tmp, "envclaude.sh")
        open(fake, "w").write("#!/bin/bash\nenv > \"%s\"\necho '{\"type\":\"system\"}'\n" % dump)
        os.chmod(fake, 0o755)
        c = json.load(open(e.cfg_path))
        c["claude_bin"] = fake
        json.dump(c, open(e.cfg_path, "w"))
        try:
            out, _ = api(e, ["start", "alpha"], {}, now=D + "T09:15", BRIDGE_RELAY_TOKEN="tok-not-for-jobs")
            self.assertTrue(out["ok"], out)
            self.assertTrue(e.wait_for(lambda: os.path.exists(dump), 10))
            leaked = "tok-not-for-jobs" in open(dump).read()
            os.remove(dump)                                                  # it holds the whole inherited environment: never print it
            self.assertFalse(leaked, "the caller's BRIDGE_RELAY_TOKEN reached the headless claude run")
        finally:
            e.cleanup()


if __name__ == "__main__":
    unittest.main(verbosity=2)
