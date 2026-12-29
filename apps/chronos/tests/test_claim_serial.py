"""#448: a scheduled claim and a Run now claim of one multi-time job must not both succeed."""
import os
import sys
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime
from threading import BrokenBarrierError, Barrier
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from api_helpers import C, Env, job  # noqa: E402
import chronos_runlog as runs  # noqa: E402


class OneLiveClaimPerJob(unittest.TestCase):
    @contextmanager
    def race(self):
        gate = Barrier(2)
        check = C.other_run_live

        def checked(*args):
            result = check(*args)
            try:
                gate.wait(timeout=0.2)     # both readers finish before either mkdirs, unless the claim scan is serialized (a serialized scan always waits this out)
            except BrokenBarrierError:
                pass
            return result

        with patch.object(C, "other_run_live", checked), ThreadPoolExecutor(2) as pool:
            yield pool

    def test_scheduled_and_manual_claims_race(self):
        e = Env([job("daily", time="09:00", times=["09:00", "12:00"], in_session=True)])
        at = datetime.fromisoformat("2026-10-05T09:10")

        def take(manual):
            req = {"manual": manual, "runner": "session", "run_id": runs.new_run_id()}
            if not manual:
                req["ds"] = "2026-10-05T0900"
            return runs.claim_run(e.cfg, "daily", req, at)

        try:
            with self.race() as pool:
                result = list(pool.map(take, [False, True]))
            self.assertEqual(sum(r["ok"] for r in result), 1, result)
            # the live session claim keeps blocking a later caller
            again = runs.claim_run(e.cfg, "daily", {"manual": True, "runner": "session", "run_id": runs.new_run_id()}, at)
            self.assertFalse(again["ok"], again)
        finally:
            e.cleanup()

    def test_tick_claim_and_start_run_race(self):
        e = Env([job("daily", time="09:00", times=["09:00", "17:00"])])
        at = datetime.fromisoformat("2026-10-05T09:15")

        def run_now():
            try:
                C.start_run(e.cfg, "daily")
            except C.RunError as err:
                return err.msg
            return "STARTED"

        try:
            with patch.object(C, "now", lambda: at), patch("subprocess.Popen") as spawn, self.race() as pool:
                tick = pool.submit(C.claim, e.cfg, "daily", ds="2026-10-05T0900", at=at)
                manual = pool.submit(run_now)
                result = (tick.result(), manual.result())
            self.assertEqual(len(C.live_claims(e.cfg, "daily")), 1, result)
            self.assertIn(result, [("CLAIMED", "This job is already running (claim held)."), ("RUNNING_ELSEWHERE", "STARTED")])
            self.assertEqual(spawn.call_count, 1 if result[1] == "STARTED" else 0)
        finally:
            e.cleanup()


if __name__ == "__main__":
    unittest.main(verbosity=2)
