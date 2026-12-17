"""The shared note-privacy rule (hooks/_talos_noteprivacy.py): one note per odd way of marking a note private (#2016).
Every name here is made up."""
import os
import sys
import tempfile
import unittest

HOOKS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "hooks")
sys.path.insert(0, HOOKS)
import _talos_noteprivacy as NP  # noqa: E402


def private(data):
    """Write the bytes (or text) to a note and ask the rule about it."""
    with tempfile.TemporaryDirectory() as tmp:
        p = os.path.join(tmp, "note.md")
        with open(p, "wb") as fh:
            fh.write(data if isinstance(data, bytes) else data.encode("utf-8"))
        fields, ok = NP.read_fields(p)
        assert ok
        return NP.is_private(fields)


class NotePrivacy(unittest.TestCase):
    def test_quoted_and_cased_values(self):
        for v in ('"yes"', '"TRUE"', "'On'", "Yes", "ON", "1", '"1"', "true", "True"):
            self.assertTrue(private("---\ntitle: Fenna Orchard\nconfidential: %s\n---\nx\n" % v), v)
            self.assertTrue(private("---\ntitle: Fenna Orchard\narchived: %s\n---\nx\n" % v), v)

    def test_no_values_stay_public(self):
        for v in ("false", '"no"', "off", "0", "null", '""', "", "~"):
            self.assertFalse(private("---\ntitle: Fenna Orchard\nconfidential: %s\narchived: %s\n---\nx\n" % (v, v)), v)

    def test_yaml_error_uses_line_scan(self):
        self.assertTrue(private("---\ntitle: Fenna Orchard: Draft\nconfidential: yes\n---\nx\n"))
        self.assertFalse(private("---\ntitle: Fenna Orchard: Draft\nconfidential: no\n---\nx\n"))

    def test_missing_closing_fence(self):
        self.assertTrue(private("---\ntitle: Fenna Orchard\nconfidential: true\n\n# Fenna Orchard\ntext\n"))

    def test_open_block_cut_off_at_the_limit_is_private(self):
        self.assertTrue(private("---\ntitle: Fenna Orchard\n" + "x: y\n" * 20000))

    def test_blank_line_before_the_fence(self):
        self.assertTrue(private("\n\n---\ntitle: Fenna Orchard\nconfidential: true\n---\nx\n"))
        self.assertTrue(private("﻿\n---\ntitle: Fenna Orchard\narchived: true\n---\nx\n"))

    def test_utf16(self):
        text = "---\ntitle: Fenna Orchard\nconfidential: true\n---\nx\n"
        self.assertTrue(private(text.encode("utf-16")))                           # BOM, native order
        self.assertTrue(private(b"\xfe\xff" + text.encode("utf-16-be")))
        self.assertTrue(private(text.encode("utf-16-le")))                        # no BOM at all
        self.assertTrue(private(text.encode("utf-16-be")))
        self.assertTrue(private(text.encode("utf-32")))
        self.assertFalse(private(text.replace("true", "false").encode("utf-16")))

    def test_dots_close_the_block(self):
        self.assertTrue(private("---\ntitle: Fenna Orchard\nconfidential: true\n...\nx\n"))

    def test_status_and_plain_notes(self):
        self.assertTrue(private('---\ntitle: Fenna Orchard\nstatus: "Archived"\n---\nx\n'))
        self.assertTrue(private("---\ntitle: Fenna Orchard\nstatus: superseded\n---\nx\n"))
        self.assertFalse(private("---\ntitle: Fenna Orchard\nstatus: living\n---\nx\n"))
        self.assertFalse(private("# Fenna Orchard\nconfidential: true in the body is not frontmatter\n"))
        self.assertFalse(private("---\n---\nx\n"))

    def test_key_case_and_duplicates(self):
        self.assertTrue(private("---\ntitle: Fenna Orchard\nConfidential: yes\n---\nx\n"))
        self.assertTrue(private("---\ntitle: Fenna Orchard\nconfidential: true\nconfidential: false\n---\nx\n"))

    def test_block_that_is_not_a_mapping_is_private(self):
        self.assertTrue(private("---\njust some words with no key\n---\nx\n"))


if __name__ == "__main__":
    unittest.main()
