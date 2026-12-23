#!/usr/bin/env python3
"""WP-C1: validate/apply, the single writer under the jobs flock, conflicts, byte-exact prompts, disable, pause."""
import errno
import fcntl
import os
import shutil
import sys
import threading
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

    def test_bad_json_on_stdin_is_a_json_error_with_exit_1(self):
        _, r = api(self.e, ["validate"], stdin="{not json", expect=1)
        self.assertEqual(err(r)["code"], "bad_request")

    def test_validate_returns_normalized_preview_and_the_etag_the_write_will_produce(self):
        v = validated(self.e, create_change("fresh"))
        self.assertTrue(v["ok"])
        self.assertEqual(v["normalized"], create_change("fresh"))                  # already canonical: unchanged
        self.assertEqual(v["preview"]["when_text"], "Weekdays at 7:30 AM")
        self.assertEqual(v["preview"]["tz"], NY)
        self.assertEqual(len(v["preview"]["next_runs"]), 3)
        for t in v["preview"]["next_runs"]:
            self.assertRegex(t, RFC3339)
        self.assertRegex(v["expected_etag"], SHA)
        self.assertFalse(os.path.exists(os.path.join(self.e.cfg["jobs_dir"], "fresh")))   # dry run: nothing written

    def test_validate_normalizes_whitespace_and_day_lists(self):
        c = create_change("fresh", name="  Padded Name ", when={"type": "monthdays", "days": [15, 1, 15], "time": "07:30"})
        v = validated(self.e, c)
        self.assertEqual(v["normalized"]["draft"]["name"], "Padded Name")
        self.assertEqual(v["normalized"]["draft"]["when"], {"type": "monthdays", "days": [1, 15], "time": "07:30"})

    def test_validate_errors_carry_paths(self):
        bad = create_change("Fresh Job", catchup_min=5, notify="loud", runner="nowhere", model="gpt-9", when={"type": "daily", "time": "25:00"})
        _, r = api(self.e, ["validate"], bad, expect=1)
        e = err(r)
        self.assertEqual(e["code"], "schedule_invalid")
        paths = {f["path"] for f in e["fields"]}
        self.assertTrue({"draft.id", "draft.catchup_min", "draft.notify", "draft.runner", "draft.model", "draft.when"} <= paths, paths)

    def test_talos_only_and_unknown_fields_are_refused(self):
        c = create_change("fresh")
        c["draft"]["thread_id"] = "01ABC"
        _, r = api(self.e, ["validate"], c, expect=1)
        self.assertIn("draft.thread_id", [f["path"] for f in err(r)["fields"]])

    def test_prompt_rules(self):
        for bad in ("", "   \n", "bell\x07char", "x" * (16 * 1024 + 1)):
            _, r = api(self.e, ["validate"], create_change("fresh", prompt=bad), expect=1)
            self.assertIn("draft.prompt", [f["path"] for f in err(r)["fields"]], repr(bad[:10]))
        validated(self.e, create_change("fresh", prompt="tabs\tand\nnewlines are fine"))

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

    def test_accepted_session_one_shot_has_a_runner_at_fire_time(self):
        self.assertEqual(self.e.cfg["session_runner"], "hook")
        at = "2026-10-06T10:00"
        change = create_change("reminder", runner="session", when={"type": "once", "at": at})
        proposal = subprocess.run([sys.executable, CLI, "api", "validate"],
                                  env=self.e.env(CHRONOS_NOW="2026-10-05T09:00"),
                                  input=json.dumps(change), capture_output=True, text=True)
        if proposal.returncode:
            self.assertEqual(json.loads(proposal.stdout)["error"]["code"], "schedule_invalid")
            return
        self.assertTrue(apply_ok(self.e, change)["ok"])
        hook = self.e.run([sys.executable, HOOK], CHRONOS_NOW=at)
        self.assertEqual(hook.returncode, 0, hook.stderr)
        armed = "reminder" in json.loads(hook.stdout)["hookSpecificOutput"]["additionalContext"]
        offered, _ = api(self.e, ["due", "--for", "session"], now=at)
        tick, background = self.e.due(at)
        self.assertEqual(tick.returncode, 0, tick.stderr)
        self.assertTrue(armed or any(x["id"] == "reminder" for x in offered["due"])
                        or "reminder|2026-10-06" in background, (offered["due"], background))

    def test_history_lists_both_prompt_revisions_saved_in_one_second(self):
        from unittest.mock import patch
        import chronos_write as writer
        import server
        cfg = self.e.cfg
        with patch.object(writer, "_stamp", return_value="20261005-090000"):
            first = writer.snapshot_prompt(cfg, "alpha")
            with open(prompt_path(self.e, "alpha"), "w") as stream:
                stream.write("Second revision")
            second = writer.snapshot_prompt(cfg, "alpha")
        with patch.object(server, "HISTORY_DIR", cfg["history_dir"]):
            listed = server.history_for("alpha")["prompt"]
            with patch.object(server, "write_prompt") as restore:
                server.restore_prompt("alpha", os.path.basename(second))
                restore.assert_called_once_with("alpha", "Second revision", None)
                os.remove(second)
                with self.assertRaises(server.ApiError) as missing:
                    server.restore_prompt("alpha", os.path.basename(second))
                self.assertEqual(missing.exception.status, 404)
        self.assertEqual({row["file"] for row in listed},
                         {os.path.basename(first), os.path.basename(second)})

    def test_history_read_returns_not_found_when_revision_disappears_before_open(self):
        from unittest.mock import patch
        import chronos_write as writer
        import server
        cfg = self.e.cfg
        revision = writer.snapshot_prompt(cfg, "alpha")
        path = "/api/history?job=alpha&file=" + os.path.basename(revision)
        handler = object.__new__(server.Handler)
        handler.path = path
        with patch.object(server, "HISTORY_DIR", cfg["history_dir"]), \
             patch.object(server, "open", side_effect=FileNotFoundError, create=True), \
             patch.object(handler, "_send") as send:
            with self.assertRaises(server.ApiError) as missing:
                handler._get()
            self.assertEqual(missing.exception.status, 404)
            send.assert_not_called()

    def test_create_with_enabled_false_writes_false(self):
        out = apply_ok(self.e, create_change("fresh", enabled=False))
        self.assertTrue(out["ok"])
        rec = job_files(self.e, "fresh")[0]
        self.assertIs(rec["enabled"], False)
        self.assertFalse(sched(self.e, "fresh")["enabled"])
        self.assertEqual(sched(self.e, "fresh")["today"], "not_due")

    def test_create_maps_runner_and_permissions(self):
        apply_ok(self.e, create_change("sess", runner="session"))
        apply_ok(self.e, create_change("head", runner="headless", permissions="restricted", allowed_tools=["Read", "Grep"], model="sonnet"))
        s, h = job_files(self.e, "sess")[0], job_files(self.e, "head")[0]
        self.assertEqual((s["in_session"], s["headless"]), (True, False))
        self.assertEqual((h["in_session"], h["headless"], h["restricted"], h["model"], h["allowed_tools"]), (False, True, True, "sonnet", ["Read", "Grep"]))
        self.assertEqual(sched(self.e, "sess")["runner"], "session")
        self.assertEqual(sched(self.e, "head")["permissions"], "restricted")

    def test_once_job_stores_its_own_date_and_clock_time(self):
        apply_ok(self.e, create_change("remind", when={"type": "once", "at": "2026-10-09T15:30"}, runner="headless"))
        rec = job_files(self.e, "remind")[0]
        self.assertEqual((rec["once"], rec["time"], rec["days"]), ("2026-10-09T15:30", "15:30", "daily"))
        self.assertEqual(sched(self.e, "remind")["next_run"], "2026-10-09T15:30:00-04:00")

    def test_prompt_is_byte_identical_with_and_without_a_trailing_newline(self):
        for jid, text in (("with-nl", "Line one\nLine two\n"), ("no-nl", "Line one\nLine two"), ("multi-nl", "text\n\n\n"), ("unicode", "café — done\n")):
            apply_ok(self.e, create_change(jid, prompt=text))
            self.assertEqual(open(prompt_path(self.e, jid), "rb").read(), text.encode("utf-8"), jid)
        d, _ = api(self.e, ["detail", "no-nl"])
        self.assertEqual(d["prompt"], "Line one\nLine two")

    def test_apply_returns_the_etag_snapshot_shows(self):
        out = apply_ok(self.e, create_change("fresh"))
        self.assertEqual(out["etag"], sched(self.e, "fresh")["etag"])
        self.assertEqual(out["etag"], expected_etag(self.e, "fresh"))

    def test_apply_refuses_a_change_that_is_not_normalized(self):
        c = create_change("fresh", name=" padded ")
        _, r = api(self.e, ["apply"], {"change": c, "expected_etag": validated(self.e, c)["expected_etag"]}, expect=1)
        self.assertEqual(err(r)["code"], "schedule_invalid")
        self.assertFalse(os.path.exists(os.path.join(self.e.cfg["jobs_dir"], "fresh")))

    def test_apply_refuses_when_the_expected_etag_does_not_match(self):
        v = validated(self.e, create_change("fresh"))
        before = jobs_bytes(self.e)
        _, r = api(self.e, ["apply"], {"change": v["normalized"], "expected_etag": "sha256:" + "0" * 64}, expect=1)
        self.assertEqual(err(r)["code"], "schedule_conflict")
        self.assertEqual(jobs_bytes(self.e), before)
        self.assertFalse(os.path.exists(os.path.join(self.e.cfg["jobs_dir"], "fresh")))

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

    def test_update_of_a_both_job_must_choose_a_runner(self):
        self.e.set_jobs([job("dual", in_session=True)])
        base = sched(self.e, "dual")
        _, r = api(self.e, ["validate"], {"op": "update", "id": "dual", "base_etag": base["etag"], "set": {"name": "X"}}, expect=1)
        self.assertEqual(err(r)["code"], "schedule_invalid")
        self.assertEqual(err(r)["fields"][0]["path"], "runner")
        apply_ok(self.e, {"op": "update", "id": "dual", "base_etag": base["etag"], "set": {"runner": "session"}})
        self.assertEqual(sched(self.e, "dual")["runner"], "session")

    def test_a_job_with_no_way_to_run_cannot_be_saved(self):
        self.e.set_jobs([job("dead", in_session=False, headless=False)])
        base = sched(self.e, "dead")
        _, r = api(self.e, ["validate"], {"op": "update", "id": "dead", "base_etag": base["etag"], "set": {"name": "X"}}, expect=1)
        self.assertEqual(err(r)["code"], "schedule_invalid")
        apply_ok(self.e, {"op": "update", "id": "dead", "base_etag": base["etag"], "set": {"runner": "headless"}})    # choosing a runner repairs it

    def test_command_and_event_only_jobs_are_not_editable(self):
        self.e.set_jobs([job("cmd", kind="command", command="echo hi"), job("ev", clock=False, triggers=[{"type": "webhook"}])])
        for jid in ("cmd", "ev"):
            _, r = api(self.e, ["validate"], {"op": "update", "id": jid, "base_etag": sched(self.e, jid)["etag"], "set": {"name": "X"}}, expect=1)
            self.assertEqual(err(r)["code"], "schedule_invalid", jid)

    def test_delete_archives_the_folder_and_drops_the_record(self):
        base = sched(self.e, "alpha")
        v = validated(self.e, {"op": "delete", "id": "alpha", "base_etag": base["etag"]})
        self.assertIsNone(v["expected_etag"])
        out, _ = api(self.e, ["apply"], {"change": v["normalized"], "expected_etag": None})
        self.assertTrue(out["ok"])
        self.assertIsNone(out["etag"])
        self.assertEqual(snap(self.e)["schedules"], [])
        self.assertFalse(os.path.exists(os.path.join(self.e.cfg["jobs_dir"], "alpha")))
        arch = os.listdir(os.path.join(self.e.cfg["history_dir"], "deleted"))
        self.assertEqual(len(arch), 1)
        _, r = api(self.e, ["validate"], {"op": "delete", "id": "alpha", "base_etag": base["etag"]}, expect=1)
        self.assertEqual(err(r)["code"], "not_found")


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

    def assert_refused_and_intact(self, *words, code="delete_failed"):
        """The delete is refused with a message a person can act on, and the job, its folder and the archive are as they were."""
        with open(self.e.cfg["jobs_file"], "rb") as fh:
            registry = fh.read()
        with self.assertRaises(W.WriteError) as cm:
            self.delete()
        e = cm.exception
        self.assertEqual(e.code, code)
        self.assertTrue(e.message.startswith("the job was not deleted: "), e.message)
        for w in words:
            self.assertIn(w, e.message)
        self.assertNotIn("Errno", e.message)
        self.assertLessEqual(len(e.message), 480)                   # a card holds 500
        self.assertEqual(self.tree(self.dir), self.before)
        with open(self.e.cfg["jobs_file"], "rb") as fh:
            self.assertEqual(fh.read(), registry)
        self.assertEqual(os.listdir(self.deleted) if os.path.isdir(self.deleted) else [], [])
        self.assertEqual([n for n in os.listdir(self.e.cfg["jobs_dir"]) if n.startswith(".")], [])
        return e.message

    def other_disk(self):
        return patch.object(W, "_same_disk", return_value=False)

    def link_the_folder(self):
        real = os.path.join(self.e.cfg["home_dir"], "my-job")
        os.rename(self.dir, real)
        os.symlink(real, self.dir)
        return real

    def put_a_file_at(self, p):
        os.makedirs(os.path.dirname(p), exist_ok=True)
        if os.path.isdir(p):
            shutil.rmtree(p)
        with open(p, "w") as fh:
            fh.write("in the way\n")

    def test_api_delete_archives_every_file(self):
        apply_ok(self.e, {"op": "delete", "id": "alpha", "base_etag": sched(self.e, "alpha")["etag"]})
        (name,) = os.listdir(self.deleted)
        self.assertEqual(self.tree(os.path.join(self.deleted, name)), self.before)
        self.assertFalse(os.path.exists(self.dir))
        self.assertEqual(self.ids(), ["beta"])

    def test_web_ui_delete_archives_every_file(self):
        ui = UIServer(self.e)
        try:
            status, body = ui.req("DELETE", "/api/jobs/alpha")[:2]
        finally:
            ui.stop()
        self.assertEqual(status, 200, body)
        self.assertEqual(self.tree(body["archive"]), self.before)
        self.assertFalse(os.path.exists(self.dir))

    def test_two_deletes_of_one_id_in_the_same_second_keep_both(self):
        with patch.object(W, "_stamp", return_value="20261005-090000"):
            rec = C.load_jobs(self.e.cfg)[0]
            first = self.delete()
            with W.jobs_lock(self.e.cfg):
                W.execute(self.e.cfg, {"op": "create", "id": "alpha", "new": rec, "prompt": b"second\n"}, C.load_jobs(self.e.cfg), "ui")
            second = self.delete()
        self.assertEqual(self.tree(first), self.before)
        self.assertEqual(self.tree(second), {"prompt.md": (0o644, b"second\n")})

    def test_an_archive_on_another_disk_gets_a_full_copy(self):
        with self.other_disk():
            arch = self.delete()
        self.assertEqual(self.tree(arch), self.before)
        self.assertFalse(os.path.exists(self.dir))
        self.assertEqual(self.ids(), ["beta"])
        self.assertEqual(sorted(os.listdir(self.e.cfg["jobs_dir"])), ["beta"])

    def test_a_copy_runs_while_the_job_is_still_in_place(self):
        """The app kills a call that takes too long: a copy cut off halfway must not have dropped the job already."""
        real, seen = shutil.copytree, []

        def copy(*a, **kw):                 # copytree calls itself for each folder
            if not seen:
                seen.append((self.ids(), self.tree(self.dir)))
            return real(*a, **kw)
        with self.other_disk(), patch.object(W.shutil, "copytree", side_effect=copy):
            self.delete()
        self.assertEqual(seen, [(["alpha", "beta"], self.before)])

    def test_an_old_folder_that_cannot_be_removed_after_a_copy_does_not_keep_the_id(self):
        rec = C.load_jobs(self.e.cfg)[0]
        with self.other_disk(), patch.object(W.shutil, "rmtree"):
            arch = self.delete()
        self.assertEqual(self.tree(arch), self.before)
        with W.jobs_lock(self.e.cfg):
            W.execute(self.e.cfg, {"op": "create", "id": "alpha", "new": rec, "prompt": b"second\n"}, C.load_jobs(self.e.cfg), "ui")
        self.assertEqual(self.tree(self.dir), {"prompt.md": (0o644, b"second\n")})

    def test_a_folder_that_cannot_be_moved_refuses_the_delete(self):
        for name, disk in (("same disk", True), ("another disk", False)):
            with self.subTest(name), patch.object(W, "_same_disk", return_value=disk), \
                    patch.object(W.os, "rename", side_effect=PermissionError(errno.EACCES, "Permission denied", self.dir)):
                self.assert_refused_and_intact("could not be archived", "Permission denied")

    def test_a_copy_that_cannot_be_complete_refuses_the_delete(self):
        os.mkfifo(os.path.join(self.dir, "data", "feed"))
        self.before = None
        fifo, tree = os.path.join(self.dir, "data", "feed"), self.tree

        def without_fifo(top):              # reading a pipe would wait for ever
            hidden = os.path.join(top, "data", "feed")
            self.assertTrue(os.path.lexists(hidden))
            with patch.object(os, "walk", side_effect=lambda t, w=os.walk: ((d, ds, [f for f in fs if f != "feed"]) for d, ds, fs in w(t))):
                return tree(top)
        self.tree = without_fifo
        self.before = self.tree(self.dir)
        with self.subTest("another disk"), self.other_disk():
            self.assert_refused_and_intact("could not be archived: ", os.path.join("data", "feed") + ": is a named pipe")
        with self.subTest("a linked folder"):
            self.link_the_folder()
            self.assert_refused_and_intact("could not be archived: ", os.path.join("data", "feed") + ": is a named pipe")
        self.assertTrue(os.path.lexists(fifo))

    def test_a_long_list_of_files_that_cannot_be_copied_stays_one_short_line(self):
        def partial(src, dst, **kw):
            os.makedirs(dst)
            shutil.copy2(os.path.join(src, "prompt.md"), dst)
            raise shutil.Error([(os.path.join(src, "n" * 200, "%d\n\x1b\udcff.csv" % i), "x", "[Errno 28] No space left on device: '/a/b'") for i in range(400)])
        with self.other_disk(), patch.object(W.shutil, "copytree", side_effect=partial):
            m = self.assert_refused_and_intact("No space left on device (and 399 more)")
        self.assertNotRegex(m, r"[\x00-\x1f]")
        m.encode("utf-8")

    def test_an_archive_or_history_folder_that_cannot_be_made_refuses_the_delete(self):
        h = self.e.cfg["history_dir"]
        for blocked, names in ((self.deleted, "deleted"), (os.path.join(h, "jobs"), "jobs"), (h, "history")):
            for linked in (False, True):
                with self.subTest(names, linked=linked):
                    self.put_a_file_at(blocked)
                    if linked:
                        self.link_the_folder()
                    self.assert_refused_and_intact(names)
                    if linked:
                        os.remove(self.dir)
                        os.rename(os.path.join(self.e.cfg["home_dir"], "my-job"), self.dir)
                    os.remove(blocked)

    def test_the_api_and_the_web_ui_say_why_when_history_deleted_is_a_file(self):
        self.put_a_file_at(self.deleted)
        ch = {"op": "delete", "id": "alpha", "base_etag": sched(self.e, "alpha")["etag"]}
        e = err(api(self.e, ["apply"], {"change": ch, "expected_etag": None}, expect=1)[1])
        self.assertEqual(e["code"], "delete_failed")
        self.assertIn("the job was not deleted: its folder could not be archived: ", e["message"])
        ui = UIServer(self.e)
        try:
            status, body = ui.req("DELETE", "/api/jobs/alpha")[:2]
        finally:
            ui.stop()
        self.assertEqual(status, 400, body)
        self.assertIn("the job was not deleted: its folder could not be archived: ", body["error"])
        self.assertEqual(self.tree(self.dir), self.before)
        self.assertEqual(self.ids(), ["alpha", "beta"])

    def test_a_job_without_a_folder_needs_no_archive(self):
        shutil.rmtree(self.dir)
        self.put_a_file_at(self.deleted)
        self.delete()
        self.assertEqual(self.ids(), ["beta"])

    def test_a_refused_registry_write_leaves_everything_as_it_was(self):
        for name, disk in (("same disk", True), ("another disk", False)):
            for ex in (W.WriteError("schedule_invalid", "bad record in beta"), OSError(errno.ENOSPC, "No space left on device")):
                with self.subTest(name, ex=str(ex)), patch.object(W, "_same_disk", return_value=disk), patch.object(W, "write_jobs", side_effect=ex):
                    self.assert_refused_and_intact("jobs.json", getattr(ex, "message", None) or ex.strerror, code=getattr(ex, "code", "delete_failed"))

    def test_a_registry_that_cannot_be_put_back_is_not_called_not_deleted(self):
        real, calls = W.atomic_write, []

        def once(p, *a):
            calls.append(p)
            if len(calls) > 1:
                raise OSError(errno.ENOSPC, "No space left on device")
            return real(p, *a)
        with patch.object(W, "atomic_write", side_effect=once), patch.object(W.os, "rename", side_effect=PermissionError(errno.EACCES, "Permission denied")):
            with self.assertRaises(W.WriteError) as cm:
                self.delete()
        self.assertEqual(cm.exception.code, "delete_failed")
        self.assertNotIn("not deleted", cm.exception.message)
        self.assertIn("off the schedule", cm.exception.message)
        self.assertEqual(self.tree(self.dir), self.before)

    def test_a_linked_folder_that_holds_the_archive_itself_is_refused(self):
        shutil.rmtree(self.dir)
        os.symlink(self.e.cfg["home_dir"], self.dir)
        with self.assertRaises(W.WriteError) as cm:
            self.delete()
        self.assertIn("the archive is inside this folder", cm.exception.message)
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


class DisableAndPause(unittest.TestCase):
    def setUp(self):
        self.e = Env([job("alpha"), job("beta")])

    def tearDown(self):
        self.e.cleanup()

    def test_disable_switches_off_and_returns_the_new_etag(self):
        out, _ = api(self.e, ["disable", "alpha"])
        self.assertEqual(out["etag"], sched(self.e, "alpha")["etag"])
        self.assertFalse(sched(self.e, "alpha")["enabled"])
        self.assertTrue(sched(self.e, "beta")["enabled"])
        _, r = api(self.e, ["disable", "no-such"], expect=1)
        self.assertEqual(err(r)["code"], "not_found")

    def test_pause_one_and_all(self):
        out, _ = api(self.e, ["pause"], {"scope": {"id": "alpha"}, "paused": True})
        self.assertTrue(out["paused"])
        self.assertTrue(os.path.exists(os.path.join(self.e.cfg["paused_dir"], "alpha")))
        self.assertTrue(sched(self.e, "alpha")["paused"])
        self.assertFalse(sched(self.e, "beta")["paused"])
        api(self.e, ["pause"], {"scope": {"id": "alpha"}, "paused": False})
        self.assertFalse(sched(self.e, "alpha")["paused"])
        out, _ = api(self.e, ["pause"], {"scope": "all", "paused": True})
        self.assertTrue(out["paused_all"])
        self.assertTrue(os.path.exists(self.e.cfg["pause_all"]))
        api(self.e, ["pause"], {"scope": "all", "paused": False})
        self.assertFalse(os.path.exists(self.e.cfg["pause_all"]))
        _, r = api(self.e, ["pause"], {"scope": {"id": "no-such"}, "paused": True}, expect=1)
        self.assertEqual(err(r)["code"], "not_found")


class UiAndApiShareOneWriter(unittest.TestCase):
    """The web UI and `chronos api apply` both hold <jobs_file>.lock while they write, so they serialize."""

    def setUp(self):
        self.e = Env([job("alpha")])
        self.ui = UIServer(self.e)

    def tearDown(self):
        self.ui.stop()
        self.e.cleanup()

    def hold_lock(self):
        fh = open(self.e.cfg["jobs_file"] + ".lock", "a")
        fcntl.flock(fh, fcntl.LOCK_EX)
        return fh

    def test_open_ui_uses_new_session_runner_for_create(self):
        self.assertEqual(self.e.cfg["session_runner"], "hook")
        api(self.e, ["config", "set", "session_runner", "talos"])
        status, body = self.ui.req("POST", "/api/jobs", {
            "name": "Live job", "id": "live-job", "prompt": "Summarize",
            "time": "09:00", "days": "daily", "in_session": True})
        self.assertEqual(status, 201, body)
        self.assertEqual(sched(self.e, "live-job")["runner"], "session")

    def test_a_ui_prompt_save_waits_for_the_lock_then_applies(self):
        fh = self.hold_lock()
        res = {}
        t = threading.Thread(target=lambda: res.update(r=self.ui.req("POST", "/api/jobs/alpha/prompt", {"content": "from the ui\n", "base_sha": None})))
        t.start()
        t.join(1.5)
        self.assertTrue(t.is_alive(), "the UI saved while another writer held the jobs lock")
        self.assertEqual(open(prompt_path(self.e, "alpha")).read(), "Say hello. TASK-BODY-alpha\n")
        fcntl.flock(fh, fcntl.LOCK_UN)
        fh.close()
        t.join(10)
        self.assertEqual(res["r"][0], 200)
        self.assertEqual(open(prompt_path(self.e, "alpha")).read(), "from the ui\n")

    def test_numbered_prompt_revisions_can_be_read_and_restored_from_the_ui(self):
        import chronos_write as writer
        from unittest.mock import patch
        with patch.object(writer, "_stamp", return_value="20261005-090000"):
            writer.snapshot_prompt(self.e.cfg, "alpha")
            with open(prompt_path(self.e, "alpha"), "w") as stream:
                stream.write("Second revision")
            revision = writer.snapshot_prompt(self.e.cfg, "alpha")
        legacy = os.path.join(os.path.dirname(revision), "20261005-090000-3-prompt.md")
        with open(legacy, "w") as stream:
            stream.write("Legacy revision")
        status, detail = self.ui.req("GET", "/api/jobs/alpha")
        self.assertEqual(status, 200, detail)
        files = {row["file"] for row in detail["history"]["prompt"]}
        for path, contents in ((revision, "Second revision"), (legacy, "Legacy revision")):
            name = os.path.basename(path)
            self.assertIn(name, files)
            self.assertEqual(self.ui.req("GET", "/api/history?job=alpha&file=" + name), (200, contents))
            status, result = self.ui.req("POST", "/api/jobs/alpha/restore", {"kind": "prompt", "file": name})
            self.assertEqual(status, 200, result)
            with open(prompt_path(self.e, "alpha")) as stream:
                self.assertEqual(stream.read(), contents)

    def test_apply_waits_for_the_lock_too(self):
        v = validated(self.e, create_change("fresh"))
        fh = self.hold_lock()
        res = {}
        t = threading.Thread(target=lambda: res.update(r=api(self.e, ["apply"], {"change": v["normalized"], "expected_etag": v["expected_etag"]})))
        t.start()
        t.join(1.5)
        self.assertTrue(t.is_alive(), "apply wrote while another writer held the jobs lock")
        self.assertFalse(os.path.exists(os.path.join(self.e.cfg["jobs_dir"], "fresh")))
        fcntl.flock(fh, fcntl.LOCK_UN)
        fh.close()
        t.join(15)
        self.assertTrue(res["r"][0]["ok"])

    def test_ui_create_update_model_triggers_delete_still_work_through_the_shared_writer(self):
        st, r = self.ui.req("POST", "/api/jobs", {"name": "From UI", "id": "from-ui", "prompt": "Do UI things", "time": "10:00", "days": "daily", "notify": "failure"})
        self.assertEqual(st, 201, r)
        self.assertEqual(open(prompt_path(self.e, "from-ui")).read(), "Do UI things\n")
        self.assertTrue(job_files(self.e, "from-ui")[0]["enabled"])
        self.assertEqual(self.ui.req("POST", "/api/jobs/from-ui/schedule", {"time": "11:30"})[0], 200)
        self.assertEqual(self.ui.req("POST", "/api/jobs/from-ui/model", {"model": "sonnet"})[0], 200)
        self.assertEqual(self.ui.req("POST", "/api/jobs/from-ui/triggers", {"triggers": [{"type": "webhook"}], "clock": True})[0], 200)
        self.assertEqual(job_files(self.e, "from-ui")[0]["time"], "11:30")
        self.assertEqual(self.ui.req("DELETE", "/api/jobs/from-ui")[0], 200)
        self.assertEqual([s["id"] for s in snap(self.e)["schedules"]], ["alpha"])


class UpdateClearsTodaysFailedMarker(unittest.TestCase):
    """An owner edit that changes when a job runs (or what it does) makes it a new job for today: a failed marker left by the
    old version must not shut the new schedule out (the app said Saved, the run never came)."""
    NOW = "2030-03-06T10:00"

    def setUp(self):
        self.e = Env([job("alpha"), job("beta")])
        self.state = self.e.cfg["state_dir"]

    def tearDown(self):
        self.e.cleanup()

    def marker(self, jid, kind="failed", ds="2030-03-06"):
        return os.path.join(self.state, "%s-%s-%s" % (kind, jid, ds))

    def claim(self, jid):
        return self.e.run([sys.executable, CLI, "claim", jid], CHRONOS_NOW=self.NOW).stdout.strip()

    def update(self, jid, set_, **kw):
        base = sched(self.e, jid, now=self.NOW)["etag"]
        return apply_ok(self.e, {"op": "update", "id": jid, "base_etag": base, "set": set_}, now=self.NOW, **kw)

    def test_failed_today_then_a_one_off_later_today_runs(self):
        for jid in ("alpha", "beta"):
            open(self.marker(jid), "w").close()
        self.assertEqual(self.claim("alpha"), "FAILED_TODAY")
        self.update("alpha", {"when": {"type": "once", "at": "2030-03-06T14:30"}})
        self.assertFalse(os.path.exists(self.marker("alpha")))
        self.assertTrue(os.path.exists(self.marker("beta")), "only the edited job's marker goes")
        due = self.e.run([sys.executable, CLI, "due"], CHRONOS_NOW="2030-03-06T14:31").stdout
        self.assertIn("alpha", due)
        r = self.e.run([sys.executable, CLI, "claim", "alpha"], CHRONOS_NOW="2030-03-06T14:31")
        self.assertEqual(r.stdout.strip(), "CLAIMED")

    def test_a_prompt_change_clears_it_too_but_a_rename_does_not(self):
        open(self.marker("alpha"), "w").close()
        self.update("alpha", {"name": "Renamed"})
        self.assertTrue(os.path.exists(self.marker("alpha")))
        self.update("alpha", {"prompt": "A new task.\n"})
        self.assertFalse(os.path.exists(self.marker("alpha")))

    def test_stalled_marker_and_a_slot_marker_of_today_go_but_yesterdays_stays(self):
        names = [self.marker("alpha", "stalled"), self.marker("alpha", "failed", "2030-03-06T0900"), self.marker("alpha", "failed", "2030-03-05"),
                 self.marker("alpha", "ran")]
        for n in names:
            open(n, "w").close()
        self.update("alpha", {"when": {"type": "daily", "time": "15:00"}})
        self.assertEqual([os.path.exists(n) for n in names], [False, False, True, True])


if __name__ == "__main__":
    unittest.main(verbosity=2, warnings="ignore")
