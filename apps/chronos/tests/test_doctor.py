#!/usr/bin/env python3
"""`chronos doctor`: a read-only, plain-words check (tick loaded, last tick, paused, stuck run, next step). Exit 0 healthy, 1 not.
launchctl is a stand-in script (a CHRONOS_TEST_MODE=1 seam), so this runs on Linux too."""
import json
import os
import sys
import unittest
import warnings

warnings.simplefilter("ignore", ResourceWarning)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from api_helpers import *  # noqa: E402,F401,F403

NOW = "2026-10-05T09:00:00-04:00"
RID = "r_01J00000000000000000000000"


class Doctor(unittest.TestCase):
    def setUp(self):
        self.e = Env([job("bg", time="07:30")])
        self.addCleanup(self.e.cleanup)
        self.stub = os.path.join(self.e.tmp, "stub.sh")
        with open(self.stub, "w") as f:
            f.write("#!/bin/bash\necho active\n")
        os.chmod(self.stub, 0o755)

    def beat(self, stamp):
        with open(self.e.cfg["beat_file"], "w") as f:
            f.write(stamp + "\n")

    def doctor(self, **extra):
        env = self.e.env(CHRONOS_NOW=NOW, TZ="America/New_York", CHRONOS_LAUNCHCTL=self.stub, **extra)
        return cli(["doctor"], env)

    def test_healthy_exits_0(self):
        self.beat("2026-10-05T08:58:00-04:00")
        r = self.doctor()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)

    def test_a_stuck_run_identifies_the_job(self):
        self.beat("2026-10-05T08:58:00-04:00")
        st = self.e.cfg["state_dir"]
        os.makedirs(os.path.join(st, "claim-bg-2026-10-05"))
        with open(os.path.join(st, "claim-bg-2026-10-05.owner.json"), "w") as fh:
            json.dump({"run_id": RID, "ds": "2026-10-05", "runner": "headless", "claimed_at": "2026-10-05T07:30:00-04:00", "pid": 4242}, fh)
        r = self.doctor()
        self.assertEqual(r.returncode, 1)
        self.assertIn("bg", r.stdout)
        self.assertIn("4242", r.stdout)


if __name__ == "__main__":
    unittest.main(verbosity=1)
