import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

SCRIPTS = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
GAZ = os.path.join(SCRIPTS, "wiki-gazetteer.py")


class RemovedNote(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="gaz-removed-")
        self.wiki = os.path.join(self.tmp, "wiki")
        os.makedirs(self.wiki)
        self.note = os.path.join(self.wiki, "quartz.md")
        with open(self.note, "w") as fh:
            fh.write("---\ntitle: Quartz Project\ntype: project\n---\n")
        self.out = os.path.join(self.tmp, "gazetteer.json")
        self.env = {k: v for k, v in os.environ.items() if not k.startswith(("TALOS_", "CLAUDE"))}
        self.env.update(PYTHONDONTWRITEBYTECODE="1", XDG_STATE_HOME=os.path.join(self.tmp, "state"),
                        CLAUDE_PROJECT_DIR=self.tmp)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def run_gaz(self, *args):
        r = subprocess.run([sys.executable, GAZ, "--wiki", self.wiki, "--repo", self.tmp, "--out", self.out, *args],
                           capture_output=True, text=True, env=self.env, cwd=self.tmp)
        self.assertEqual(r.returncode, 0, r.stderr)
        return r

    def paths(self):
        with open(self.out) as fh:
            return sorted(n["p"] for n in json.load(fh)["notes"])

    def test_a_renamed_note_is_listed_under_its_new_path_only(self):
        self.run_gaz("--quiet")
        os.rename(self.note, os.path.join(self.wiki, "granite.md"))   # a rename keeps the old mtime
        self.run_gaz("--if-stale", "--quiet")
        self.assertEqual(self.paths(), ["wiki/granite.md"])


if __name__ == "__main__":
    unittest.main()
