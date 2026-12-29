#!/usr/bin/env python3
"""Refuse malformed requests, treat notifications as data and protect jobs on reinstall."""
import json
import shutil
import tempfile
import os
import socket
import subprocess
import sys
import unittest
import warnings

warnings.simplefilter("ignore", ResourceWarning)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_chronos import Env, job, event_job, macos_shims, C, RUN, ROOT, INSTALL  # noqa: E402,F401
from api_helpers import api, UIServer  # noqa: E402
import chronos_triggers as TR  # noqa: E402

D = "2026-10-05"          # a Monday


def raw_http(port, head, timeout=5):
    """Send raw request bytes, keep the socket open, return the status line (or None if no answer came within `timeout`)."""
    s = socket.create_connection(("127.0.0.1", port), timeout=timeout)
    try:
        s.sendall(head)
        try:
            data = s.recv(200)
        except socket.timeout:
            return None
        return data.split(b"\r\n", 1)[0].decode()
    finally:
        s.close()


class UIBodyLength(unittest.TestCase):
    def setUp(self):
        self.e = Env([event_job("hooked", [{"type": "webhook"}])])
        self.addCleanup(self.e.cleanup)
        self.ui = UIServer(self.e)
        self.addCleanup(self.ui.stop)

    def test_webhook_with_a_negative_content_length_is_refused_not_left_hanging(self):
        secret = TR.ensure_secret(self.e.cfg, "hooked")
        head = ("POST /hook/hooked HTTP/1.1\r\nHost: 127.0.0.1:%d\r\nX-Chronos-Secret: %s\r\nContent-Length: -1\r\n\r\n"
                % (self.ui.port, secret)).encode()
        self.assertEqual(raw_http(self.ui.port, head), "HTTP/1.0 400 Bad Request")


class TrailingNewlines(unittest.TestCase):
    """`$` in a Python regex also matches before a final newline. Ids already use \\Z (R7); run ids, dates and models must too."""

    def setUp(self):
        self.e = Env([job("morning", time="07:30", in_session=True, headless=False)])
        self.addCleanup(self.e.cleanup)

    def claim(self, **kw):
        r = {"run_id": "r_" + "0" * 25 + "1", "ds": D, "fire_at": D + "T07:30:00-04:00", "manual": False, "again": False,
             "runner": "session", "bridge_instance": "inst-a"}
        r.update(kw)
        return api(self.e, ["claim", "morning"], r, now=D + "T07:45", expect=1)[0]

    def test_api_claim_refuses_a_run_id_with_a_trailing_newline(self):
        out = self.claim(run_id="r_" + "0" * 25 + "1\n")
        self.assertEqual(out["error"]["code"], "bad_request")
        self.assertEqual([n for n in os.listdir(self.e.cfg["state_dir"]) if n.startswith("claim-")], [])

    def test_a_model_with_a_trailing_newline_is_invalid_and_never_reaches_claude(self):
        j = job("ab", model="opus\n")
        with self.assertRaises(ValueError):
            C.validate_job_record(j)
        self.assertEqual(C.job_model(self.e.cfg, j), "")


class NotifyQuoting(unittest.TestCase):
    def test_a_message_with_shell_syntax_reaches_the_notify_command_as_one_literal_argument(self):
        e = Env([job("alpha")])
        self.addCleanup(e.cleanup)
        pwned = os.path.join(e.tmp, "pwned")
        msg = 'a "q" $(touch %s) `touch %s` ; touch %s' % (pwned, pwned, pwned)
        r = e.run(["/bin/bash", os.path.join(ROOT, "bin", "chronos-notify"), msg])
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue(e.wait_for(lambda: os.path.exists(e.notify_file), 10))
        self.assertEqual(open(e.notify_file).read(), msg + "\n")
        self.assertFalse(os.path.exists(pwned))


class RunWrapperInputs(unittest.TestCase):
    """chronos-run.sh builds file names from its arguments; anything outside the allowed shapes must stop it before it touches state."""

    def test_bad_ids_dates_and_hashes_are_refused(self):
        e = Env([job("alpha")])
        self.addCleanup(e.cleanup)
        before = sorted(os.listdir(e.cfg["state_dir"]))
        for args, want in ((["../x", D], "bad job id"), (["alpha", "2026-10-05/../.."], "bad date"), (["Alpha", D], "bad job id"),
                           (["alpha", D, "/etc/hosts", "XYZ", "file"], "bad event hash"), (["alpha", D, "/etc/hosts", "abc123", "File"], "bad event type")):
            r = e.run(["/bin/bash", RUN] + args)
            self.assertEqual(r.returncode, 1, args)
            self.assertIn(want, r.stdout, args)
        self.assertEqual(sorted(os.listdir(e.cfg["state_dir"])), before)
        self.assertFalse(os.path.exists(e.fake_log))


class InstallerRerun(unittest.TestCase):
    def test_a_second_install_keeps_config_jobs_and_token_and_force_config_rewrites_only_the_config(self):
        home = tempfile.mkdtemp(prefix="chronos-home-")
        self.addCleanup(shutil.rmtree, home, True)
        env = dict(os.environ, HOME=home)
        for k in ("CHRONOS_CONFIG", "CHRONOS_LAUNCHAGENTS_DIR"):
            env.pop(k, None)
        env = macos_shims(env, home)

        def install(*extra):
            r = subprocess.run(["/bin/bash", INSTALL, "--no-load", "--workspace", os.path.join(home, "ws")] + list(extra),
                               env=env, capture_output=True, text=True, timeout=60)
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
            return r.stdout
        install()
        cfgp = os.path.join(home, ".config", "chronos", "config.json")
        jobsp = os.path.join(home, ".config", "chronos", "jobs.json")
        tokp = os.path.join(home, ".chronos", "ui-token")
        c = json.load(open(cfgp))
        c["grace_min"] = 3
        json.dump(c, open(cfgp, "w"))
        open(jobsp, "w").write('[{"id": "mine"}]')
        tok = open(tokp).read()
        install("--port", "4800")
        self.assertEqual(json.load(open(cfgp))["grace_min"], 3)          # a re-run never overwrites your config...
        self.assertEqual(json.load(open(cfgp))["ui_port"], 4747)         # ...not even the port you pass
        self.assertEqual(open(jobsp).read(), '[{"id": "mine"}]')
        self.assertEqual(open(tokp).read(), tok)
        install("--force-config", "--port", "4800")
        self.assertEqual(json.load(open(cfgp))["ui_port"], 4800)
        self.assertEqual(open(jobsp).read(), '[{"id": "mine"}]')         # --force-config is the config only
        self.assertEqual(open(tokp).read(), tok)


if __name__ == "__main__":
    unittest.main(verbosity=1)
