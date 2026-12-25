#!/usr/bin/env python3
"""A file trigger keeps its baseline over an empty or part-empty listing (#1846): an unmounted share, a sync client or a move out and back must not replay old files as new. Runs the real `chronos triggers`."""
import json
import os
import shutil
import sys
import tempfile
import time
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "lib"))
from test_chronos import cli  # noqa: E402
import chronos_triggers as TR  # noqa: E402


class Home:
    def __init__(self, jobs, **extra):
        self.root = tempfile.mkdtemp(prefix="chronos-hunt-")
        r = self.root
        self.cfg = dict(workspace=r + "/ws", state_dir=r + "/state", logs_dir=r + "/logs", home_dir=r + "/home",
                        jobs_file=r + "/jobs.json", jobs_dir=r + "/jobs", **extra)
        os.makedirs(self.cfg["workspace"])
        self.write_cfg()
        json.dump(jobs, open(self.cfg["jobs_file"], "w"))
        for j in jobs:
            os.makedirs(os.path.join(self.cfg["jobs_dir"], j["id"]))
            open(os.path.join(self.cfg["jobs_dir"], j["id"], "prompt.md"), "w").write("do it\n")
        self.env = dict(os.environ, CHRONOS_CONFIG=r + "/config.json")
        self.env.pop("CHRONOS_GMAIL_COMMAND", None)       # the owner's real command must never run from a test

    def write_cfg(self):
        json.dump(self.cfg, open(self.root + "/config.json", "w"))

    def run(self, *args):
        return cli(args, self.env)

    def passes(self):
        out = self.run("triggers").stdout
        return [ln for ln in out.splitlines() if ln and not ln.startswith("NOTICE|")]

    def age(self, jid, s):
        p = os.path.join(self.cfg["home_dir"], "trigger-state", jid + ".json")
        if not os.path.exists(p):
            return
        st = json.load(open(p))
        st["fires"] = [x - s for x in st.get("fires", [])]
        for k in st.get("emitted", {}):
            st["emitted"][k] -= s
        for t in st["triggers"].values():
            if t.get("last_poll"):
                t["last_poll"] -= s
        json.dump(st, open(p, "w"))

    def cleanup(self):
        shutil.rmtree(self.root, ignore_errors=True)


class FileTriggerEmptyListing(unittest.TestCase):
    def setUp(self):
        self.watch = tempfile.mkdtemp(prefix="watch-")
        self.aside = self.watch + "-aside"
        os.mkdir(self.aside)
        self.h = Home([dict(id="scan", name="Scan", enabled=True, clock=False, triggers=[dict(type="file", path=self.watch, glob="*.pdf")])])
        self.addCleanup(self.h.cleanup)
        self.addCleanup(shutil.rmtree, self.watch, True)
        self.addCleanup(shutil.rmtree, self.aside, True)
        for i in range(5):
            self.make("old-%d.pdf" % i)
        self.assertEqual(self.h.passes(), [])

    def make(self, name):
        p = os.path.join(self.watch, name)
        open(p, "w").write("x")
        os.utime(p, (time.time() - 3600,) * 2)

    def move(self, names, src, dst):
        for n in names:
            os.rename(os.path.join(src, n), os.path.join(dst, n))

    def scan(self):
        self.h.age("scan", 3600)
        return self.h.passes()

    def state(self):
        return json.load(open(os.path.join(self.h.cfg["home_dir"], "trigger-state", "scan.json")))

    def trig(self, st):
        return list(st["triggers"].values())[0]

    def test_baseline_survives_one_empty_scan(self):
        names = sorted(os.listdir(self.watch))
        self.move(names, self.watch, self.aside)
        self.assertEqual(self.scan(), [])
        self.move(names, self.aside, self.watch)
        self.assertEqual(self.scan(), [])

    def test_empty_then_some_files_return_then_the_rest(self):
        names = sorted(os.listdir(self.watch))
        self.move(names, self.watch, self.aside)
        self.assertEqual(self.scan(), [])
        self.move(names[:2], self.aside, self.watch)
        self.assertEqual(self.scan(), [])
        self.move(names[2:], self.aside, self.watch)
        self.assertEqual(self.scan(), [])

    def test_some_files_moved_out_and_back(self):
        names = sorted(os.listdir(self.watch))
        self.move(names[:3], self.watch, self.aside)
        self.assertEqual(self.scan(), [])
        self.move(names[:3], self.aside, self.watch)
        self.assertEqual(self.scan(), [])

    def test_a_new_file_reusing_a_gone_name_is_created_and_a_real_new_file_still_fires(self):
        names = sorted(os.listdir(self.watch))
        self.move(names, self.watch, self.aside)
        self.assertEqual(self.scan(), [])
        self.make("old-0.pdf")
        self.make("fresh.pdf")
        out = self.scan()
        self.assertEqual(len(out), 2)
        text = "".join(open(ln.split("|")[2]).read() for ln in out)
        self.assertEqual(text.count("event: file created"), 2)
        self.assertNotIn("event: file modified", text)

    def test_a_new_file_under_a_gone_name_that_waits_for_the_hourly_limit_is_still_created(self):
        names = sorted(os.listdir(self.watch))
        self.move(names, self.watch, self.aside)
        self.assertEqual(self.scan(), [])
        for n in names + ["new-%d.pdf" % i for i in range(4)]:
            self.make(n)
        texts = {}      # by event: one nobody claims is offered again
        for _ in range(4):
            for ln in self.scan():
                texts[ln.split("|")[1]] = open(ln.split("|")[2]).read()
        self.assertEqual(len(texts), 9)
        self.assertEqual([t for t in texts.values() if "event: file created" not in t], [])

    def test_a_disk_away_for_two_months_does_not_replay_its_files(self):
        names = sorted(os.listdir(self.watch))
        self.move(names, self.watch, self.aside)
        self.assertEqual(self.scan(), [])
        st = self.state()
        gone = self.trig(st)["gone"]
        self.assertEqual(len(gone), 5)
        for p in gone:
            gone[p] -= 60 * 86400
        json.dump(st, open(os.path.join(self.h.cfg["home_dir"], "trigger-state", "scan.json"), "w"))
        self.assertEqual(self.scan(), [])
        self.move(names, self.aside, self.watch)
        self.assertEqual(self.scan(), [])

    def test_a_new_file_under_a_gone_name_that_cannot_be_read_yet_is_still_created(self):
        t, now = dict(path=self.watch, glob="*.pdf"), time.time()
        _, ts, _ = TR.eval_file({}, t, {}, now)
        p = os.path.join(self.watch, "old-0.pdf")
        os.remove(p)
        events, ts, _ = TR.eval_file({}, t, ts, now + 60)
        self.assertEqual((events, list(ts["gone"])), ([], [p]))
        open(p, "w").write("a different file")
        os.utime(p, (now - 1800,) * 2)
        real = os.stat

        def stat(q, *a, **k):
            if q == p:
                raise PermissionError(13, "Permission denied")
            return real(q, *a, **k)
        with mock.patch.object(TR.os, "stat", stat):
            events, ts, info = TR.eval_file({}, t, ts, now + 120)
        self.assertEqual(events, [])
        self.assertIn("cannot read file metadata", info["error"])
        events, ts, _ = TR.eval_file({}, t, ts, now + 180)
        self.assertEqual(len(events), 1)
        self.assertIn("file created", str(events[0]))

    def test_the_list_never_passes_the_cap_and_the_longest_gone_go_first(self):
        t = dict(path=self.watch, glob="*.pdf")
        now, peak = time.time(), 0
        with mock.patch.object(TR, "MAX_FILES", 12):
            _, ts, _ = TR.eval_file({}, t, {}, now)
            for day in range(1, 8):
                for n in os.listdir(self.watch):
                    os.remove(os.path.join(self.watch, n))
                for i in range(5):
                    self.make("day%d-%d.pdf" % (day, i))
                events, ts, _ = TR.eval_file({}, t, ts, now + day * 86400)
                self.assertEqual(len(events), 5)
                for e in events:
                    TR.apply_mark(ts, e["_mark"])
                peak = max(peak, len(ts["files"]))
        self.assertLessEqual(peak, 12)
        left = {os.path.basename(p).split("-")[0] for p in ts["files"]}
        self.assertEqual(left, {"day7", "day6", "day5"})


if __name__ == "__main__":
    unittest.main()
