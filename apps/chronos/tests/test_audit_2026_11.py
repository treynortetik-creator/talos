#!/usr/bin/env python3
"""Regression tests for the 2026-11-10 security and correctness audit (docs/audits/2026-11-10-security.md).
Each class names the finding it pins. Everything runs against a throwaway home with a fake `claude`."""
import json
import os
import shlex
import plistlib
import stat
import subprocess
import sys
import time
import unittest
import unittest.mock
import warnings

warnings.simplefilter("ignore", ResourceWarning)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from api_helpers import *  # noqa: E402,F401,F403

sys.path.insert(0, os.path.join(ROOT, "ui"))
import chronos_runlog as RL  # noqa: E402
import chronos_write as W  # noqa: E402
import control_room as CR  # noqa: E402
import agent_files as AF  # noqa: E402

MON = C.datetime.datetime(2026, 10, 5, 9, 30)      # a Monday, inside alpha's window (09:00 + 180)


def old(path, age=120):
    t = time.time() - age
    os.utime(path, (t, t))


class TriggerHitsSurviveADeadline(unittest.TestCase):
    def setUp(self):
        self.e = Env([], trigger_deadline_s=3)
        t = self.e.tmp
        self.watch = os.path.join(t, "watch")
        os.makedirs(self.watch)
        self.flag = os.path.join(t, "slow.flag")
        self.adapter = os.path.join(t, "gmail.sh")
        with open(self.adapter, "w") as fh:
            fh.write('#!/bin/bash\n[ -e "%s" ] && sleep 30\necho \'{"emails": []}\'\n' % self.flag)
        os.chmod(self.adapter, 0o755)
        self.e.set_jobs([job("fwatch", clock=False, triggers=[{"type": "file", "path": self.watch, "glob": "*.txt"}]),
                         job("slowmail", clock=False, triggers=[{"type": "gmail", "query": "from:x"}])])

    def tearDown(self):
        subprocess.run(["pkill", "-f", self.adapter], capture_output=True)
        self.e.cleanup()

    def test_hits_printed_before_the_deadline_still_run(self):
        r = self.e.run(["/bin/bash", TICK], CHRONOS_GMAIL_COMMAND=shlex.quote(self.adapter))          # tick 1: baselines only
        self.assertEqual(r.returncode, 0, r.stderr)
        sp = os.path.join(self.e.cfg["trigger_state_dir"], "slowmail.json")
        st = json.load(open(sp))
        for ts in st["triggers"].values():
            ts["last_poll"] = 0                                                       # the mail poll is due again
        json.dump(st, open(sp, "w"))
        f = os.path.join(self.watch, "new.txt")
        open(f, "w").write("x")
        old(f)
        open(self.flag, "w").close()                                                  # the mail adapter now hangs past the 3 s deadline
        r = self.e.run(["/bin/bash", TICK], CHRONOS_GMAIL_COMMAND=shlex.quote(self.adapter))
        self.assertEqual(r.returncode, 0, r.stderr)
        log = open(os.path.join(self.e.cfg["logs_dir"], "chronos.log")).read()
        self.assertIn("DEADLINE triggers", log)                                       # the pass really was killed
        self.assertIn("CLAIMED fwatch TRIGGER file", log)                             # and the file event it had already announced still ran
        self.assertTrue(self.e.wait_for(lambda: bool(C.event_ran(self.e.cfg, "fwatch", C.day_str(C.now().date())))))


class RunNowKeepsMarkersWhenItCannotClaim(unittest.TestCase):
    def setUp(self):
        self.e = Env([job("alpha")])
        self.ds = C.day_str(C.now().date())
        self.st = self.e.cfg["state_dir"]
        os.mkdir(os.path.join(self.st, "claim-alpha-" + self.ds))                     # a run that is finishing still holds the claim

    def tearDown(self):
        self.e.cleanup()

    def test_a_refused_run_again_keeps_the_done_marker(self):
        ran = self.e.touch(self.st, "ran-alpha-" + self.ds)
        with self.assertRaises(C.RunError):
            C.start_run(self.e.cfg, "alpha", again=True)
        self.assertTrue(os.path.exists(ran))


class UnattendedClaimHonoursPause(unittest.TestCase):
    def setUp(self):
        self.e = Env([job("alpha", in_session=True)])

    def tearDown(self):
        self.e.cleanup()

    def test_a_paused_job_is_not_due_for_a_timer(self):
        self.e.touch(self.e.cfg["paused_dir"], "alpha")
        self.assertEqual(C.claim(self.e.cfg, "alpha", unattended=True, at=MON), "NOT_DUE")
        self.assertFalse(os.path.exists(C.claim_path(self.e.cfg, "alpha", "2026-10-05")))


class BrokenConfigFailsClosed(unittest.TestCase):
    def setUp(self):
        self.e = Env([job("alpha")], approval_required=True, claude_args=["--permission-mode", "acceptEdits"])
        self.good = open(self.e.cfg_path).read()
        self.bad = self.good.rstrip()[:-1] + ',\n  "notify": \n}'                    # a half-finished hand edit
        open(self.e.cfg_path, "w").write(self.bad)

    def tearDown(self):
        self.e.cleanup()

    def test_the_tick_starts_nothing_on_a_broken_config(self):
        r = self.e.run([sys.executable, CLI, "due"], CHRONOS_NOW="2026-10-05T09:30")
        self.assertNotEqual(r.returncode, 0)
        self.assertEqual(r.stdout.strip(), "")
        r = self.e.run([sys.executable, CLI, "env"])
        self.assertNotEqual(r.returncode, 0)
        self.assertNotIn("dangerously-skip-permissions", r.stdout)

    def test_config_set_does_not_replace_a_file_it_cannot_parse(self):
        with self.assertRaises(W.WriteError):
            W.set_config(self.e.cfg, {"session_wait_notify_min": 5})
        self.assertEqual(open(self.e.cfg_path).read(), self.bad)


class TickFilesArePrivate(unittest.TestCase):
    def setUp(self):
        self.e = Env([job("alpha")])
        fresh = os.path.join(self.e.tmp, "fresh")
        c = json.load(open(self.e.cfg_path))
        c.update(state_dir=os.path.join(fresh, "state"), logs_dir=os.path.join(fresh, "logs"), home_dir=fresh)
        json.dump(c, open(self.e.cfg_path, "w"))
        self.fresh = fresh

    def tearDown(self):
        self.e.cleanup()

    def test_folders_and_the_log_have_no_group_or_other_bits(self):
        r = self.e.run(["/bin/bash", "-c", 'umask 022; exec /bin/bash "$0"', TICK], CHRONOS_NOW="2026-10-05T08:00")
        self.assertEqual(r.returncode, 0, r.stderr)
        for p in (self.fresh, os.path.join(self.fresh, "state"), os.path.join(self.fresh, "logs"), os.path.join(self.fresh, "logs", "chronos.log"),
                  os.path.join(self.fresh, "chronos.beat")):
            self.assertTrue(os.path.exists(p), p)
            self.assertEqual(stat.S_IMODE(os.stat(p).st_mode) & 0o077, 0, "%s is %o" % (p, stat.S_IMODE(os.stat(p).st_mode)))


class KeysEndWhereTheyEnd(unittest.TestCase):
    def setUp(self):
        self.e = Env([job("morning", time="07:30", in_session=True, headless=False)])

    def tearDown(self):
        self.e.cleanup()

    def test_api_claim_refuses_a_key_with_a_newline(self):
        req = {"run_id": "r_" + "0" * 25 + "1", "ds": "2026-10-05\n", "manual": False, "again": False, "runner": "session", "bridge_instance": "i"}
        out, _r = api(self.e, ["claim", "morning"], req, now="2026-10-05T07:45", expect=1)
        self.assertEqual(out["error"]["code"], "bad_request")
        self.assertEqual([n for n in os.listdir(self.e.cfg["state_dir"]) if "\n" in n], [])


class ControlRoomShowsNoCredentials(unittest.TestCase):
    def setUp(self):
        self.e = Env([])

    def tearDown(self):
        self.e.cleanup()

    def test_userinfo_in_an_mcp_url_is_never_returned(self):
        ws = self.e.cfg["workspace"]
        at = "@"                    # (built in two parts: the repo's hygiene test reads a credential in a URL as an email address)
        json.dump({"mcpServers": {"a": {"url": "https://s3cr3t-token" + at + "mcp.example.test/sse"},
                                  "b": {"url": "https://user:s3cr3t-pass" + at + "mcp2.example.test:8443/x"}}}, open(os.path.join(ws, ".mcp.json"), "w"))
        _plugins, mcp = CR.plugins_and_mcp(ws, self.e.cfg["claude_home"])
        self.assertEqual(sorted(m["target"] for m in mcp), ["mcp.example.test", "mcp2.example.test"])
        self.assertNotIn("s3cr3t", json.dumps(CR.collect(self.e.cfg)))

    def test_a_hook_is_named_without_its_arguments(self):
        cmds = ["python3 hooks/guard.py --key s3cr3t", "KEY=s3cr3t notify s3cr3t", "say 's3cr3t"]
        d = os.path.join(self.e.cfg["workspace"], ".claude")
        os.makedirs(d, exist_ok=True)
        with open(os.path.join(d, "settings.json"), "w") as fh:
            json.dump({"hooks": {"Stop": [{"hooks": [{"type": "command", "command": c} for c in cmds]}]}}, fh)
        hooks = CR.list_hooks(self.e.cfg["workspace"], "/nowhere", self.e.cfg["claude_home"])
        self.assertEqual([h["command"] for h in hooks if h["scope"] == "project"], ["guard.py", "notify", "(unreadable)"])


class ExcludeGlobsIgnoreCase(unittest.TestCase):
    def setUp(self):
        self.e = Env([], agent_files_exclude=["private", "notes/secret-*.md"],
                     agent_files_extra=[{"glob": "Private/*.md", "category": "Notes"}, {"glob": "notes/*.md", "category": "Notes"}])
        ws = self.e.cfg["workspace"]
        for rel in ("Private/diary.md", "notes/Secret-plan.md", "notes/todo.md"):
            os.makedirs(os.path.dirname(os.path.join(ws, rel)), exist_ok=True)
            open(os.path.join(ws, rel), "w").write("# x\n")

    def tearDown(self):
        self.e.cleanup()

    def test_an_excluded_folder_is_hidden_whatever_its_case(self):
        labels = [f["label"] for f in AF.enumerate_files(AF.Cfg.from_config(self.e.cfg))]
        self.assertIn("notes/todo.md", labels)
        self.assertNotIn("Private/diary.md", labels)
        self.assertNotIn("notes/Secret-plan.md", labels)


class ClaimRechecksMarkersUnderTheClaim(unittest.TestCase):
    def setUp(self):
        self.e = Env([job("daily", in_session=True)])
        self.at = C.datetime.datetime.fromisoformat("2026-10-05T09:10")

    def tearDown(self):
        self.e.cleanup()

    def _race(self, call):
        first = RL.new_run_id()
        self.assertTrue(RL.claim_run(self.e.cfg, "daily", {"ds": "2026-10-05", "run_id": first}, self.at)["ok"])
        sweep = C.sweep_stale_claim

        def finish_then_sweep(*args):
            self.assertTrue(RL.finish_run(self.e.cfg, "daily", {"run_id": first, "status": "ok"}, self.at)["ok"])
            return sweep(*args)
        with unittest.mock.patch.object(C, "sweep_stale_claim", finish_then_sweep):
            return call()

    def test_claim_run_after_finish_is_already_done(self):
        r = self._race(lambda: RL.claim_run(self.e.cfg, "daily", {"ds": "2026-10-05", "run_id": RL.new_run_id()}, self.at))
        self.assertEqual(r, {"ok": False, "reason": "already_done"})
        self.assertFalse(os.path.exists(C.claim_path(self.e.cfg, "daily", "2026-10-05")))


class UiPlistSurvivesASpaceInThePath(unittest.TestCase):
    def test_the_program_arguments_run_the_server_from_a_folder_with_a_space(self):
        import tempfile
        import shutil
        tmp = tempfile.mkdtemp(prefix="chronos test ")
        try:
            inst = os.path.join(tmp, "my checkout; touch INJECTED")
            os.makedirs(os.path.join(inst, "ui"))
            marker = os.path.join(tmp, "started")
            open(os.path.join(inst, "ui", "server.py"), "w").write("open(%r, 'w').write('ok')\n" % marker)
            tmpl = open(os.path.join(ROOT, "launchd", "io.github.chronos.ui.plist.tmpl")).read()
            esc = lambda s: s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
            text = (tmpl.replace("__INSTALL_DIR__", esc(inst)).replace("__HOME_DIR__", esc(tmp)).replace("__CONFIG__", esc(os.path.join(tmp, "c.json")))
                    .replace("__PYTHON__", esc(sys.executable)))
            args = plistlib.loads(text.encode("utf-8"))["ProgramArguments"]
            r = subprocess.run(args, cwd=tmp, capture_output=True, text=True, timeout=30)
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertTrue(os.path.exists(marker))
            self.assertFalse(os.path.exists(os.path.join(tmp, "INJECTED")))
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    unittest.main(verbosity=2)
