#!/usr/bin/env python3
"""Approval holds for outside edits, migration and recovery of older records."""
import os
import stat
import sys
import unittest
import warnings

warnings.simplefilter("ignore", ResourceWarning)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from api_helpers import *  # noqa: E402,F401,F403

NOW = "2026-10-05T09:00"          # a Monday; the jobs below fire at 08:30 with a 180 minute window


def make(e, jid, **kw):
    kw.setdefault("when", {"type": "weekdays", "time": "08:30"})
    kw.setdefault("runner", "headless")
    return apply_ok(e, create_change(jid, **kw), now="2026-10-05T08:00")      # made before its time: one made after it first runs the next day


def due_ids(e, now=NOW):
    r, lines = e.due(now)
    assert r.returncode == 0, r.stderr
    return [l.split("|")[0] for l in lines]


def approved_path(e, jid):
    return os.path.join(e.cfg["state_dir"], "approved", "%s.json" % jid)


def edit_prompt(e, jid, extra="\nAlso do something new.\n"):
    open(os.path.join(e.cfg["jobs_dir"], jid, "prompt.md"), "a").write(extra)


class ApprovedRecord(unittest.TestCase):
    def setUp(self):
        self.e = Env([], approval_required=True)
        make(self.e, "alpha")

    def tearDown(self):
        self.e.cleanup()

    def test_apply_writes_the_record_0600_with_hash_prompt_guard_time_and_via(self):
        p = approved_path(self.e, "alpha")
        self.assertEqual(stat.S_IMODE(os.stat(p).st_mode), 0o600)
        rec = json.load(open(p))
        self.assertEqual(rec["content_hash"], expected_content_hash(self.e, "alpha"))
        self.assertEqual(rec["prompt"], "Do the thing.\n")

    def test_a_hand_edited_prompt_is_held_everywhere(self):
        edit_prompt(self.e, "alpha")
        s = sched(self.e, "alpha")
        self.assertTrue(s["changed_outside"])
        self.assertEqual(s["today"], "held")
        self.assertEqual(due_ids(self.e), [])                                      # not due
        r = self.e.run([sys.executable, CLI, "claim", "alpha"], CHRONOS_NOW=NOW)
        self.assertEqual((r.stdout.strip(), r.returncode), ("HELD", 1))             # not claimable
        r = self.e.run([sys.executable, CLI, "run", "alpha"], CHRONOS_NOW=NOW)      # `start`
        self.assertEqual(r.returncode, 1)
        self.assertIn("HELD", r.stderr)
        r = self.e.run([sys.executable, CLI, "prompt", "alpha"], CHRONOS_NOW=NOW)    # the prompt a run would get
        self.assertNotEqual(r.returncode, 0)
        self.assertNotIn("Also do something new", r.stdout)
        self.assertFalse(os.path.isdir(os.path.join(self.e.cfg["state_dir"], "claim-alpha-2026-10-05")))

    def test_deleting_the_approved_folder_holds_every_job(self):
        make(self.e, "beta")
        for n in os.listdir(os.path.join(self.e.cfg["state_dir"], "approved")):
            os.remove(os.path.join(self.e.cfg["state_dir"], "approved", n))
        self.assertEqual({s["today"] for s in snap(self.e)["schedules"]}, {"held"})
        self.assertEqual(due_ids(self.e), [])

    def test_adopt_makes_a_held_job_runnable_again(self):
        edit_prompt(self.e, "alpha")
        s = sched(self.e, "alpha")
        out, _ = api(self.e, ["apply"], {"change": {"op": "adopt", "id": "alpha", "content_hash": s["content_hash"]}, "expected_etag": s["etag"]})
        self.assertTrue(out["ok"])
        self.assertEqual(json.load(open(approved_path(self.e, "alpha")))["via"], "api_apply")
        self.assertEqual(sched(self.e, "alpha")["today"], "waiting")
        self.assertEqual(due_ids(self.e), ["alpha"])

    def test_adopt_with_a_stale_hash_is_a_conflict(self):
        s = sched(self.e, "alpha")
        edit_prompt(self.e, "alpha")                                                # the file moves after the owner looked
        _, r = api(self.e, ["apply"], {"change": {"op": "adopt", "id": "alpha", "content_hash": s["content_hash"]}, "expected_etag": s["etag"]}, expect=1)
        self.assertEqual(err(r)["code"], "schedule_conflict")
        self.assertEqual(sched(self.e, "alpha")["today"], "held")

    def test_hand_editing_the_job_settings_that_matter_also_holds(self):
        jobs = json.load(open(self.e.cfg["jobs_file"]))
        jobs[0]["restricted"] = False
        jobs[0]["model"] = "opus"                                                   # model is part of content_hash
        json.dump(jobs, open(self.e.cfg["jobs_file"], "w"))
        self.assertEqual(sched(self.e, "alpha")["today"], "held")


class ApprovedRecordThroughTheUi(unittest.TestCase):
    def setUp(self):
        self.e = Env([], approval_required=True)
        make(self.e, "alpha")
        self.ui = UIServer(self.e)

    def tearDown(self):
        self.ui.stop()
        self.e.cleanup()

    def test_approve_as_it_is_on_disk_is_token_gated_and_writes_via_ui(self):
        edit_prompt(self.e, "alpha")
        self.assertEqual(self.ui.req("POST", "/api/jobs/alpha/approve", {}, token=False)[0], 401)
        st, r = self.ui.req("GET", "/api/jobs/alpha")
        self.assertTrue(r["held"])
        self.assertTrue(r["changed_outside"])
        st, r = self.ui.req("POST", "/api/jobs/alpha/approve", {})
        self.assertEqual(st, 400, r)                                                  # the hash of what was reviewed is required
        st, r = self.ui.req("POST", "/api/jobs/alpha/approve", {"content_hash": sched(self.e, "alpha")["content_hash"]})
        self.assertEqual(st, 200, r)
        rec = json.load(open(approved_path(self.e, "alpha")))
        self.assertEqual(rec["via"], "ui")
        self.assertIn("Also do something new", rec["prompt"])                         # approved exactly as it was on disk
        self.assertEqual(sched(self.e, "alpha")["today"], "waiting")

    def test_a_ui_settings_save_on_a_held_job_does_not_approve_what_changed_outside(self):
        edit_prompt(self.e, "alpha")
        self.assertEqual(self.ui.req("POST", "/api/jobs/alpha/schedule", {"time": "08:45"})[0], 200)
        self.assertEqual(sched(self.e, "alpha")["today"], "held")


class Migrate(unittest.TestCase):
    """`chronos api migrate`: the interactive y/N baseline for a 0.2 install (the same steps as `talos-app schedules adopt`)."""

    def test_approve_convert_and_switch(self):
        e = Env([job("keep", time="08:30"), job("skip", time="08:30"), job("dual", in_session=True, time="08:30")])
        try:
            # prompts, in order: approve keep, approve skip, approve dual, then convert dual to session-only
            out, r = api(e, ["migrate"], stdin="y\nn\ny\ny\n")
            self.assertEqual(out["approved"], ["keep", "dual"])
            self.assertEqual(out["held"], ["skip"])
            self.assertEqual(out["converted"], ["dual"])
            self.assertTrue(out["switched"])
            self.assertIn("Approve", r.stderr)
            v, _ = api(e, ["version"])
            self.assertEqual((v["session_runner"], v["approval_required"]), ("talos", True))
            s = {x["id"]: x for x in snap(e)["schedules"]}
            self.assertEqual(s["keep"]["today"], "waiting")
            self.assertEqual(s["skip"]["today"], "held")
            self.assertEqual((s["dual"]["runner"], s["dual"]["today"]), ("session", "waiting"))     # a job migrate converts is never held
            self.assertEqual(json.load(open(approved_path(e, "keep")))["via"], "migrate")
        finally:
            e.cleanup()

    def test_declining_the_conversion_keeps_both_and_does_not_switch(self):
        e = Env([job("dual", in_session=True, time="08:30")])
        try:
            out, _ = api(e, ["migrate"], stdin="y\nn\n")
            self.assertEqual((out["converted"], out["switched"], out["blocking"]), ([], False, ["dual"]))
            v, _ = api(e, ["version"])
            self.assertEqual((v["session_runner"], v["approval_required"]), ("hook", False))
        finally:
            e.cleanup()


class SessionStartHook(unittest.TestCase):
    def run_hook(self, e, now="2026-10-05T07:00"):
        r = e.run([sys.executable, HOOK], CHRONOS_NOW=now)
        self.assertEqual(r.returncode, 0, r.stderr)
        return json.loads(r.stdout)["hookSpecificOutput"]["additionalContext"]

    def test_a_held_job_is_not_armed(self):
        e = Env([], approval_required=True)
        try:
            make(e, "sess", runner="session")
            self.assertIn("sess", self.run_hook(e))
            edit_prompt(e, "sess")
            self.assertNotIn("sess", self.run_hook(e))
        finally:
            e.cleanup()


class ApprovedToolsAreRecorded(unittest.TestCase):
    """#1765: the record keeps the approved permissions mode and allowed tools, so a review can diff them."""
    TOOLS = ["Read(/home/alex/notes/**)", "Bash(date)"]

    def setUp(self):
        self.e = Env([], approval_required=True)
        make(self.e, "scout", permissions="restricted", allowed_tools=list(self.TOOLS))

    def tearDown(self):
        self.e.cleanup()

    def approved(self):
        out, _ = api(self.e, ["approved", "scout"])
        return out

    def widen_by_hand(self, extra):
        jobs = json.load(open(self.e.cfg["jobs_file"]))
        jobs[0]["allowed_tools"] = list(jobs[0]["allowed_tools"]) + extra
        json.dump(jobs, open(self.e.cfg["jobs_file"], "w"))

    def test_a_tools_only_outside_edit_holds_the_job_and_the_record_keeps_the_approved_tools(self):
        self.widen_by_hand(["Edit(/home/alex/notes/**)", "Bash(touch /home/alex/x)"])
        self.assertEqual(sched(self.e, "scout")["today"], "held")
        self.assertEqual(self.approved()["allowed_tools"], self.TOOLS)      # what was approved, not what is on disk

    def strip_to_old_format(self, **extra):
        p = approved_path(self.e, "scout")
        rec = json.load(open(p))
        rec.pop("permissions", None)
        rec.pop("allowed_tools", None)
        rec.update(extra)
        json.dump(rec, open(p, "w"))

    def raw(self):
        return json.load(open(approved_path(self.e, "scout")))

    def test_an_old_record_of_a_job_already_edited_stays_unknown(self):
        self.strip_to_old_format()
        self.widen_by_hand(["Edit(/home/alex/notes/**)"])                     # the disk no longer is what was approved
        self.assertEqual(sched(self.e, "scout")["today"], "held")
        self.assertNotIn("allowed_tools", self.approved())
        self.assertNotIn("allowed_tools", self.raw())

    def test_the_backfill_is_skipped_when_the_record_belongs_to_another_user(self):
        """#1770: `sudo chronos api snapshot` must not rewrite the owner's record as root."""
        sys.path.insert(0, os.path.join(ROOT, "lib"))
        import chronos_write as W
        self.strip_to_old_format()
        job_row = json.load(open(self.e.cfg["jobs_file"]))[0]
        real = os.geteuid
        os.geteuid = lambda: os.stat(approved_path(self.e, "scout")).st_uid + 1
        try:
            self.assertNotIn("allowed_tools", W.backfill_tools(self.e.cfg, job_row))
        finally:
            os.geteuid = real
        self.assertNotIn("allowed_tools", self.raw())
        self.assertIn("allowed_tools", W.backfill_tools(self.e.cfg, job_row))     # the owner still fills it in


class ApprovedTriggersAreCounted(unittest.TestCase):
    """#2439: the record keeps how many event triggers were approved, so a review can say that the last one was removed."""
    TRIGGERS = [{"type": "webhook"}, {"type": "file", "path": "/tmp/drop-box"}]

    def setUp(self):
        self.e = Env([], approval_required=True)
        make(self.e, "scout")
        self.edit(triggers=self.TRIGGERS)
        self.adopt()

    def tearDown(self):
        self.e.cleanup()

    def edit(self, **kw):
        jobs = json.load(open(self.e.cfg["jobs_file"]))
        jobs[0].update(kw)
        json.dump(jobs, open(self.e.cfg["jobs_file"], "w"))

    def adopt(self):
        s = sched(self.e, "scout")
        api(self.e, ["apply"], {"change": {"op": "adopt", "id": "scout", "content_hash": s["content_hash"]}, "expected_etag": s["etag"]})

    def approved(self):
        return api(self.e, ["approved", "scout"])[0]

    def test_the_record_keeps_the_approved_number_when_the_triggers_are_removed(self):
        self.edit(triggers=[])
        self.assertEqual(sched(self.e, "scout")["today"], "held")
        self.assertEqual(self.approved()["triggers_count"], 2)


if __name__ == "__main__":
    unittest.main(verbosity=2, warnings="ignore")
