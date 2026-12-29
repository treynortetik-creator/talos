import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

SCRIPTS = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
KIT = os.path.dirname(SCRIPTS)
GAZ = os.path.join(SCRIPTS, "wiki-gazetteer.py")


class BridgeOwned(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="gaz-bridge-")
        os.makedirs(os.path.join(self.tmp, "wiki", "people"))
        with open(os.path.join(self.tmp, "wiki", "people", "ada-quill.md"), "w") as fh:
            fh.write("---\ntitle: Ada Quill\ntype: person\n---\n\n# Ada Quill\n")
        self.out = os.path.join(self.tmp, "gazetteer.json")
        self.env = {k: v for k, v in os.environ.items() if not k.startswith(("TALOS_", "CLAUDE"))}
        self.env.update(PYTHONDONTWRITEBYTECODE="1", XDG_STATE_HOME=os.path.join(self.tmp, "state"))

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def run_gaz(self, *args):
        return subprocess.run([sys.executable, GAZ, "--wiki", os.path.join(self.tmp, "wiki"), "--repo", self.tmp,
                               "--out", self.out, *args], capture_output=True, text=True, env=self.env, cwd=self.tmp)

    def put(self, **over):
        d = {"version": 1, "format": 4, "source": "bridge", "notes": [{"p": "notes/x.md", "t": "X", "d": ""}],
             "alias": {}, "title": {}, "surname": {}, "given": {}}
        d.update(over)
        with open(self.out, "w") as fh:
            json.dump(d, fh)
        future = os.path.getmtime(self.out) + 1000          # newer than every note: only the owner rule can make it rebuild
        os.utime(self.out, (future, future))

    def source_of_file(self):
        with open(self.out) as fh:
            return json.load(fh).get("source")

    def test_if_stale_leaves_a_bridge_built_file_alone_even_with_a_newer_note(self):
        self.put()
        note = os.path.join(self.tmp, "wiki", "people", "ada-quill.md")
        later = os.path.getmtime(self.out) + 500
        os.utime(note, (later, later))
        r = self.run_gaz("--if-stale", "--quiet")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.source_of_file(), "bridge")

    def test_a_bridge_file_of_a_newer_format_is_never_overwritten(self):
        self.put(format=5)
        self.run_gaz("--if-stale", "--quiet")
        with open(self.out) as fh:
            self.assertEqual(json.load(fh)["format"], 5)
        self.assertEqual(self.source_of_file(), "bridge")


if __name__ == "__main__":
    unittest.main()
