"""#2317: one very long word in a note (a hex dump, a key, an encoded file) must not hold `wiki-gazetteer.py`, and the single pass
that finds a note's prose must drop exactly what the pattern it replaced dropped. Every name is made up.

    python3 -m unittest discover -s scripts/tests          (from the kit folder)
"""
import importlib.util
import json
import os
import random
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

SCRIPTS = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
GAZ = os.path.join(SCRIPTS, "wiki-gazetteer.py")

# The pattern the single pass replaced. It is the definition of what counts as prose; its time grows with the square of a word's length.
OLD = re.compile(r"https?://\S+|\S*[/\\\.]\S+|`[^`]*`|\[\[[^\]]*\]\]")
PIECES = ["a", "Ada", "o'b", " ", " ", "\n", "`", "`", "[", "[[", "]", "]]", "/", "\\", ".", "https://", "\u00e9", "\u00a0", "\x1f",
          "\ufeff", "\U0001f600"]


def load():
    sys.dont_write_bytecode = True
    spec = importlib.util.spec_from_file_location("gaz", GAZ)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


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

    def test_control_ordinary_words(self):
        self.build("some words " * 9000)

    def test_one_long_word(self):
        self.build("0123456789abcdef" * 6250)

    def test_a_long_word_of_code_spans(self):
        self.build("`a`b" * 25000)

    def test_opening_brackets_that_never_close(self):
        self.build("[" * 100000)

    def test_the_same_text_is_dropped_as_by_the_pattern(self):
        prose_of = load().prose_of
        rng = random.Random(2317)
        for _ in range(60000):
            s = "".join(rng.choice(PIECES) for _ in range(rng.randint(0, 24)))
            self.assertEqual(prose_of(s), OLD.sub(" ", s), repr(s))


if __name__ == "__main__":
    unittest.main()
