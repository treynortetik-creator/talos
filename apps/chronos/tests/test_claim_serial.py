"""#448: a scheduled claim and a Run now claim of one multi-time job must not both succeed."""
import os
import sys
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from threading import BrokenBarrierError, Barrier
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from api_helpers import C, Env, job  # noqa: E402
import chronos_runlog as runs  # noqa: E402


class OneLiveClaimPerJob(unittest.TestCase):
    def test_scheduled_and_manual_claims_race(self):
        e = Env([job("daily", time="09:00", times=["09:00", "12:00"], in_session=True)])
        at = datetime.fromisoformat("2026-10-05T09:10")
        gate = Barrier(2)
        check = C.other_run_live

        def checked(*args):
            result = check(*args)
            try:
                gate.wait(timeout=1)     # both readers finish before either mkdirs, unless the claim scan is serialized
            except BrokenBarrierError:
                pass
            return result

        def take(manual):
            req = {"manual": manual, "runner": "session", "run_id": runs.new_run_id()}
            if not manual:
                req["ds"] = "2026-10-05T0900"
            return runs.claim_run(e.cfg, "daily", req, at)

        try:
            with patch.object(C, "other_run_live", checked), ThreadPoolExecutor(2) as pool:
                result = list(pool.map(take, [False, True]))
            self.assertEqual(sum(r["ok"] for r in result), 1, result)
            live = [r for r in result if r["ok"]]
            self.assertEqual(live[0]["ok"], True)
            # the live session claim keeps blocking a later caller
            again = runs.claim_run(e.cfg, "daily", {"manual": True, "runner": "session", "run_id": runs.new_run_id()}, at)
            self.assertFalse(again["ok"], again)
        finally:
            e.cleanup()


if __name__ == "__main__":
    unittest.main(verbosity=2)
