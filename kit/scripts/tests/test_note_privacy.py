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

    def test_yaml_error_uses_line_scan(self):
        self.assertTrue(private("---\ntitle: Fenna Orchard: Draft\nconfidential: yes\n---\nx\n"))
        self.assertFalse(private("---\ntitle: Fenna Orchard: Draft\nconfidential: no\n---\nx\n"))

    def test_utf16(self):
        text = "---\ntitle: Fenna Orchard\nconfidential: true\n---\nx\n"
        self.assertTrue(private(text.encode("utf-16")))                           # BOM, native order
        self.assertTrue(private(b"\xfe\xff" + text.encode("utf-16-be")))
        self.assertTrue(private(text.encode("utf-16-le")))                        # no BOM at all
        self.assertTrue(private(text.encode("utf-16-be")))
        self.assertTrue(private(text.encode("utf-32")))
        self.assertFalse(private(text.replace("true", "false").encode("utf-16")))

    def test_key_case_and_duplicates(self):
        self.assertTrue(private("---\ntitle: Fenna Orchard\nConfidential: yes\n---\nx\n"))
        self.assertTrue(private("---\ntitle: Fenna Orchard\nconfidential: true\nconfidential: false\n---\nx\n"))


if __name__ == "__main__":
    unittest.main()
