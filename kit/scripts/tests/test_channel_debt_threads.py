#!/usr/bin/env python3
"""channel-debt.py with more than one Talos thread: a reply in one thread does not pay for a message in another.
Run: python3 kit/scripts/tests/test_channel_debt_threads.py"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HOOK = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "hooks", "channel-debt.py")
REPLY = "mcp__talos-app__reply"


class Threads(unittest.TestCase):
    def setUp(self):
        self.box = tempfile.mkdtemp(prefix="debt-")
        self.addCleanup(shutil.rmtree, self.box, True)
        for d in ("home", "agent"):
            os.mkdir(os.path.join(self.box, d))

    def hook(self, role, **data):
        b = self.box
        env = {"PATH": os.environ["PATH"], "HOME": b + "/home", "XDG_STATE_HOME": b + "/state", "CLAUDE_PROJECT_DIR": b + "/agent", "PYTHONDONTWRITEBYTECODE": "1"}
        p = subprocess.run([sys.executable, HOOK, role], input=json.dumps(dict(data, session_id="s1")), text=True, capture_output=True, env=env, cwd=b + "/agent", timeout=30)
        self.assertEqual(p.returncode, 0, p.stderr)
        return p.stdout

    def message(self, thread):
        self.hook("arm", prompt='<channel source="talos-app" thread_id="%s" message_id="m-%s" kind="text" trust="owner">hello</channel>' % (thread, thread))

    def tool(self, name=REPLY, **tool_input):
        self.hook("clear", tool_name=name, tool_input=tool_input)

    def test_control_a_reply_in_the_same_thread_pays(self):
        for key in ("thread_id", "chat_id"):
            self.message("garden")
            self.tool(**{key: "garden", "text": "done"})
            self.assertEqual(self.hook("check"), "")

    def test_a_reply_in_another_thread_does_not_pay(self):
        self.message("garden")
        self.tool(thread_id="main", text="posted the summary")
        out = self.hook("check")
        self.assertIn('"block"', out)
        self.assertIn("garden", out)

    def test_a_second_message_does_not_hide_the_first(self):
        self.message("garden")
        self.message("main")
        self.tool(thread_id="main", text="yes")
        self.assertIn("garden", self.hook("check"))
        self.tool("mcp__talos-app__no_answer", thread_id="garden")
        self.assertEqual(self.hook("check"), "")

    def test_it_still_gives_up(self):
        self.message("garden")
        self.message("main")
        self.assertIn('"block"', self.hook("check"))
        self.tool(thread_id="main", text="yes")
        self.assertIn('"block"', self.hook("check"))
        self.assertEqual(self.hook("check"), "")


if __name__ == "__main__":
    unittest.main()
