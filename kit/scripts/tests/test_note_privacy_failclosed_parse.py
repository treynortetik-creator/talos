"""#2047 claim 2: a block read without PyYAML (or one that does not parse as a mapping) must still fail closed."""
import os
import shutil
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from test_note_privacy_paths import PY, SCRIPTS, clean_env, put, run, fm   # noqa: E402
from test_note_privacy_failclosed import private, block   # noqa: E402


class UnparsedBlocks(unittest.TestCase):
    MISSED = {
        "quoted-key": block("title: A", '"confidential": true'),
        "single-quoted-key": block("title: A", "'archived': yes"),
        "indented-key": block("title: A", "  confidential: true"),
        "indented-status": block("title: A", "  status: archived"),
        "continuation": block("title: A", "confidential:", "  true"),
        "quoted-status": block("title: A", '"status": archived'),
        "list-item-key": block("title: A", "- confidential: true"),
    }

    def test_no_pyyaml_still_fails_closed(self):
        for name, text in self.MISSED.items():
            with self.subTest(case=name):
                self.assertTrue(private(text, yaml_present=False))

    def test_a_parse_error_with_pyyaml_still_fails_closed(self):
        # a stray list line makes the block a YAML error; the quoted key is then only seen by the line reader
        for name, text in (("quoted", block("- x", '"confidential": true')), ("indented", block("- x", "  confidential: true")),
                           ("continuation", block("- x", "confidential:", "  true"))):
            with self.subTest(case=name):
                self.assertTrue(private(text, yaml_present=True))

    def test_a_block_that_parses_to_a_list_or_a_scalar_is_private(self):
        for name, text in (("list", block("- confidential: true")), ("list-plain", block("- a", "- b")),
                           ("scalar", block("just some words"))):
            for yp in (True, False):
                with self.subTest(case=name, yaml=yp):
                    self.assertTrue(private(text, yp))

    def test_ordinary_notes_without_pyyaml_stay_visible(self):
        text = block("title: A", "type: project", "tags:", "  - alpha", "  - beta", "confidential: false", "# a comment", "aliases: [X, Y]")
        self.assertFalse(private(text, yaml_present=False))
        self.assertFalse(private(block("title: A", "status: living", "description: >", "  folded text", "  more"), yaml_present=False))

    def test_brief_notes_without_pyyaml_leaves_them_out(self):
        tmp = tempfile.mkdtemp(prefix="failclosed-")
        self.addCleanup(shutil.rmtree, tmp, True)
        hide = os.path.join(tmp, "noyaml")
        put(hide, "yaml.py", 'raise ImportError("hidden for this test")\n')
        wiki = os.path.join(tmp, "wiki")
        put(wiki, "open-note.md", fm("Open Note") + "# Open\n")
        for n, text in self.MISSED.items():
            put(wiki, "m-%s.md" % n, text)
        r = run([PY, os.path.join(SCRIPTS, "brief-notes.py"), "--wiki", wiki], env=clean_env(PYTHONPATH=hide))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("open-note", r.stdout)
        self.assertNotIn("m-", r.stdout)
        probe = run([PY, "-c", "import yaml"], env=clean_env(PYTHONPATH=hide))
        self.assertNotEqual(probe.returncode, 0)          # the hiding really worked


if __name__ == "__main__":
    unittest.main()
