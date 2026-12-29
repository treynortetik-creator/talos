#!/usr/bin/env python3
"""Approval must cover only the changes the owner saw."""
import json
import os
import sys
import unittest
import warnings

warnings.simplefilter("ignore", ResourceWarning)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_api_approval import make, edit_prompt, due_ids
from api_helpers import *  # noqa: E402,F401,F403

NOW = "2026-10-05T09:00"          # a Monday


def hand_edit_record(e, jid, **fields):
    jobs = json.load(open(e.cfg["jobs_file"]))
    for j in jobs:
        if j["id"] == jid:
            j.update(fields)
    json.dump(jobs, open(e.cfg["jobs_file"], "w"))


class UpdateOnAHeldJobDoesNotApproveTheOutsideChange(unittest.TestCase):
    def test_rename_of_a_held_job_leaves_it_held(self):
        e = Env([], approval_required=True)
        try:
            make(e, "alpha")
            edit_prompt(e, "alpha")
            s = sched(e, "alpha", now=NOW)
            self.assertEqual(s["today"], "held")
            change = {"op": "update", "id": "alpha", "base_etag": s["etag"], "set": {"name": "Renamed"}}
            env = e.env(CHRONOS_NOW=NOW, TZ=NY)
            v = cli(["api", "validate"], env, json.dumps(change))
            if v.returncode == 0:
                vv = json.loads(v.stdout)
                cli(["api", "apply"], env, json.dumps({"change": vv["normalized"], "expected_etag": vv["expected_etag"]}))
            self.assertEqual(sched(e, "alpha", now=NOW)["today"], "held", "a rename approved a prompt nobody reviewed")
            self.assertEqual(due_ids(e), [])
        finally:
            e.cleanup()


class UIApprovalsAreBound(unittest.TestCase):
    def setUp(self):
        self.e = Env([], approval_required=True)
        make(self.e, "alpha")
        self.ui = UIServer(self.e)

    def tearDown(self):
        self.ui.stop()
        self.e.cleanup()

    def test_approve_with_a_stale_content_hash_is_refused(self):
        edit_prompt(self.e, "alpha")
        seen = sched(self.e, "alpha")["content_hash"]                  # what the owner's screen showed
        edit_prompt(self.e, "alpha", "\nAnd one more thing nobody saw.\n")
        st, r = self.ui.req("POST", "/api/jobs/alpha/approve", {"content_hash": seen})
        self.assertEqual(st, 409, r)
        self.assertEqual(sched(self.e, "alpha")["today"], "held")

    def test_a_ui_prompt_save_does_not_approve_hand_edited_settings(self):
        hand_edit_record(self.e, "alpha", model="opus", allowed_tools=["Bash(curl:*)"])
        self.assertEqual(sched(self.e, "alpha")["today"], "held")
        st, r = self.ui.req("POST", "/api/jobs/alpha/prompt", {"content": "A new prompt.\n", "base_sha": None})
        self.assertEqual(st, 200, r)
        self.assertEqual(sched(self.e, "alpha")["today"], "held", "a prompt save approved a model + tool change it never showed")


class IdsAreFullMatched(unittest.TestCase):
    def test_validate_refuses_an_id_with_a_trailing_newline(self):
        e = Env([])
        try:
            out, r = api(e, ["validate"], create_change("alpha\n"), expect=1)
            self.assertEqual(out["error"]["code"], "schedule_invalid")
        finally:
            e.cleanup()


if __name__ == "__main__":
    unittest.main(verbosity=2, warnings="ignore")
