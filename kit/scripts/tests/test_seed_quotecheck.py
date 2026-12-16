import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "seed-quotecheck.py"
SOURCE = "This sentence appears in the staged material."
MISSING = "The next shipment will arrive on Friday morning."


def run(note_text):
    with tempfile.TemporaryDirectory() as tmp:
        wiki, staging = (Path(tmp) / n for n in ("wiki", "staging"))
        wiki.mkdir()
        staging.mkdir()
        (staging / "source.txt").write_text(SOURCE)
        (wiki / "report.md").write_text(note_text)
        return subprocess.run(
            [sys.executable, str(SCRIPT), str(wiki), str(staging)],
            text=True,
            capture_output=True,
        )


class SeedQuotecheckSoftWrap(unittest.TestCase):
    def test_single_line_unsourced_quote_fails(self):
        self.assertEqual(run(f"“{SOURCE}”\n\n“{MISSING}”\n").returncode, 1)

    def test_soft_wrapped_unsourced_quote_fails(self):
        wrapped = MISSING.replace("will arrive", "will\narrive")
        result = run(f"“{SOURCE}”\n\n“{wrapped}”\n")
        self.assertEqual(result.returncode, 1, result.stdout)

    def test_soft_wrapped_sourced_quote_passes(self):
        wrapped = SOURCE.replace("appears in", "appears\nin")
        result = run(f"“{wrapped}”\n")
        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertIn("All 1 quotes", result.stdout)

    def test_blank_line_is_a_paragraph_boundary(self):
        # An unpaired quote must not swallow the next paragraph's quote.
        result = run(f"He said “dangling opener\n\n“{SOURCE}”\n")
        self.assertEqual(result.returncode, 0, result.stdout)


if __name__ == "__main__":
    unittest.main()
