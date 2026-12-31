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

KIT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
HOOK = os.path.join(KIT, "hooks", "channel-debt.py")
with open(os.path.join(KIT, "templates", "dot-claude", "settings.json"), encoding="utf-8") as fh:
    CLEAR = ["sh", "-c", json.load(fh)["hooks"]["PostToolUse"][0]["hooks"][0]["command"]]      # as Claude Code runs it after a call
REPLY = "mcp__talos-app__reply"


class Threads(unittest.TestCase):
    def setUp(self):
        self.box = tempfile.mkdtemp(prefix="debt-")
        self.addCleanup(shutil.rmtree, self.box, True)
        for d in ("home", "agent"):
            os.mkdir(os.path.join(self.box, d))
        os.symlink(os.path.join(KIT, "hooks"), os.path.join(self.box, "agent", "hooks"))

    def hook(self, role, **data):
        b = self.box
        env = {"PATH": os.environ["PATH"], "HOME": b + "/home", "XDG_STATE_HOME": b + "/state", "CLAUDE_PROJECT_DIR": b + "/agent", "PYTHONDONTWRITEBYTECODE": "1", "TALOS_PYTHON": sys.executable}
        p = subprocess.run(CLEAR if role == "clear" else [sys.executable, HOOK, role], input=json.dumps(dict(data, session_id="s1")), text=True, capture_output=True, env=env, cwd=b + "/agent", timeout=30)
        self.assertEqual(p.returncode, 0, p.stderr)
        return p.stdout

    def message(self, thread):
        self.hook("arm", prompt='<channel source="talos-app" thread_id="%s" message_id="m-%s" kind="text" trust="owner">hello</channel>' % (thread, thread))

    def tool(self, name=REPLY, **tool_input):
        self.hook("clear", tool_name=name, tool_input=tool_input)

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

    def test_only_a_command_that_runs_talos_sh_pays(self):
        self.message("garden")
        self.tool("Bash", command="ls -la")
        self.tool("Bash", command="grep -n post notify/talos.sh")
        self.assertIn("garden", self.hook("check"))
        self.tool("Bash", command='cd x && bash notify/talos.sh "done \u00e9"')
        self.assertEqual(self.hook("check"), "")


if __name__ == "__main__":
    unittest.main()
