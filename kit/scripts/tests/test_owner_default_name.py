"""#2239: until the owner sets a name, the app's settings hold the default "You". The real session-start hook must leave the
owner's name out of the IDENTITY block then, and still pass on every name an owner chose. Every name is made up.

    python3 -m unittest discover -s scripts/tests          (from the kit folder)
"""
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest

KIT = pathlib.Path(__file__).resolve().parents[2]


class OwnerDefaultName(unittest.TestCase):
    def setUp(self):
        self.t = pathlib.Path(tempfile.mkdtemp(prefix="owner-default-"))
        self.addCleanup(shutil.rmtree, self.t)
        self.a = self.t / "agent"
        for d in ("hooks", "memory"):
            (self.a / d).mkdir(parents=True)
        for f in ("session-start.py", "_talos_session.py", "_talos_common.py"):
            shutil.copy(KIT / "hooks" / f, self.a / "hooks")
        self.app = self.t / "app"
        self.app.mkdir()
        self.env = dict(os.environ, CLAUDE_PROJECT_DIR=str(self.a), TALOS_APP_HOME=str(self.app), HOME=str(self.t),
                        PYTHONDONTWRITEBYTECODE="1")
        self.env.pop("TALOS_SESSION_ROLE", None)

    def start(self, owner):
        cfg = {"agent": {"name": "Talos"}, "owner": {"display_name": owner}, "timezone": "UTC"}
        (self.app / "config.json").write_text(json.dumps(cfg), encoding="utf-8")
        r = subprocess.run([sys.executable, "hooks/session-start.py"], input='{"source":"startup"}', cwd=self.a,
                           env=self.env, capture_output=True, text=True, timeout=30)
        self.assertEqual(r.returncode, 0, r.stderr)
        out = json.loads(r.stdout).get("hookSpecificOutput", {}).get("additionalContext", "")
        self.assertIn("Your name: Talos\n", out)                    # the block is there, with its other lines
        self.assertIn("Timezone: UTC", out)
        return out

    def test_the_default_you_is_not_given_as_the_owners_name(self):
        self.assertNotIn("The owner's name:", self.start("You"))
        self.assertNotIn("The owner's name:", self.start(" You "))  # what would be printed is still "You"

    def test_a_name_the_owner_chose_is_given(self):
        for name in ("Alex Example", "Youssef", "You Example", "you", "YOU"):
            self.assertIn("The owner's name: %s\n" % name, self.start(name))


if __name__ == "__main__":
    unittest.main()
