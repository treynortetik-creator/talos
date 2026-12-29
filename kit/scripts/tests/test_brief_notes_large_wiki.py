
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest

SCRIPTS = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
KIT = os.path.dirname(SCRIPTS)
BASH_LIMIT = 30000          # characters of one Bash result that reach the model
PAGE_BYTES = 25000          # one Read page: under the Read tool's 25,000 tokens even at a token a byte
RULE_LINE = "talos: note-privacy rule missing"


def put(base, rel, text):
    p = os.path.join(base, rel)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "w", encoding="utf-8") as fh:
        fh.write(text)
    return p


def note(title, typ="person", extra=""):
    return "---\ntitle: %s\ntype: %s\nstatus: living\n%s---\n# %s\n" % (title, typ, extra, title)


def run(args, cwd=None, **extra):
    env = {k: v for k, v in os.environ.items() if not k.startswith(("TALOS_", "CLAUDE")) and k != "PYTHONPATH"}
    env.update({"PYTHONDONTWRITEBYTECODE": "1"}, **extra)
    return subprocess.run(args, capture_output=True, text=True, encoding="utf-8", cwd=cwd, env=env, timeout=120)


class Case(unittest.TestCase):
    def setUp(self):
        self.agent = os.path.realpath(tempfile.mkdtemp(prefix="briefnotes-"))
        self.addCleanup(shutil.rmtree, self.agent, True)
        self.wiki = os.path.join(self.agent, "wiki")
        self.list_file = os.path.join(self.agent, ".index", "brief-notes.txt")

    def brief(self, *args, script=None):
        return run([sys.executable, script or os.path.join(SCRIPTS, "brief-notes.py"), "--wiki", self.wiki] + list(args))

    def fill(self, n):
        for i in range(n):
            put(self.wiki, "people/person-number-%04d.md" % i, note("Person Number %04d" % i, extra="aliases: [Alias %04d]\n" % i))


class LargeWiki(Case):
    def reachable(self, out):
        """What the brief can see: the Bash result, plus the pages it is told to read. A result over the limit loses its middle."""
        if len(out) > BASH_LIMIT:
            out = out[:BASH_LIMIT // 2] + out[-(BASH_LIMIT // 2):]
        if not os.path.exists(self.list_file):
            return out
        self.assertIn(self.list_file, out)
        with open(self.list_file, encoding="utf-8") as fh:
            lines = fh.read().split("\n")
        pages = [(int(a), int(b)) for a, b in re.findall(r"offset (\d+), limit (\d+)", out)]
        self.assertTrue(pages, out)
        got = []
        for offset, limit in pages:
            page = lines[offset - 1:offset - 1 + limit]
            self.assertLessEqual(len("\n".join(page).encode("utf-8")), PAGE_BYTES)
            self.assertLessEqual(len(page), 2000)
            got += page
        self.assertEqual(got, [ln for ln in lines if ln])                    # no gap and no overlap between pages
        return out + "\n".join(got)

    def test_every_note_reaches_the_brief(self):
        for n in (40, 400, 1200):
            with self.subTest(notes=n):
                self.fill(n)
                r = self.brief()
                self.assertEqual(r.returncode, 0, r.stderr)
                seen = self.reachable(r.stdout)
                missing = [i for i in range(n) if "wiki/people/person-number-%04d.md | Person Number %04d | person | Alias %04d" % (i, i, i) not in seen]
                self.assertEqual(missing, [])

    def test_no_private_note_is_in_the_output_or_the_file(self):
        self.fill(900)
        put(self.wiki, "people/fenna-orchard.md", note("Fenna Orchard", extra="confidential: true\n"))
        put(self.wiki, "people/harbor-lantern.md", note("Harbor Lantern", extra="archived: true\n"))
        put(self.wiki, "personal/diary-page.md", note("Diary Page"))
        out = self.brief().stdout
        with open(self.list_file, encoding="utf-8") as fh:
            both = (out + fh.read()).replace(self.agent, "").lower()          # a Mac's temp folder is under /private
        self.assertNotRegex(both, r"fenna|harbor|diary|confidential|archived|private|hidden|left out")
        self.assertEqual(stat.S_IMODE(os.stat(self.list_file).st_mode), 0o600)
        self.assertEqual(os.listdir(os.path.dirname(self.list_file)), ["brief-notes.txt"])

    def test_an_old_list_never_outlives_its_run(self):
        # a note made confidential since the last run must not stay readable in the old list
        def stale():
            put(self.agent, ".index/brief-notes.txt", "wiki/people/fenna-orchard.md | Fenna Orchard | person | \n")
        self.fill(3)
        stale()
        self.assertNotIn(".index", self.brief().stdout)                      # a short list is printed whole
        self.assertFalse(os.path.exists(self.list_file))
        stale()
        lone = os.path.join(self.agent, "lone", "scripts")
        os.makedirs(lone)
        for f in ("brief-notes.py", "_notepriv.py"):
            shutil.copy(os.path.join(SCRIPTS, f), lone)
        r = self.brief(script=os.path.join(lone, "brief-notes.py"))           # the privacy rule is missing
        self.assertEqual(r.returncode, 3)
        self.assertTrue(r.stdout.startswith(RULE_LINE), r.stdout)
        self.assertFalse(os.path.exists(self.list_file))
        shutil.rmtree(self.wiki)
        stale()
        self.assertIn("no wiki folder", self.brief().stdout)
        self.assertFalse(os.path.exists(self.list_file))

    def assert_says_incomplete(self, out):
        self.assertLess(len(out), BASH_LIMIT)
        self.assertRegex(out.splitlines()[0], r"NOT COMPLETE")
        self.assertRegex(out, r"(?i)file no stub")
        self.assertIn("wiki/people/person-number-", out)

    def test_the_list_is_not_written_outside_the_agent_folder(self):
        self.fill(900)
        outside = os.path.realpath(tempfile.mkdtemp(prefix="briefnotes-out-"))
        self.addCleanup(shutil.rmtree, outside, True)
        put(outside, "brief-notes.txt", "not ours\n")
        os.symlink(outside, os.path.join(self.agent, ".index"))
        self.assert_says_incomplete(self.brief().stdout)
        with open(os.path.join(outside, "brief-notes.txt"), encoding="utf-8") as fh:
            self.assertEqual(fh.read(), "not ours\n")


if __name__ == "__main__":
    unittest.main()
