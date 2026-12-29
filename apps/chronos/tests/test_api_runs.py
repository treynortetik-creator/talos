#!/usr/bin/env python3
"""Session ownership, report recovery and headless start permissions."""
import datetime
import os
import sys
import time
import unittest
import warnings

warnings.simplefilter("ignore", ResourceWarning)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from api_helpers import *  # noqa: E402,F401,F403

NOW = "2026-10-05T07:45"           # a Monday; the job fires 07:30, window 180 min
DS = "2026-10-05"
RID1 = "r_" + "0" * 25 + "1"
RID2 = "r_" + "0" * 25 + "2"


def claim_req(rid=RID1, ds=DS, **kw):
    r = {"run_id": rid, "ds": ds, "fire_at": ds + "T07:30:00-04:00", "manual": False, "again": False, "runner": "session", "bridge_instance": "inst-a"}
    r.update(kw)
    return r


class Base(unittest.TestCase):
    cfg = {}

    def setUp(self):
        self.e = Env([job("morning", time="07:30", in_session=True, headless=False)], **self.cfg)
        self.st = self.e.cfg["state_dir"]

    def tearDown(self):
        self.e.cleanup()

    def claim(self, req=None, now=NOW, expect=0, jid="morning"):
        return api(self.e, ["claim", jid], req if req is not None else claim_req(), now=now, expect=expect)[0]

    def finish(self, rid=RID1, status="ok", report="All good\n", now=NOW, expect=0, jid="morning"):
        return api(self.e, ["finish", jid], {"run_id": rid, "status": status, "report": report}, now=now, expect=expect)[0]

    def p(self, *parts):
        return os.path.join(self.st, *parts)

    def rows(self):
        p = self.e.cfg["runs_file"]
        return [json.loads(l) for l in open(p)] if os.path.exists(p) else []


class Claims(Base):
    def test_recreated_job_can_claim_its_own_first_run(self):
        self.assertTrue(self.claim()["ok"])
        self.assertTrue(self.finish()["ok"])
        old = sched(self.e, "morning", now=NOW)
        apply_ok(self.e, {"op": "delete", "id": "morning", "base_etag": old["etag"]}, now=NOW)
        apply_ok(self.e, create_change("morning", name="Different job",
                 when={"type": "daily", "time": "08:00"}), now=NOW)
        result = self.claim(claim_req(RID2, fire_at=DS + "T08:00:00-04:00"), now=DS + "T08:01")
        self.assertTrue(result["ok"], result)
        old_result, _ = api(self.e, ["run-result", "morning", RID1])
        self.assertEqual(old_result["report"], "All good\n")

    def rest(self, jid, days=3):
        C.write_limit_hold(self.e.cfg, jid, time.time() + days * 86400)
        return C.limit_hold_path(self.e.cfg, jid)

    def test_an_edit_keeps_the_usage_limit_rest(self):
        apply_ok(self.e, create_change("news", when={"type": "daily", "time": "07:30"}, runner="headless"), now=DS + "T06:00")
        hold = self.rest("news")
        apply_ok(self.e, {"op": "update", "id": "news", "base_etag": sched(self.e, "news", now=DS + "T06:00")["etag"], "set": {"name": "Other"}}, now=DS + "T06:00")
        self.assertTrue(os.path.exists(hold))

    def test_a_held_job_cannot_be_claimed(self):
        e = Env([job("morning", time="07:30", in_session=True, headless=False)], approval_required=True)
        try:
            self.assertEqual(api(e, ["claim", "morning"], claim_req(), now=NOW)[0], {"ok": False, "reason": "held"})
            self.assertFalse(os.path.exists(os.path.join(e.cfg["state_dir"], "claim-morning-" + DS)))
        finally:
            e.cleanup()

    def test_a_restricted_or_command_job_is_never_claimed_by_a_session(self):
        self.e.set_jobs([job("rest", time="07:30", restricted=True, allowed_tools=["Read"]), job("cmd", time="07:30", kind="command", command="true")])
        for jid in ("rest", "cmd"):
            r = api(self.e, ["claim", jid], claim_req(), now=NOW, expect=1)[1]
            self.assertEqual(err(r)["code"], "schedule_invalid", jid)


class Finish(Base):

    def test_old_run_finishing_preserves_a_new_one_shot_date(self):
        api(self.e, ["config", "set", "session_runner", "talos"])
        self.assertTrue(self.claim()["ok"])
        change = {"op": "update", "id": "morning",
                  "base_etag": sched(self.e, "morning", now=NOW)["etag"],
                  "set": {"when": {"type": "once", "at": "2026-10-06T10:00"}}}
        self.assertTrue(apply_ok(self.e, change, now=NOW)["ok"])
        self.assertTrue(sched(self.e, "morning", now=NOW)["enabled"])
        self.assertTrue(self.finish()["ok"])
        self.assertTrue(sched(self.e, "morning", now=NOW)["enabled"])

    def test_retry_after_run_log_write_failure_does_not_give_its_report_to_an_empty_run(self):
        from unittest.mock import patch
        import chronos_runlog as runlog
        self.assertTrue(self.claim()["ok"])
        self.assertTrue(self.finish(status="failed", report="")["ok"])
        later = DS + "T07:46"
        self.assertTrue(self.claim(claim_req(RID2, manual=True, again=True), now=later)["ok"])
        at = datetime.datetime.fromisoformat(later)
        with patch.object(runlog, "append_row", side_effect=OSError("run log unavailable")):
            with self.assertRaisesRegex(OSError, "run log unavailable"):
                runlog.finish_run(self.e.cfg, "morning", {"run_id": RID2, "status": "ok", "report": "Second attempt"}, at)
        day = C.report_path(self.e.cfg, "morning", DS)
        self.assertTrue(os.path.isfile(day))
        first = self.rows()[0]
        os.utime(day, (first["start_ts"] + 60, first["start_ts"] + 60))
        self.assertTrue(self.finish(RID2, status="failed", report="", now=later)["ok"])
        for rid in (RID1, RID2):
            result, _ = api(self.e, ["run-result", "morning", rid], now=later)
            self.assertIsNone(result["report"], result)
            self.assertFalse(result["run"]["has_report"])

    def test_empty_retry_preserves_the_earlier_daily_only_report(self):
        import chronos_runlog as runlog
        self.assertTrue(self.claim()["ok"])
        self.assertTrue(self.finish(report="Daily copy only")["ok"])
        os.unlink(runlog.run_report_path(self.e.cfg, "morning", DS, RID1))
        day = C.report_path(self.e.cfg, "morning", DS)
        first = self.rows()[0]
        os.utime(day, (first["start_ts"], first["start_ts"]))
        later = DS + "T08:00"
        self.assertTrue(self.claim(claim_req(RID2, manual=True, again=True), now=later)["ok"])
        self.assertTrue(self.finish(RID2, status="failed", report="", now=later)["ok"])
        earlier, _ = api(self.e, ["run-result", "morning", RID1], now=later)
        self.assertEqual(earlier["report"], "Daily copy only")
        retry, _ = api(self.e, ["run-result", "morning", RID2], now=later)
        self.assertIsNone(retry["report"])

    def test_ok_writes_the_marker_the_per_run_report_the_old_path_copy_and_releases_both_claim_files(self):
        self.claim()
        old = os.umask(0o022)
        try:
            self.assertTrue(self.finish()["ok"])
        finally:
            os.umask(old)
        for path in (self.e.cfg["runs_file"], self.p("reports", "morning-%s-%s.md" % (DS, RID1))):
            self.assertEqual(os.stat(path).st_mode & 0o777, 0o600)
        self.assertTrue(os.path.exists(self.p("ran-morning-" + DS)))
        self.assertEqual(open(self.p("reports", "morning-%s-%s.md" % (DS, RID1))).read(), "All good\n")
        self.assertEqual(open(self.p("reports", "morning-%s.md" % DS)).read(), "All good\n")            # the old per-day path: a copy of the latest
        self.assertFalse(os.path.exists(self.p("claim-morning-" + DS)))
        self.assertFalse(os.path.exists(self.p("claim-morning-%s.owner.json" % DS)))
        row = self.rows()[-1]
        self.assertEqual((row["job"], row["run_id"], row["ds"], row["runner"], row["status"], row["ok"]), ("morning", RID1, DS, "session", "ok", True))

    def test_finish_from_a_different_run_id_is_not_owner_and_changes_nothing(self):
        self.claim()
        self.assertEqual(self.finish(RID2), {"ok": False, "reason": "not_owner"})
        self.assertTrue(os.path.isdir(self.p("claim-morning-" + DS)))
        self.assertTrue(os.path.exists(self.p("claim-morning-%s.owner.json" % DS)))
        self.assertFalse(os.path.exists(self.p("ran-morning-" + DS)))
        self.assertEqual(self.finish(RID1)["ok"], True)                                                  # the real owner still can

    def test_finish_never_closes_a_headless_run(self):
        self.claim(claim_req(runner="headless", bridge_instance=""))
        self.assertEqual(self.finish(), {"ok": False, "reason": "not_owner"})
        self.assertTrue(os.path.isdir(self.p("claim-morning-" + DS)))


class Orphans(Base):

    def test_finishing_an_orphan_as_session_ended_writes_failed_and_nothing_re_runs(self):
        self.claim()
        self.assertEqual(self.finish(RID1, "session_ended", ""), {"ok": True})
        self.assertTrue(os.path.exists(self.p("failed-morning-" + DS)))
        self.assertEqual(api(self.e, ["orphans", "--bridge-instance", "inst-b"], now=NOW)[0], {"orphans": []})
        out, _ = api(self.e, ["due", "--for", "session"], now=NOW)
        self.assertEqual(out["due"], [])


class SessionPrompt(Base):

    def test_a_held_job_is_refused_with_held(self):
        e = Env([job("morning", time="07:30", in_session=True, headless=False)], approval_required=True)
        try:
            self.assertEqual(err(api(e, ["session-prompt", "morning"], now=NOW, expect=1)[1])["code"], "held")
        finally:
            e.cleanup()

    def test_restricted_command_unknown_and_bad_ids(self):
        self.e.set_jobs([job("rest", restricted=True, allowed_tools=["Read"]), job("cmd", kind="command", command="true")])
        self.assertEqual(err(api(self.e, ["session-prompt", "rest"], now=NOW, expect=1)[1])["code"], "schedule_invalid")
        self.assertEqual(err(api(self.e, ["session-prompt", "cmd"], now=NOW, expect=1)[1])["code"], "schedule_invalid")
        self.assertEqual(err(api(self.e, ["session-prompt", "nope"], now=NOW, expect=1)[1])["code"], "not_found")
        self.assertEqual(err(api(self.e, ["session-prompt", "../x"], now=NOW, expect=1)[1])["code"], "bad_request")


class StartHeadless(unittest.TestCase):

    def test_a_held_job_is_not_started(self):
        e = Env([job("bg", time="07:30")], approval_required=True)
        try:
            self.assertEqual(api(e, ["start", "bg"], {"again": False}, now=NOW)[0]["code"], "held")
        finally:
            e.cleanup()


class Probe(unittest.TestCase):
    def setUp(self):
        self.e = Env([job("bg", time="07:30")], probe_timeout_s=3)
        self.ld = os.path.join(self.e.tmp, "launchd")
        self.kw = {"CHRONOS_LAUNCHCTL": os.path.join(ROOT, "tests", "fake-launchctl.sh"), "FAKE_LAUNCHCTL_DIR": self.ld}

    def tearDown(self):
        self.e.cleanup()

    def block(self):
        open(self.e.cfg["blocked_file"], "w").write(json.dumps({"reason": "launch_stalled", "id": "bg", "ds": DS}))

    def test_probe_ok_clears_the_block_and_runs_claude_the_way_a_real_run_does(self):
        self.block()
        out, _ = api(self.e, ["probe"], {}, now=NOW, **self.kw)
        self.assertEqual((out["ok"], out["stalled_in_window"]), (True, []))
        self.assertFalse(os.path.exists(self.e.cfg["blocked_file"]))
        log = open(self.e.fake_log).read()
        self.assertIn('"telegram@claude-plugins-official":false', log)                 # the same plugin-off settings as a real run
        self.assertIn("CWD=" + self.e.cfg["workspace"].replace("/private", ""), log)


if __name__ == "__main__":
    unittest.main()
