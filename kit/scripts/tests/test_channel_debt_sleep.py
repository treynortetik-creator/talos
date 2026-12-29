import contextlib
import importlib.util
import io
import json
import os
import sys
import tempfile
import time
import unittest
from unittest import mock

HOOKS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "hooks")
if len(sys.argv) > 1 and os.path.isfile(os.path.join(sys.argv[1], "channel-debt.py")):
    HOOKS = os.path.abspath(sys.argv.pop(1))
sys.dont_write_bytecode = True
sys.path.insert(0, HOOKS)
spec = importlib.util.spec_from_file_location("channel_debt", os.path.join(HOOKS, "channel-debt.py"))
cd = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cd)

HOUR = 3600
OWNER = '<channel source="talos-app" kind="text" chat_id="c1">Can you book the ferry?</channel>'


class SleepInATurn(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.dir = d.name
        self.now = time.time()
        for p in (mock.patch.object(cd.C, "state_dir", lambda: self.dir), mock.patch.object(cd, "HEADLESS", False),
                  mock.patch.object(cd.time, "time", lambda: self.now)):
            p.start()
            self.addCleanup(p.stop)

    def prompt(self, text, sid="S1"):
        cd.arm({"session_id": sid, "prompt": text})

    def blocked(self, **data):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            cd.check(dict({"session_id": "S1"}, **data))
        return bool(out.getvalue()) and json.loads(out.getvalue())["decision"] == "block"

    def test_a_turn_that_slept_nine_hours_is_blocked_too_and_only_once(self):
        self.prompt(OWNER)
        self.now += 300 + 9 * HOUR
        self.assertTrue(self.blocked())
        self.assertFalse(self.blocked(stop_hook_active=True))
        self.assertEqual(os.listdir(self.dir), [])

    def test_a_prompt_in_the_middle_of_the_slept_turn_does_not_pay_its_debt(self):
        # Claude Code runs UserPromptSubmit for a prompt that came while the turn ran, with one Stop for both
        for later in ("tidy the notes", "/config", "<task-notification>done</task-notification>",
                      '<channel source="talos-app" kind="card_action" chat_id="c1">ok</channel>',
                      '<channel source="other" chat_id="c9">hi</channel>', OWNER):
            for nap in (0, 3 * HOUR + 1, 9 * HOUR, 72 * HOUR):
                self.prompt(OWNER)
                self.now += nap
                self.prompt(later)
                self.now += 60
                self.assertTrue(self.blocked(), (later, nap))
                cd.clear({"session_id": "S1", "tool_name": "mcp__talos-app__reply"})
                self.assertFalse(self.blocked(), (later, nap))

    def test_a_prompt_leaves_another_sessions_debt_alone(self):
        self.prompt(OWNER)
        self.now += 9 * HOUR
        self.prompt("hello", sid="S2")
        self.assertTrue(self.blocked())


if __name__ == "__main__":
    unittest.main()
