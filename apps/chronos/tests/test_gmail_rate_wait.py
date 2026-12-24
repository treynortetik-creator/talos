#!/usr/bin/env python3
"""Gmail events that wait for the rate budget are not lost once newer mail pushes them out of the newest-10 window (#1847). Runs the real `chronos triggers`."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
CLI = os.path.join(os.path.dirname(HERE), "bin", "chronos")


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
        return subprocess.run([sys.executable, CLI] + list(args), env=self.env, capture_output=True, text=True, timeout=60)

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


class GmailEventsWaitForBudget(unittest.TestCase):
    def test_every_matching_email_runs_once_the_budget_returns(self):
        h = Home([dict(id="triage", name="Triage", enabled=True, clock=False, triggers=[dict(type="gmail", query="label:customers")])])
        self.addCleanup(h.cleanup)
        fake = h.root + "/fake-gmail.py"
        open(fake, "w").write('#!/usr/bin/env python3\nimport json, sys, os\n'
                              'box = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "inbox.json")))\n'
                              'print(json.dumps({"emails": box[: int(sys.argv[2])]}))\n')
        os.chmod(fake, 0o755)
        h.cfg["gmail_command"] = fake
        h.write_cfg()
        inbox = []

        def set_inbox():
            json.dump(inbox[::-1], open(h.root + "/inbox.json", "w"))

        def mail(n):
            return dict(id="m%d" % n, **{"from": "customer@example.com"}, subject="order %d" % n)

        fired = set()

        def one_pass():
            for ln in h.passes():
                jid, eh = ln.split("|")[:2]
                h.run("claim-event", jid, eh)
                fired.add(eh)

        set_inbox()
        self.assertEqual(h.passes(), [])
        inbox.extend(mail(n) for n in range(1, 9))
        set_inbox()
        h.age("triage", 600)
        one_pass()
        self.assertEqual(len(fired), 6)
        inbox.extend(mail(n) for n in range(9, 19))
        set_inbox()
        for _ in range(12):
            h.age("triage", 3600)
            one_pass()
        self.assertEqual(len(fired), 18)

    def _setup(self):
        os.environ.pop("CHRONOS_GMAIL_COMMAND", None)
        h = Home([dict(id="triage", name="Triage", enabled=True, clock=False, triggers=[dict(type="gmail", query="label:customers")])])
        self.addCleanup(h.cleanup)
        fake = h.root + "/fake-gmail.py"
        open(fake, "w").write('#!/usr/bin/env python3\nimport json, sys, os\n'
                              'box = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "inbox.json")))\n'
                              'print(json.dumps({"emails": box[: int(sys.argv[2])]}))\n')
        os.chmod(fake, 0o755)
        h.cfg["gmail_command"] = fake
        h.write_cfg()
        h.env.pop("CHRONOS_GMAIL_COMMAND", None)
        return h

    def test_oldest_waiting_mail_goes_first_under_constant_load(self):
        h = self._setup()
        inbox = []
        box = lambda: json.dump(inbox[::-1], open(h.root + "/inbox.json", "w"))
        mail = lambda n: {"id": "m%d" % n, "from": "c@example.com", "subject": "order %d" % n}
        box()
        h.passes()
        inbox.extend(mail(n) for n in range(1, 9))
        box()
        h.age("triage", 600)
        for ln in h.passes():
            h.run("claim-event", *ln.split("|")[:2])
        sp = h.cfg["home_dir"] + "/trigger-state/triage.json"
        waiting = set(next(iter(json.load(open(sp))["triggers"].values())).get("pending", {}))
        self.assertEqual(len(waiting), 2)
        # next hour 6 brand-new mails arrive: the 2 that already waited must run first
        inbox.extend(mail(n) for n in range(9, 15))
        box()
        h.age("triage", 3600)
        fired = []
        for ln in h.passes():
            h.run("claim-event", *ln.split("|")[:2])
            fired.append(ln.split("|")[1])
        self.assertEqual(len(fired), 6)
        self.assertTrue(waiting <= set(fired), (waiting, fired))

    def test_a_burst_all_runs_or_the_owner_is_told_how_many_were_skipped(self):
        for burst, skipped in ((30, 0), (130, 30)):             # 30 emails between two checks, and more than one check can read (#2142)
            with self.subTest(burst=burst):
                h = self._setup()
                fake = h.root + "/fake-gmail.py"
                text = open(fake).read().replace('[: int(sys.argv[2])]', '[: int(sys.argv[2])], "total": len(box)')
                open(fake, "w").write(text)
                h.cfg["event_rate_per_hour"] = 60
                h.write_cfg()
                mail = [{"id": "m%d" % n, "from": "c@example.com", "subject": "order %d." % n} for n in range(burst + 50)]
                json.dump(mail[:50][::-1], open(h.root + "/inbox.json", "w"))
                h.passes()                                      # the first check: 50 old emails, none of them may ever run
                json.dump(mail[50:][::-1] if skipped else mail[::-1], open(h.root + "/inbox.json", "w"))
                ran, notes = [], []
                for _ in range(3):
                    h.age("triage", 3600)
                    for f in [ln.split("|") for ln in h.run("triggers").stdout.splitlines()]:
                        if f[0] == "NOTICE":
                            notes.append(f[2])
                        else:
                            with open(f[2]) as fh:
                                n = next(int(x.split("order ")[1].split(".")[0]) for x in fh if x.startswith("subject: "))
                            if n not in ran:                    # one that nobody claimed is offered again
                                ran.append(n)
                self.assertEqual(ran, list(range(50 + skipped, 50 + burst)))
                self.assertEqual(len(notes), 1 if skipped else 0, notes)
                if skipped:
                    self.assertIn("skipped up to 30 older ones", notes[0])

    def test_drops_past_the_cap_are_logged_and_noticed_once_an_hour(self):
        h = self._setup()
        cfgp = h.root + "/config.json"
        inbox = []
        box = lambda: json.dump(inbox[::-1], open(h.root + "/inbox.json", "w"))
        box()
        h.passes()
        # state with 205 waiting events and a spent budget
        now = time.time()
        sp = h.cfg["home_dir"] + "/trigger-state/triage.json"
        st = json.load(open(sp))
        st["fires"] = [now - 60] * 6
        st["triggers"] = {k: dict(v, last_poll=now - 99999) for k, v in st["triggers"].items()}
        st["triggers"][next(iter(st["triggers"]))]["pending"] = {
            "h%03d" % i: {"hash": "h%03d" % i, "type": "gmail", "summary": "s%d" % i, "payload": "x", "mark": ["none"]} for i in range(205)}
        json.dump(st, open(sp, "w"))
        out = h.run("triggers").stdout
        notes = [ln for ln in out.splitlines() if ln.startswith("NOTICE|")]
        self.assertEqual(len(notes), 1, out)
        self.assertIn("5 gmail events were dropped", notes[0])
        st = json.load(open(sp))
        pend = next(iter(st["triggers"].values()))["pending"]
        self.assertEqual(len(pend), 200)
        self.assertIn("h000", pend)
        self.assertNotIn("h204", pend)


if __name__ == "__main__":
    unittest.main()
