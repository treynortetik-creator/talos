#!/usr/bin/env python3
"""WP-C1: the golden outputs of every `chronos api` verb (tests/golden/api/*.json) are committed, and the real CLI still
produces exactly them. Downstream consumers (the Talos bridge adapter) vendor these files as their contract fixtures, so a
change in the API's output has to show up here, in the same commit, as a visible diff.

Regenerate after an intended change:   tests/run.sh --golden
"""
from pathlib import Path
import os
import sys
import tempfile
import unittest
import warnings

warnings.simplefilter("ignore", ResourceWarning)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import golden  # noqa: E402

GOLDEN_DIR = Path(__file__).resolve().parent / "golden" / "api"


class Golden(unittest.TestCase):
    def test_cli_matches_the_shared_fixtures_without_local_data(self):
        city = os.path.realpath("/etc/localtime").rsplit("/", 1)[-1]
        with tempfile.TemporaryDirectory(prefix="chronos-golden-") as out:
            made = golden.generate(out)
            self.assertEqual({p.stem for p in GOLDEN_DIR.glob("*.json")}, set(made))
            for name in made:
                txt = (Path(out) / (name + ".json")).read_text()
                for bad in ("/Users/", "/var/folders", "/private/", "chronos-golden", "@", "telegram", city):
                    self.assertNotIn(bad, txt, name)
                self.assertEqual(txt, (GOLDEN_DIR / (name + ".json")).read_text(), name)


if __name__ == "__main__":
    unittest.main(verbosity=2, warnings="ignore")
