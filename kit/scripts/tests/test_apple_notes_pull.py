import contextlib
import importlib.util
import io
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / "apple-notes-pull.py"


def load():
    spec = importlib.util.spec_from_file_location("notes", SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def run(notes, tmp, batches):
    argv = ["notes", "--folders", "Work", "--out", tmp]
    for batch in batches:
        with patch.object(sys, "platform", "darwin"), patch.object(sys, "argv", argv), \
             patch.object(notes, "list_folders", return_value=[("iCloud", "Work", 1)]), \
             patch.object(notes, "pull", return_value=batch):
            assert notes.main() == 0


class ReimportTest(unittest.TestCase):
    def setUp(self):
        self.notes = load()
        self.body = "Discuss the next quarterly plan."

    def note(self, **kw):
        base = dict(status="OK", title="Meeting", modified="Monday", body=self.body)
        base.update(kw)
        return base

    def test_repeat_import_without_id_does_not_duplicate(self):
        with tempfile.TemporaryDirectory() as tmp:
            run(self.notes, tmp, [[self.note()], [self.note()]])
            files = sorted(Path(tmp).glob("*.txt"))
            manifest = Path(tmp, "_manifest.md").read_text()
            self.assertEqual(len(files), 1, [p.name for p in files])
            self.assertIn(files[0].name, manifest)

    def test_repeat_import_with_id_updates_in_place(self):
        with tempfile.TemporaryDirectory() as tmp:
            run(self.notes, tmp, [[self.note(id="x-coredata://1")],
                                  [self.note(id="x-coredata://1", modified="Tuesday",
                                             body=self.body + " Edited.")]])
            files = sorted(Path(tmp).glob("*.txt"))
            self.assertEqual(len(files), 1)
            self.assertIn("Edited.", files[0].read_text())

    def test_same_title_different_ids_stay_separate(self):
        with tempfile.TemporaryDirectory() as tmp:
            a = self.note(id="x-coredata://1")
            b = self.note(id="x-coredata://2", body="Something else entirely here.")
            run(self.notes, tmp, [[a, b], [a, b]])
            self.assertEqual(len(list(Path(tmp).glob("*.txt"))), 2)


class EntityTextTest(unittest.TestCase):
    def test_literal_entity_text_is_unescaped_once(self):
        notes = load()
        # The user typed "&amp;" and "&lt;b&gt;", so the HTML escapes them once.
        body = "<div>Use &amp;amp; and &amp;lt;b&amp;gt; in HTML &amp; XML</div>"
        self.assertEqual(notes.html_to_text(body), "Use &amp; and &lt;b&gt; in HTML & XML")


class DryRunScriptTest(unittest.TestCase):
    """A dry run must not even ask Notes for a body."""

    def go(self, extra):
        notes = load()
        scripts = []

        def fake(script):
            scripts.append(script)
            return notes.REC + notes.FLD.join(["OK", "Plan", "Monday", "", "x-coredata://9"])

        with tempfile.TemporaryDirectory() as tmp:
            argv = ["notes"] + extra + ["--folders", "Work", "--out", tmp]
            out = io.StringIO()
            with patch.object(sys, "platform", "darwin"), patch.object(sys, "argv", argv), \
                 patch.object(notes, "list_folders", return_value=[("iCloud", "Work", 1)]), \
                 patch.object(notes, "osascript", side_effect=fake), \
                 contextlib.redirect_stdout(out):
                rc = notes.main()
            manifest = Path(tmp, "_manifest.md").read_text()
        return rc, out.getvalue() + manifest, scripts

    def test_dry_run_never_requests_body(self):
        rc, text, scripts = self.go(["--dry-run"])
        self.assertEqual(rc, 0)
        self.assertIn("No bodies were touched", text)
        self.assertTrue(scripts)
        for s in scripts:
            self.assertNotIn("body of n", s)
        self.assertIn("Plan", text)

    def test_two_accounts_read_only_the_one_picked(self):
        rows = [("iCloud", "Notes", 2), ("Work", "Notes", 3)]
        notes = load()
        self.assertEqual(notes.resolve_folders(["Work/Notes"], rows)[0], [("Work", "Notes")])
        pairs, _, said = notes.resolve_folders(["Notes"], rows)
        self.assertEqual(pairs, [("", "Notes")])
        self.assertIn("name the account", said[0])


if __name__ == "__main__":
    unittest.main()
