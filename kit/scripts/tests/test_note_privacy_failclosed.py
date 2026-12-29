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
