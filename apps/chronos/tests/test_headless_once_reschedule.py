#!/usr/bin/env python3
"""#1801: a one-shot rescheduled while its background (headless) run is going stays on when that run finishes:
the run switches off only the one-shot it started under."""
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
import warnings

warnings.simplefilter("ignore", ResourceWarning)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_chronos import C, CLI, FAKE, ROOT, Env, job  # noqa: E402


class HeadlessOnceReschedule(unittest.TestCase):
    def _wait_opened(self, e, p):
        """Until the run has recorded the one-shot it started under (its owner file), so the owner's edit lands mid-run."""
        path = C.owner_path(e.cfg, "remind", "2026-10-05")
        end = time.monotonic() + 30
        while time.monotonic() < end and p.poll() is None:
            try:
                with open(path) as fh:
                    if "once" in json.load(fh):
                        return
            except (OSError, ValueError):
                pass
            time.sleep(0.05)
        self.fail("the run never wrote its owner file")

    def _run(self, reschedule_to, before_open=False):
        slow = tempfile.NamedTemporaryFile("w", suffix=".sh", delete=False)
        slow.write('#!/bin/bash\nuntil [ -e "$GO" ]; do sleep 0.05; done\nexec "$REAL_FAKE" "$@"\n')
        slow.close()
        os.chmod(slow.name, 0o755)
        e = Env([job("remind", once="2026-10-05T15:00", time="15:00", days="daily")], claude_bin=slow.name)
        try:
            env = dict(CHRONOS_NOW="2026-10-05T15:15", REAL_FAKE=FAKE, GO=os.path.join(e.tmp, "go"))
            e.run([sys.executable, CLI, "claim", "remind", "2026-10-05"], **env)
            if before_open:
                e.set_jobs([job("remind", once=reschedule_to, time="15:00", days="daily")])
            p = subprocess.Popen(["/bin/bash", os.path.join(ROOT, "bin", "chronos-run.sh"), "remind", "2026-10-05"], env=e.env(**env),
                                 stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
            self._wait_opened(e, p)
            if reschedule_to and not before_open:
                e.set_jobs([job("remind", once=reschedule_to, time="15:00", days="daily")])
            open(env["GO"], "w").close()
            out, _ = p.communicate(timeout=60)
            with open(e.cfg["jobs_file"]) as fh:
                return [(j["once"], j["enabled"]) for j in json.load(fh)], out
        finally:
            e.cleanup()
            os.unlink(slow.name)

    def test_rescheduled_one_shot_stays_on(self):
        state, out = self._run("2026-10-06T15:00")
        self.assertIn("OK remind", out)
        self.assertEqual(state, [("2026-10-06T15:00", True)], out)

    def test_rescheduled_between_the_claim_and_the_run_stays_on(self):
        state, out = self._run("2026-10-06T15:00", before_open=True)
        self.assertIn("OK remind", out)
        self.assertEqual(state, [("2026-10-06T15:00", True)], out)

    def test_unchanged_one_shot_still_switches_off(self):
        state, out = self._run(None)
        self.assertEqual(state, [("2026-10-05T15:00", False)], out)


if __name__ == "__main__":
    unittest.main(verbosity=2)
