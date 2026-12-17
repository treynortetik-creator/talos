"""#2047 claim 1, and the helpers the other two claims share: the note-privacy filter must not fail open when one key is written in two cases.
(Claim 2, a block read without PyYAML or not as a mapping, is test_note_privacy_failclosed_parse.py; claim 3, wiki-lint --hide-private
and name variants, is test_note_privacy_failclosed_lint.py.) The three claims of the issue, for the record:

  1. the same key written in two cases ("confidential: false" and "Confidential: true") must not read as "not private";
  2. with no PyYAML (or a block that does not parse as a mapping) a quoted key, an indented key or a value on the next line
     must still count;
  3. wiki-lint --hide-private must hide a row that names a private note by a case or dash variant, its title, an alias, or
     a [[link]] inside a message.
Every name is made up.

    python3 -m unittest discover -s scripts/tests          (from the kit folder)
"""
import importlib.util
import os
import shutil
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from test_note_privacy_paths import PY, SCRIPTS, HOOKS, clean_env, put, run, fm   # noqa: E402

RULE = os.path.join(HOOKS, "_talos_noteprivacy.py")


def rule(yaml_present=True):
    """A fresh copy of the rule module. yaml_present=False hides PyYAML from it (and asserts it is hidden); yaml_present=True needs a
    PyYAML that really loaded in the module, and skips the test with a reason when this interpreter has none: a "with PyYAML" case
    that quietly ran the line reader would prove nothing. Call it inside a subTest when a loop also has a without-PyYAML half."""
    spec = importlib.util.spec_from_file_location("_np_under_test", RULE)
    mod = importlib.util.module_from_spec(spec)
    with mock.patch.dict(sys.modules, {} if yaml_present else {"yaml": None}):
        spec.loader.exec_module(mod)
    if yaml_present and mod.yaml is None:
        raise unittest.SkipTest("skipped: no PyYAML (this interpreter has none, so a with-PyYAML case cannot run)")
    if not yaml_present and mod.yaml is not None:
        raise AssertionError("PyYAML was not hidden from the module under test")
    return mod


def have_yaml():
    try:
        rule(True)
        return True
    except unittest.SkipTest:
        return False


def private(text, yaml_present=True, truncated=False):
    mod = rule(yaml_present)
    return mod.is_private(mod.fields_from_text(text, truncated))


def block(*lines):
    return "---\n" + "\n".join(lines) + "\n---\n# body\n"


class DuplicateCaseKeys(unittest.TestCase):
    CASES = {
        "false-then-true": block("title: A", "confidential: false", "Confidential: true"),
        "true-after-false-reversed": block("title: A", "Confidential: true", "confidential: false"),
        "shouting": block("title: A", "archived: no", "ARCHIVED: yes"),
        "status": block("title: A", "status: living", "Status: archived"),
        "status-superseded": block("title: A", "status: living", "STATUS: superseded"),
        "three": block("title: A", "confidential: false", "CONFIDENTIAL: no", "Confidential: true"),
    }

    def test_any_case_variant_that_says_yes_wins(self):
        for yp in (True, False):
            for name, text in self.CASES.items():
                with self.subTest(case=name, yaml=yp):
                    self.assertTrue(private(text, yp))

    def test_withheld_and_marked_follow_the_same_rule(self):
        mod = rule()
        self.assertTrue(mod.is_marked(mod.fields_from_text(self.CASES["false-then-true"])))
        self.assertTrue(mod.is_withheld(mod.fields_from_text(self.CASES["status"])))

    def test_an_ordinary_note_is_still_not_private(self):
        for yp in (True, False):
            with self.subTest(yaml=yp):
                self.assertFalse(private(block("title: A", "confidential: false", "Confidential: no", "status: living"), yp))

    def test_brief_notes_leaves_it_out(self):
        tmp = tempfile.mkdtemp(prefix="failclosed-")
        self.addCleanup(shutil.rmtree, tmp, True)
        wiki = os.path.join(tmp, "wiki")
        put(wiki, "open-note.md", fm("Open Note") + "# Open\n")
        put(wiki, "dup-secret.md", block("title: Dup Secret", "type: project", "confidential: false", "Confidential: true"))
        put(wiki, "dup-shelved.md", block("title: Dup Shelved", "type: project", "status: living", "Status: archived"))
        r = run([PY, os.path.join(SCRIPTS, "brief-notes.py"), "--wiki", wiki])
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("open-note", r.stdout)
        self.assertNotIn("dup-secret", r.stdout)
        self.assertNotIn("dup-shelved", r.stdout)

    def test_gazetteer_leaves_it_out(self):
        tmp = tempfile.mkdtemp(prefix="failclosed-")
        self.addCleanup(shutil.rmtree, tmp, True)
        wiki = os.path.join(tmp, "wiki")
        put(wiki, "people/open-person.md", fm("Open Person", "person") + "# Open\n")
        put(wiki, "people/dup-person.md", block("title: Dup Person", "type: person", "confidential: false", "Confidential: true"))
        out = os.path.join(tmp, "gaz.json")
        r = run([PY, os.path.join(SCRIPTS, "wiki-gazetteer.py"), "--wiki", wiki, "--repo", tmp, "--out", out], env=clean_env(HOME=tmp))
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        raw = open(out, encoding="utf-8").read()
        self.assertIn("open-person", raw)
        self.assertNotIn("dup-person", raw)
        self.assertNotIn("Dup Person", raw)


if __name__ == "__main__":
    unittest.main()
