"""#761: `wiki-gazetteer.py --if-stale` must rebuild when a note the index lists is gone (deleted or renamed), not only when a
note is newer than the file. A run with no change still skips the rebuild. Every name is made up.

    python3 -m unittest discover -s scripts/tests          (from the kit folder)
"""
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

    def test_a_deleted_note_leaves_the_index_on_if_stale(self):
        self.run_gaz("--quiet")
        self.assertEqual(self.paths(), ["wiki/quartz.md"])
        os.unlink(self.note)
        self.run_gaz("--if-stale", "--quiet")
        self.assertEqual(self.paths(), [])

    def test_a_renamed_note_is_listed_under_its_new_path_only(self):
        self.run_gaz("--quiet")
        os.rename(self.note, os.path.join(self.wiki, "granite.md"))   # a rename keeps the old mtime
        self.run_gaz("--if-stale", "--quiet")
        self.assertEqual(self.paths(), ["wiki/granite.md"])

    def test_check_says_stale_after_a_delete(self):
        self.run_gaz("--quiet")
        os.unlink(self.note)
        r = subprocess.run([sys.executable, GAZ, "--wiki", self.wiki, "--repo", self.tmp, "--out", self.out, "--check"],
                           capture_output=True, text=True, env=self.env, cwd=self.tmp)
        self.assertEqual((r.returncode, r.stdout.strip()), (1, "STALE"))

    def test_no_change_skips_the_rebuild(self):
        self.run_gaz("--quiet")
        with open(self.out, "r+") as fh:
            data = json.load(fh)
            data["marker"] = "kept"
            fh.seek(0)
            json.dump(data, fh)
            fh.truncate()
        future = os.path.getmtime(self.note) + 1000
        os.utime(self.out, (future, future))
        r = self.run_gaz("--if-stale")
        self.assertEqual(r.stdout, "")
        with open(self.out) as fh:
            self.assertEqual(json.load(fh).get("marker"), "kept")


if __name__ == "__main__":
    unittest.main()
