#!/usr/bin/env python3
"""Schedule permissions, conflicting writes, recoverable edits and deletion."""
import errno
import os
import shutil
import stat
import sys
import unittest
import warnings
from unittest.mock import patch

warnings.simplefilter("ignore", ResourceWarning)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from api_helpers import *  # noqa: E402,F401,F403
import chronos_write as W  # noqa: E402


def jobs_bytes(e):
    return open(e.cfg["jobs_file"], "rb").read()


def prompt_path(e, jid):
    return os.path.join(e.cfg["jobs_dir"], jid, "prompt.md")


class Validate(unittest.TestCase):
    def setUp(self):
        self.e = Env([job("alpha")])

    def tearDown(self):
        self.e.cleanup()

    def test_restricted_cannot_run_in_session(self):
        _, r = api(self.e, ["validate"], create_change("fresh", permissions="restricted", runner="session"), expect=1)
        self.assertEqual(err(r)["code"], "schedule_invalid")
        v = validated(self.e, create_change("fresh", permissions="restricted", runner="headless", allowed_tools=["Read"]))
        self.assertTrue(v["ok"])

    def test_model_denylist_applies(self):
        e = Env([], model_denylist=["haiku"])
        try:
            _, r = api(e, ["validate"], create_change("fresh", model="haiku"), expect=1)
            self.assertIn("draft.model", [f["path"] for f in err(r)["fields"]])
        finally:
            e.cleanup()


class Apply(unittest.TestCase):
    def setUp(self):
        self.e = Env([job("alpha")])

    def tearDown(self):
        self.e.cleanup()

    def test_rejected_delete_preserves_the_registered_prompt(self):
        self.e.set_jobs([job("alpha"), job("other", notify="typo")])
        original = job_files(self.e, "alpha")[1]
        change = {"op": "delete", "id": "alpha", "base_etag": sched(self.e, "alpha")["etag"]}
        v = validated(self.e, change)
        _, result = api(self.e, ["apply"], {"change": v["normalized"], "expected_etag": None}, expect=1)
        self.assertEqual(err(result)["code"], "schedule_invalid")
        record, prompt, _ = job_files(self.e, "alpha")
        self.assertEqual(record["id"], "alpha")
        self.assertEqual(prompt, original)

    def test_same_second_revisions_are_listed_and_restorable(self):
        ui = load_program("chronos_ui_server", SERVER)
        path = prompt_path(self.e, "alpha")
        with patch.object(W, "_stamp", return_value="20261005-090000"):
            first = W.snapshot_prompt(self.e.cfg, "alpha")
            with open(path, "w") as stream:
                stream.write("Second revision")
            second = W.snapshot_prompt(self.e.cfg, "alpha")
        legacy = os.path.join(os.path.dirname(second), "20261005-090000-3-prompt.md")
        with open(legacy, "w") as stream:
            stream.write("Legacy revision")
        files = {row["file"] for row in ui.history_for("alpha")["prompt"]}
        self.assertEqual(files, {os.path.basename(f) for f in (first, second, legacy)})
        for revision, contents in ((legacy, "Legacy revision"), (second, "Second revision")):
            ui.restore_prompt("alpha", os.path.basename(revision))
            with open(path) as stream:
                self.assertEqual(stream.read(), contents)
        os.remove(second)
        with self.assertRaises(ui.ApiError) as missing:
            ui.restore_prompt("alpha", os.path.basename(second))
        self.assertEqual(missing.exception.status, 404)

    def test_prompt_is_byte_identical_with_and_without_a_trailing_newline(self):
        for jid, text in (("no-nl", "Line one\nLine two"), ("unicode", "café — done\n\n")):
            apply_ok(self.e, create_change(jid, prompt=text))
            self.assertEqual(open(prompt_path(self.e, jid), "rb").read(), text.encode("utf-8"), jid)
        d, _ = api(self.e, ["detail", "no-nl"])
        self.assertEqual(d["prompt"], "Line one\nLine two")

    def test_stale_etag_is_a_conflict_and_leaves_the_file_unchanged(self):
        old = sched(self.e, "alpha")["etag"]
        open(prompt_path(self.e, "alpha"), "a").write("edited by hand\n")           # the job moves under the caller
        before = jobs_bytes(self.e)
        prompt_before = open(prompt_path(self.e, "alpha"), "rb").read()
        change = {"op": "update", "id": "alpha", "base_etag": old, "set": {"name": "Changed"}}
        _, r = api(self.e, ["validate"], change, expect=1)
        self.assertEqual(err(r)["code"], "schedule_conflict")
        _, r = api(self.e, ["apply"], {"change": change, "expected_etag": old}, expect=1)
        self.assertEqual(err(r)["code"], "schedule_conflict")
        self.assertEqual(jobs_bytes(self.e), before)
        self.assertEqual(open(prompt_path(self.e, "alpha"), "rb").read(), prompt_before)

    def test_create_on_an_existing_id_or_folder_is_a_conflict(self):
        _, r = api(self.e, ["validate"], create_change("alpha"), expect=1)
        self.assertEqual(err(r)["code"], "schedule_conflict")
        os.makedirs(os.path.join(self.e.cfg["jobs_dir"], "orphan-folder"))
        _, r = api(self.e, ["validate"], create_change("orphan-folder"), expect=1)
        self.assertEqual(err(r)["code"], "schedule_conflict")

    def test_update_changes_only_the_fields_in_set_and_keeps_history(self):
        base = sched(self.e, "alpha")
        change = {"op": "update", "id": "alpha", "base_etag": base["etag"], "set": {"name": "Renamed", "prompt": "New prompt\n", "catchup_min": 60}}
        out = apply_ok(self.e, change)
        s = sched(self.e, "alpha")
        self.assertEqual((s["name"], s["catchup_min"], s["when"]), ("Renamed", 60, base["when"]))
        self.assertEqual(open(prompt_path(self.e, "alpha")).read(), "New prompt\n")
        self.assertEqual(out["etag"], s["etag"])
        hist = os.listdir(os.path.join(self.e.cfg["history_dir"], "alpha"))
        self.assertEqual(len(hist), 1)
        self.assertTrue(hist[0].endswith("-prompt.md"))
        self.assertEqual(open(os.path.join(self.e.cfg["history_dir"], "alpha", hist[0])).read(), "Say hello. TASK-BODY-alpha\n")
        self.assertTrue(os.listdir(os.path.join(self.e.cfg["history_dir"], "jobs")))      # jobs.json snapshot too

    def test_command_and_event_only_jobs_are_not_editable(self):
        self.e.set_jobs([job("cmd", kind="command", command="echo hi"), job("ev", clock=False, triggers=[{"type": "webhook"}])])
        for jid in ("cmd", "ev"):
            _, r = api(self.e, ["validate"], {"op": "update", "id": jid, "base_etag": sched(self.e, jid)["etag"], "set": {"name": "X"}}, expect=1)
            self.assertEqual(err(r)["code"], "schedule_invalid", jid)


class DeleteKeepsTheWholeFolder(unittest.TestCase):
    """#2220: deleting a job lost every file in its folder except prompt.md and guard.md."""

    def setUp(self):
        self.e = Env([job("alpha"), job("beta")])
        self.dir = os.path.join(self.e.cfg["jobs_dir"], "alpha")
        self.deleted = os.path.join(self.e.cfg["history_dir"], "deleted")
        self.put("guard.md", "guard\n")
        self.put("collect.py", "print('collect')\n", 0o700)
        self.put(".settings", "hidden\n", 0o600)
        self.put("data/deep/rows.csv", "a,b\n")
        os.makedirs(os.path.join(self.dir, "empty"))
        os.symlink("collect.py", os.path.join(self.dir, "latest"))
        self.before = self.tree(self.dir)

    def tearDown(self):
        self.e.cleanup()

    def put(self, rel, text, mode=0o644):
        p = os.path.join(self.dir, rel)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, "w") as fh:
            fh.write(text)
        os.chmod(p, mode)

    def tree(self, top):
        """{relative path: (kind or mode, content)} of everything under top."""
        out = {}
        for d, dirs, files in os.walk(top):
            for n in dirs + files:
                p = os.path.join(d, n)
                rel = os.path.relpath(p, top)
                if os.path.islink(p):
                    out[rel] = ("link", os.readlink(p))
                elif stat.S_ISFIFO(os.stat(p).st_mode):
                    out[rel] = ("fifo", None)
                elif os.path.isdir(p):
                    out[rel] = ("dir", None)
                else:
                    with open(p, "rb") as fh:
                        out[rel] = (os.stat(p).st_mode & 0o777, fh.read())
        return out

    def delete(self):
        with W.jobs_lock(self.e.cfg):
            return W.delete_files(self.e.cfg, "alpha", C.load_jobs(self.e.cfg))

    def ids(self):
        return [j["id"] for j in C.load_jobs(self.e.cfg)]

    def assert_refused_and_intact(self):
        with open(self.e.cfg["jobs_file"], "rb") as fh:
            registry = fh.read()
        with self.assertRaises(W.WriteError):
            self.delete()
        self.assertEqual(self.tree(self.dir), self.before)
        with open(self.e.cfg["jobs_file"], "rb") as fh:
            self.assertEqual(fh.read(), registry)
        self.assertEqual(os.listdir(self.deleted) if os.path.isdir(self.deleted) else [], [])
        self.assertEqual([n for n in os.listdir(self.e.cfg["jobs_dir"]) if n.startswith(".")], [])

    def other_disk(self):
        return patch.object(W, "_same_disk", return_value=False)

    def link_the_folder(self):
        real = os.path.join(self.e.cfg["home_dir"], "my-job")
        os.rename(self.dir, real)
        os.symlink(real, self.dir)
        return real

    def test_two_deletes_of_one_id_in_the_same_second_keep_both(self):
        with patch.object(W, "_stamp", return_value="20261005-090000"):
            rec = C.load_jobs(self.e.cfg)[0]
            first = self.delete()
            with W.jobs_lock(self.e.cfg):
                W.execute(self.e.cfg, {"op": "create", "id": "alpha", "new": rec, "prompt": b"second\n"}, C.load_jobs(self.e.cfg), "ui")
            second = self.delete()
        self.assertEqual(self.tree(first), self.before)
        self.assertEqual(self.tree(second), {"prompt.md": (0o644, b"second\n")})

    def test_a_copy_that_cannot_be_complete_refuses_the_delete(self):
        os.mkfifo(os.path.join(self.dir, "data", "feed"))
        self.before = self.tree(self.dir)
        with self.other_disk():
            self.assert_refused_and_intact()

    def test_a_refused_registry_write_leaves_everything_as_it_was(self):
        with patch.object(W, "write_jobs", side_effect=OSError(errno.ENOSPC, "No space left on device")):
            self.assert_refused_and_intact()

    def test_a_linked_folder_that_holds_the_archive_itself_is_refused(self):
        shutil.rmtree(self.dir)
        os.symlink(self.e.cfg["home_dir"], self.dir)
        with self.assertRaises(W.WriteError):
            self.delete()
        self.assertEqual(self.ids(), ["alpha", "beta"])
        self.assertEqual(os.listdir(self.deleted), [])

    def test_a_linked_prompt_is_archived_as_its_text(self):
        shared = os.path.join(self.e.cfg["jobs_dir"], "shared.md")
        with open(shared, "w") as fh:
            fh.write("shared task\n")
        os.chmod(shared, 0o600)
        os.remove(prompt_path(self.e, "alpha"))
        os.symlink("../shared.md", prompt_path(self.e, "alpha"))
        arch = self.delete()
        self.assertEqual(self.tree(arch)["prompt.md"], (0o600, b"shared task\n"))
        self.assertTrue(os.path.exists(shared))

    def test_a_linked_job_folder_is_copied_and_its_target_stays(self):
        real = self.link_the_folder()
        arch = self.delete()
        self.assertFalse(os.path.islink(arch))
        self.assertEqual(self.tree(arch), self.before)
        self.assertEqual(self.tree(real), self.before)
        self.assertFalse(os.path.lexists(self.dir))


if __name__ == "__main__":
    unittest.main(verbosity=2, warnings="ignore")
