"""deep-dive-select.py must treat mixed-case note filenames as existing notes."""
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "deep-dive-select.py"


def picked(wiki: Path) -> list:
    out = subprocess.check_output([sys.executable, str(SCRIPT), str(wiki), "--json"])
    return json.loads(out)["picked"]


class MixedCaseTest(unittest.TestCase):
    def test_mixed_case_note_is_not_dangling(self):
        with tempfile.TemporaryDirectory() as tmp:
            wiki = Path(tmp)
            (wiki / "Quartz.md").write_text("---\ntype: project\ntitle: Quartz\n---\nA project.")
            (wiki / "meeting.md").write_text("Discussed [[Quartz]].\n")
            rows = picked(wiki)
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0]["type"], "project", rows[0])
            self.assertEqual(rows[0]["slug"], "Quartz")
            self.assertEqual(rows[0]["title"], "Quartz")

    def test_mixed_case_self_link_is_not_inbound(self):
        with tempfile.TemporaryDirectory() as tmp:
            wiki = Path(tmp)
            (wiki / "Quartz.md").write_text(
                "---\ntype: project\ntitle: Quartz\n---\nSee [[Quartz]] itself.\n")
            self.assertEqual(picked(wiki), [])


if __name__ == "__main__":
    unittest.main()
