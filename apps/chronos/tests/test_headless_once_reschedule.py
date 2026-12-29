#!/usr/bin/env python3
"""The headless runner may switch off only the one-shot it opened."""
import sys
import unittest

from test_chronos import C, CLI, Env, job

DAY = "2026-10-05"


class HeadlessOnceReschedule(unittest.TestCase):
    def test_only_the_original_schedule_is_disabled(self):
        original = job("remind", once=DAY + "T15:00", time="15:00", days="daily")
        for moved in (False, True):
            with self.subTest(moved=moved):
                e = Env([original])
                self.addCleanup(e.cleanup)

                def run(*args):
                    result = e.run([sys.executable, CLI, *args], CHRONOS_NOW=DAY + "T15:15")
                    self.assertEqual(result.returncode, 0, result.stderr)

                # These are the runner's two bookkeeping steps. Edit between them.
                run("claim", "remind", DAY)
                run("runlog", "open", "--id", "remind", "--ds", DAY)
                current = dict(original, once="2026-10-06T15:00") if moved else original
                if moved:
                    e.set_jobs([current])
                run("disable-once", "remind", DAY)
                saved, = C.load_jobs(e.cfg)
                self.assertEqual((saved["once"], saved["enabled"]), (current["once"], moved))


if __name__ == "__main__":
    unittest.main()
