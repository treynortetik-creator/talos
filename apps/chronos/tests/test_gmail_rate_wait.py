#!/usr/bin/env python3
"""Gmail events that wait for the rate budget are not lost once newer mail pushes them out of the newest-10 window (#1847). Runs the real `chronos triggers`."""
import json
import os
import shlex
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_file_empty_listing import Home  # noqa: E402


class GmailEventsWaitForBudget(unittest.TestCase):
    def test_every_matching_email_runs_once_the_budget_returns(self):
        h = self._setup()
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

    def _setup(self, with_total=False):
        h = Home([dict(id="triage", name="Triage", enabled=True, clock=False, triggers=[dict(type="gmail", query="label:customers")])])
        self.addCleanup(h.cleanup)
        fake = h.root + "/fake-gmail.py"
        open(fake, "w").write('#!/usr/bin/env python3\nimport json, sys, os\n'
                              'box = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "inbox.json")))\n'
                              'result = {"emails": box[: int(sys.argv[2])]}\n'
                              'if %r: result["total"] = len(box)\n'
                              'print(json.dumps(result))\n' % with_total)
        os.chmod(fake, 0o755)
        h.cfg["gmail_command"] = shlex.quote(fake)
        h.write_cfg()
        return h

    def test_a_burst_all_runs_or_the_owner_is_told_how_many_were_skipped(self):
        for burst, skipped in ((30, 0), (130, 30)):             # 30 emails between two checks, and more than one check can read (#2142)
            with self.subTest(burst=burst):
                h = self._setup(with_total=True)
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


if __name__ == "__main__":
    unittest.main()
