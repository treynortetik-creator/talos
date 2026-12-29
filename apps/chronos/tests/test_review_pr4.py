#!/usr/bin/env python3
"""Report access stays local to the job and preserves previous runs."""
import json
import os
import sys
import unittest
import warnings

warnings.simplefilter("ignore", ResourceWarning)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from api_helpers import *  # noqa: E402,F401,F403

DS = "2026-10-05"
RID1 = "r_" + "0" * 25 + "1"


def claim_req(rid, ds=DS, fire="07:30"):
    return {"run_id": rid, "ds": ds, "fire_at": ds + "T" + fire + ":00-04:00", "manual": False, "again": False,
            "runner": "session", "bridge_instance": "inst-a"}


def raw(e, args, now="2026-10-08T09:00", stdin=""):
    env = e.env(CHRONOS_NOW=now)
    env["TZ"] = NY
    r = cli(["api"] + list(args), env, stdin)
    return json.loads(r.stdout), r


class _ReportBase(unittest.TestCase):
    def setUp(self):
        self.e = Env([job("morning", time="07:30", in_session=True, headless=False),
                      job("quiet", time="08:00", in_session=True, headless=False)])
        self.reports = self.e.cfg["reports_dir"]
        self.outside = os.path.join(self.e.tmp, "outside")
        os.makedirs(self.outside)
        self.secret = os.path.join(self.outside, "secret.md")
        with open(self.secret, "w") as fh:
            fh.write("SECRET-NOT-A-REPORT\n")

    def tearDown(self):
        self.e.cleanup()

    def run_one(self, rid, report, ds=DS, status="ok", jid="morning"):
        api(self.e, ["claim", jid], claim_req(rid, ds), now=ds + "T07:45")
        api(self.e, ["finish", jid], {"run_id": rid, "status": status, "report": report}, now=ds + "T07:50")

    def run_file(self, rid=RID1, ds=DS, jid="morning"):
        return os.path.join(self.reports, "%s-%s-%s.md" % (jid, ds, rid))

    def day_file(self, ds=DS, jid="morning"):
        return os.path.join(self.reports, "%s-%s.md" % (jid, ds))


class DateKeyEdges(unittest.TestCase):
    def tearDown(self):
        self.e.cleanup()

    def test_rearmed_one_shot_moves_its_key_and_keeps_the_old_report(self):
        self.e = Env([job("remind", once="2026-10-06T15:00", time="15:00", days="daily", in_session=True, headless=False)], session_runner="talos")
        api(self.e, ["claim", "remind"], claim_req(RID1, "2026-10-06", "15:00"), now="2026-10-06T15:05")
        api(self.e, ["finish", "remind"], {"run_id": RID1, "status": "ok", "report": "First.\n"}, now="2026-10-06T15:06")
        self.e.set_jobs([job("remind", once="2026-10-08T15:00", time="15:00", days="daily", in_session=True, headless=False)])
        self.assertEqual(sched(self.e, "remind", now="2026-10-07T09:00")["date_key"], "2026-10-08")
        out, _ = api(self.e, ["report", "remind", "--date", "2026-10-06"], now="2026-10-07T09:00")
        self.assertEqual(out["report"], "First.\n")


class ReportFiles(_ReportBase):
    def test_symlinked_run_report_pointing_outside_reports_dir_is_refused(self):
        """An unrestricted headless job writes its own report into reports/ (bin/chronos-run.sh), so a prompt-injected job can
        plant a symlink there. ui/server.py view_file() already refuses anything whose realpath leaves REPORTS_DIR; the new
        verb follows the link and hands the target to the client."""
        self.run_one(RID1, "real\n")
        os.remove(self.run_file())
        os.symlink(self.secret, self.run_file())
        out, _ = raw(self.e, ["report", "morning", "--run", RID1])
        self.assertNotIn("SECRET-NOT-A-REPORT", json.dumps(out))
        self.assertEqual(out.get("error", {}).get("code"), "not_found", out)

    def test_symlinked_day_report_is_refused(self):
        self.run_one(RID1, "real\n")
        os.remove(self.run_file())
        os.remove(self.day_file())
        os.symlink(self.secret, self.day_file())
        out, _ = raw(self.e, ["report", "morning", "--date", DS])
        self.assertNotIn("SECRET-NOT-A-REPORT", json.dumps(out))

    def test_run_id_read_from_runs_jsonl_is_validated_before_a_path_is_built(self):
        """The PR says 'paths are never built from unvalidated input'. --run is validated, but with --date (or no selector) the
        run id comes from runs.jsonl and goes straight into run_report_path(). A row whose run_id carries '/..' walks out of
        reports/ once the matching directory exists."""
        self.run_one(RID1, "real\n")
        evil = "x/../../../../outside/secret"
        os.makedirs(os.path.join(self.reports, "morning-%s-x" % DS))
        with open(self.e.cfg["runs_file"], "a") as fh:
            fh.write(json.dumps({"job": "morning", "kind": "schedule", "run_id": evil, "ds": DS, "start_ts": 4102444800,
                                 "duration_s": 1, "ok": True, "status": "ok", "runner": "session"}) + "\n")
        out, _ = raw(self.e, ["report", "morning", "--date", DS])
        self.assertNotIn("SECRET-NOT-A-REPORT", json.dumps(out))

    def test_late_note_is_not_silently_cut_to_280_chars(self):
        """`report` reuses schedule_run(), which cuts late_note to 280 characters for the list view. The read verb is where the
        whole stored text is supposed to come back; at minimum a cut must be flagged like `truncated` is."""
        self.run_one(RID1, "on time\n")
        note = "L" * 1000
        api(self.e, ["finish", "morning"], {"run_id": RID1, "status": "ok", "report": note}, now=DS + "T08:30")
        out, _ = raw(self.e, ["report", "morning", "--run", RID1])
        self.assertTrue(out.get("late_note") == note or out.get("late_note_truncated") is True, len(out.get("late_note", "")))


if __name__ == "__main__":
    unittest.main(verbosity=2, warnings="ignore")
