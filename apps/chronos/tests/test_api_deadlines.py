#!/usr/bin/env python3
"""WP-C1 (N3): deadlines enforced from OUTSIDE the process. The test makes a step really block in the kernel (open() of a FIFO
that has no writer); a monkeypatched open() would never prove that, and an in-process alarm only runs after the syscall returns."""
import os
import subprocess
import sys
import unittest
import warnings

warnings.simplefilter("ignore", ResourceWarning)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from api_helpers import *  # noqa: E402,F401,F403

NOW = "2026-10-05T09:00"


class Deadlines(unittest.TestCase):
    def setUp(self):
        self.e = Env([job("alpha", time="08:30")], step_deadline_s=2, trigger_deadline_s=2)
        self.fifo = os.path.join(self.e.tmp, "stuck.fifo")
        os.mkfifo(self.fifo)

    def tearDown(self):
        self.e.cleanup()

    def leftovers(self):
        r = subprocess.run(["pgrep", "-f", self.fifo], capture_output=True, text=True)
        return [p for p in r.stdout.split() if p != str(os.getpid())]

    def test_a_due_check_blocked_in_the_kernel_is_killed_and_the_next_tick_runs(self):
        r = self.e.run(["/bin/bash", TICK], CHRONOS_NOW=NOW, CHRONOS_TEST_BLOCK_FIFO=self.fifo)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.leftovers(), [], "the blocked child is still alive")
        self.assertEqual([n for n in os.listdir(self.e.cfg["state_dir"]) if n.startswith(("claim-", "ran-"))], [])
        # the very next tick, with nothing blocking, picks the job up
        r = self.e.run(["/bin/bash", TICK], CHRONOS_NOW=NOW)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue(self.e.wait_for(lambda: os.path.exists(os.path.join(self.e.cfg["state_dir"], "ran-alpha-2026-10-05"))), "the next tick did not run the job")


if __name__ == "__main__":
    unittest.main(verbosity=2, warnings="ignore")
