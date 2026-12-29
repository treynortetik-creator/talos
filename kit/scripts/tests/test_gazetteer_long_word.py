
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

SCRIPTS = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
GAZ = os.path.join(SCRIPTS, "wiki-gazetteer.py")

class LongWord(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="gaz-long-")
        self.wiki = os.path.join(self.tmp, "wiki")
        os.makedirs(self.wiki)
        self.out = os.path.join(self.tmp, "gazetteer.json")
        self.env = {k: v for k, v in os.environ.items() if not k.startswith(("TALOS_", "CLAUDE"))}
        self.env.update(PYTHONDONTWRITEBYTECODE="1", XDG_STATE_HOME=os.path.join(self.tmp, "state"),
                        CLAUDE_PROJECT_DIR=self.tmp)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def build(self, body):
        with open(os.path.join(self.wiki, "quartz.md"), "w") as fh:
            fh.write("---\ntitle: Quartz Project\ntype: project\n---\n\n" + body + "\n")
        try:
            r = subprocess.run([sys.executable, GAZ, "--wiki", self.wiki, "--repo", self.tmp, "--out", self.out, "--quiet"],
                               capture_output=True, text=True, env=self.env, cwd=self.tmp, timeout=20)
        except subprocess.TimeoutExpired:
            self.fail("the build took over 20 seconds")
        self.assertEqual(r.returncode, 0, r.stderr)
        with open(self.out) as fh:
            self.assertEqual([n["t"] for n in json.load(fh)["notes"]], ["Quartz Project"])

    def test_one_long_word(self):
        self.build("0123456789abcdef" * 6250)

if __name__ == "__main__":
    unittest.main()
