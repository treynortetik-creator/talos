#!/usr/bin/env python3
"""#1607: once a date (or slot) key is ran, failed or stalled the tick will not take it, so no "next run" may name it."""
import json
import os
import subprocess
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from api_helpers import Env, job, api, create_change, ROOT  # noqa: E402

NOW = "2026-10-05T10:00"                                  # a Monday
TODAY, TOMORROW = "2026-10-05T17:00:00-04:00", "2026-10-06T17:00:00-04:00"
UI = "import json, sys; sys.path.insert(0, sys.argv[1]); import server as S; print(json.dumps(S.describe_job(S.C.load_jobs(S.CFG)[0])))"


class NextAfterRunNow(unittest.TestCase):
    def env(self, j, *markers):
        e = Env([j])
        self.addCleanup(e.cleanup)
        for m in markers:
            e.touch(e.cfg["state_dir"], m)
        return e

    def snap_next(self, e, now=NOW):
        return api(e, ["snapshot"], now=now)[0]["schedules"][0]["next_run"]

    def test_a_spent_date_key_is_not_the_next_run(self):
        for kind in ("ran", "failed", "stalled"):
            with self.subTest(kind):
                e = self.env(job("digest", days="daily", time="17:00"), "%s-digest-2026-10-05" % kind)
                self.assertEqual(self.snap_next(e), TOMORROW)
                self.assertEqual(api(e, ["detail", "digest"], now=NOW)[0]["next_runs"][0], TOMORROW)

    def test_the_web_ui_server_agrees(self):
        e = self.env(job("digest", days="daily", time="17:00"), "ran-digest-2026-10-05")
        r = subprocess.run([sys.executable, "-c", UI, os.path.join(ROOT, "ui")],
                           env=e.env(CHRONOS_NOW=NOW, TZ="America/New_York"), capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 0, r.stderr)
        out = json.loads(r.stdout)
        self.assertTrue(out["next_fire"].startswith("2026-10-06T17:00"), out["next_fire"])
        self.assertTrue(out["next_fires"][0].startswith("2026-10-06T17:00"), out["next_fires"])
        self.assertEqual(out["next_in_s"], 31 * 3600)

    def test_a_preview_of_an_edit_skips_today_but_a_new_job_does_not(self):
        e = self.env(job("digest", days="daily", time="16:00"), "ran-digest-2026-10-05", "ran-fresh-2026-10-05")
        etag = api(e, ["snapshot"], now=NOW)[0]["schedules"][0]["etag"]
        edit = {"op": "update", "id": "digest", "base_etag": etag, "set": {"when": {"type": "daily", "time": "17:00"}}}
        self.assertEqual(api(e, ["validate"], edit, now=NOW)[0]["preview"]["next_runs"][0], TOMORROW)
        new = create_change("fresh", when={"type": "daily", "time": "17:00"})
        # publishing a new job retires the markers an earlier use of its id left, so they say nothing about it
        self.assertEqual(api(e, ["validate"], new, now=NOW)[0]["preview"]["next_runs"][0], TODAY)

    def test_a_job_with_times_skips_only_the_spent_slot(self):
        j = job("digest", days="daily", time="12:00", times=["12:00", "17:00"])
        e = self.env(j, "ran-digest-2026-10-05T1200")
        self.assertEqual(self.snap_next(e), TODAY)
        e.touch(e.cfg["state_dir"], "ran-digest-2026-10-05T1700")
        self.assertEqual(self.snap_next(e), "2026-10-06T12:00:00-04:00")

    def test_the_plain_marker_of_an_edited_job_counts_for_its_first_slot(self):
        e = self.env(job("digest", days="daily", time="12:00", times=["12:00", "17:00"]), "ran-digest-2026-10-05")
        self.assertEqual(self.snap_next(e), TODAY)

    def test_a_spent_one_shot_has_no_next_run(self):
        e = self.env(job("digest", once="2026-10-05T17:00", time="17:00"), "ran-digest-2026-10-05")
        self.assertIsNone(self.snap_next(e))


if __name__ == "__main__":
    unittest.main()
