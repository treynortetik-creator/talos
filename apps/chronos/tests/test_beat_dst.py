#!/usr/bin/env python3
"""#453: the tick heartbeat is measured on an absolute timeline, so a five-minute gap across spring forward is 300 s, not 3900."""
import os
import subprocess
import sys
import unittest
import warnings

warnings.simplefilter("ignore", ResourceWarning)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from api_helpers import *  # noqa: E402,F401,F403

NOW = "2026-03-08T03:04:00-04:00"
TICK = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "bin", "chronos-tick.sh")


class BeatAcrossDst(unittest.TestCase):
    def _age(self, beat, verb="health", **kw):
        e = Env([])
        self.addCleanup(e.cleanup)
        with open(e.cfg["beat_file"], "w") as f:
            f.write(beat + "\n")
        out, _ = api(e, [verb], now=NOW, tz="America/New_York", **kw)
        return out["tick_age_s"] if verb == "health" else out["head"]["tick_age_s"] if "head" in out else out["tick_age_s"]

    def test_local_format_beat_health(self):
        self.assertEqual(self._age("2026-03-08T01:59:00"), 300)

    def test_local_format_beat_snapshot(self):
        self.assertEqual(self._age("2026-03-08T01:59:00", verb="snapshot"), 300)

    def test_offset_beat_health(self):
        self.assertEqual(self._age("2026-03-08T01:59:00-05:00"), 300)

    def test_offset_beat_snapshot(self):
        self.assertEqual(self._age("2026-03-08T01:59:00-05:00", verb="snapshot"), 300)

    def test_compact_offset_beat_health(self):
        self.assertEqual(self._age("2026-03-08T01:59:00-0500"), 300)

    def test_tick_script_writes_an_offset(self):
        src = open(TICK).read()
        self.assertIn("%z", src)


if __name__ == "__main__":
    unittest.main(verbosity=1)
