#!/usr/bin/env python3
"""The nightly link step, its undo and the changelog row never change bytes of a file they did not mean to change (#2185).

  python3 scripts/dream/tests/test_dream_bytes.py        (or: bash scripts/test-dream.sh)
"""
import json
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import test_dream as T  # noqa: E402

DATE = "2026-10-16"
RUN = "memory/dream/" + DATE
ALPHA = "wiki/concepts/alpha.md"
BETA = "wiki/concepts/beta.md"
LOG = "wiki/_changelog.md"
HEAD = b"---\ntitle: Alpha\ntype: concept\nstatus: living\n---\n# Alpha\nThe Acme renewal is on 2025-11-01 per the contract.\n"
CP1252 = "Caf\u00e9 budget: 40 000 \u20ac, contact Zo\u00eb\n".encode("cp1252")
RELATED = b"\n## Related\n- [[gamma]] - old\n"
TIMELINE = b"\n## Timeline\n\n<!-- TIMELINE:APPEND-ONLY -->\n- **2026-01-01** | src | evidence one\n"
BULLET = b"- [[beta]] - both give the Acme renewal (dream 2026-10-16)"


def crlf(b):
    return b.replace(b"\n", b"\r\n")


def rb(rel):
    with open(os.path.join(T.AGENT, rel), "rb") as fh:
        return fh.read()


def wb(rel, raw):
    with open(os.path.join(T.AGENT, rel), "wb") as fh:
        fh.write(raw)


class Base(unittest.TestCase):
    def setUp(self):
        T.build_agent()

    def prop(self, frm, to, quote_from, quote_to):
        return {"type": "link", "from": frm, "to": to, "claim": "same renewal", "why": "both give the Acme renewal",
                "quote_from": quote_from, "file_from": "wiki/concepts/%s.md" % frm,
                "quote_to": quote_to, "file_to": "wiki/concepts/%s.md" % to}

    def apply(self, raw, both=False):
        """The real steps of a night, with alpha.md holding `raw`: collect, one link proposal from alpha (and one from beta), verify, judge, apply."""
        wb(ALPHA, raw)
        self.assertEqual(T.run("collect.py").returncode, 0)
        shards = os.path.join(T.AGENT, "memory/dream", T.TODAY, "shards")
        self.assertIn(ALPHA, "".join(T.rd("memory/dream/%s/shards/%s" % (T.TODAY, n)) for n in os.listdir(shards)),
                      "the real first step hands this note to the job")
        qa, qb = "The Acme renewal is on 2025-11-01 per the contract.", "Beta says the Acme renewal is 2024-11-01 in the ledger."
        T.w(RUN + "/proposals/shard-01.json", json.dumps([self.prop("alpha", "beta", qa, qb)] + ([self.prop("beta", "alpha", qb, qa)] if both else [])))
        run = os.path.join(T.AGENT, RUN)
        T.run("verify_quotes.py", run)
        T.w(RUN + "/judged.json", json.dumps({"judgements": [{"id": "p-%04d" % i, "decision": "accept", "reason": "x"} for i in (1, 2)]}))
        r = T.run("apply.py", run)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        return r

    def revert(self, *args, rc=0):
        r = T.run("revert.py", DATE, *args)
        self.assertEqual(r.returncode, rc, r.stdout + r.stderr)
        return r


class TestLinkStep(Base):
    def test_a_note_that_is_not_utf8_is_skipped_and_the_reason_is_said(self):
        raw = HEAD + CP1252
        r = self.apply(raw)
        self.assertEqual(rb(ALPHA), raw, "the night changed bytes of a note it cannot read")
        self.assertIn("applied 0", r.stdout)
        self.assertIn(ALPHA, r.stdout)
        self.assertIn("UTF-8", r.stdout)
        led = T.jl(RUN + "/applied.json")
        self.assertEqual(led["applied"], [])
        self.assertEqual([(s["id"], s["file"]) for s in led["skipped"]], [("p-0001", ALPHA)])
        self.assertIn("UTF-8", led["skipped"][0]["reason"])
        d = T.run("digest.py", DATE).stdout
        self.assertIn("1 link not added", d)
        self.assertNotIn("quiet night", d)
        self.revert()
        self.assertEqual(rb(ALPHA), raw)

    def test_a_note_that_is_not_utf8_does_not_stop_the_others(self):
        raw = HEAD + CP1252
        before = rb(BETA)
        self.assertIn("applied 1", self.apply(raw, both=True).stdout)
        self.assertIn(b"[[alpha]]", rb(BETA))
        self.revert()
        self.assertEqual((rb(ALPHA), rb(BETA)), (raw, before))

    def test_a_frozen_note_that_is_not_utf8_is_still_called_frozen(self):
        self.apply(HEAD.replace(b"living", b"superseded") + CP1252)
        self.assertIn("superseded", T.jl(RUN + "/applied.json")["skipped"][0]["reason"])

    def test_windows_line_endings_survive_the_night_and_the_undo(self):
        for name, tail in (("new section", b""), ("has Related", RELATED), ("timeline", TIMELINE), ("both", RELATED + TIMELINE)):
            with self.subTest(name):
                T.build_agent()
                lf = HEAD + tail
                self.apply(lf)
                want = rb(ALPHA)                    # what the same note with LF endings becomes
                self.assertIn(BULLET, want)
                T.build_agent()
                self.assertIn("applied 1", self.apply(crlf(lf)).stdout)
                self.assertEqual(rb(ALPHA), crlf(want))
                self.assertIn("restored 1 (byte-exact)", self.revert().stdout)
                self.assertEqual(rb(ALPHA), crlf(lf))

    def test_mixed_line_endings_outside_the_link_are_left_alone(self):
        raw = crlf(HEAD) + b"one LF line\nold\rmac\r\n" + crlf(RELATED) + crlf(TIMELINE) + b"last LF line\n"
        self.apply(raw)
        after = rb(ALPHA)
        self.assertEqual(after.count(BULLET + b"\r\n"), 1)
        self.assertEqual(after.replace(BULLET + b"\r\n", b""), raw)
        self.revert()
        self.assertEqual(rb(ALPHA), raw)

    def test_a_superseded_note_with_old_mac_line_endings_stays_frozen(self):
        raw = HEAD.replace(b"living", b"superseded").replace(b"\n", b"\r")
        self.apply(raw)
        self.assertEqual(rb(ALPHA), raw)

    def test_a_byte_order_mark_survives(self):
        raw = b"\xef\xbb\xbf" + crlf(HEAD)
        self.apply(raw)
        self.assertTrue(rb(ALPHA).startswith(raw))
        self.revert()
        self.assertEqual(rb(ALPHA), raw)


class TestRevert(Base):
    def test_a_windows_note_edited_since_only_loses_the_link(self):
        for tail in (b"", RELATED):
            with self.subTest(tail):
                T.build_agent()
                raw = crlf(HEAD + tail)
                self.apply(raw)
                wb(ALPHA, rb(ALPHA).replace(b"per the contract.", b"per the new contract."))
                self.assertIn("removed 1", self.revert().stdout)
                now = rb(ALPHA)
                self.assertNotIn(b"[[beta]]", now)
                self.assertEqual(now.rstrip(), raw.replace(b"per the contract.", b"per the new contract.").rstrip())
                self.assertEqual(now.count(b"\n"), now.count(b"\r\n"))

    def test_a_note_saved_since_as_something_else_is_refused_and_nothing_is_undone(self):
        before = rb(BETA)
        self.apply(HEAD, both=True)
        wb(ALPHA, rb(ALPHA) + CP1252)
        snap = {f: rb(f) for f in (ALPHA, BETA, LOG)}
        r = self.revert(rc=1)
        self.assertEqual({f: rb(f) for f in snap}, snap)
        self.assertIn(ALPHA, r.stdout)
        self.assertIn("UTF-8", r.stdout)
        self.assertIn("NOT finished", r.stdout)
        self.assertTrue(os.path.exists(os.path.join(T.AGENT, RUN, "applied.json")), "the ledger is kept, so it can be run again")
        r = self.revert("--leave-refused")
        self.assertEqual(rb(ALPHA), snap[ALPHA])
        self.assertEqual(rb(BETA), before)
        self.assertIn("Removed the 1 links", T.rd(LOG))
        self.assertIn("left 1", r.stdout)

    def test_a_refused_undo_can_be_run_again_once_the_note_is_utf8(self):
        self.apply(HEAD)
        good = rb(ALPHA)
        wb(ALPHA, good + CP1252)
        self.revert(rc=1)
        wb(ALPHA, good + CP1252.decode("cp1252").encode("utf-8"))
        self.revert()
        self.assertNotIn(b"[[beta]]", rb(ALPHA))
        self.assertIn(CP1252.decode("cp1252").encode("utf-8"), rb(ALPHA))


class TestChangelog(Base):
    def test_a_changelog_that_is_not_utf8_is_left_alone_and_said(self):
        raw = rb(LOG) + b"| 2026-09-01 | " + CP1252
        wb(LOG, raw)
        r = self.apply(HEAD)
        self.assertIn("applied 1", r.stdout)
        self.assertEqual(rb(LOG), raw)
        self.assertIn(LOG, r.stdout)
        self.assertIn("UTF-8", r.stdout)
        self.assertIn(LOG, self.revert().stdout)
        self.assertEqual(rb(LOG), raw)

    def test_a_windows_changelog_keeps_its_line_endings(self):
        for name, raw in (("table", crlf(rb(LOG))), ("no table", b"# Changelog\r\n\r\nold words\r\n"), ("no last newline", b"# Changelog\r\nold words")):
            with self.subTest(name):
                T.build_agent()
                wb(LOG, raw)
                self.apply(HEAD)
                self.revert()
                now = rb(LOG)
                rows = [ln for ln in now.split(b"\r\n") if b"Dream cycle" in ln]
                self.assertEqual(len(rows), 2)
                self.assertEqual(now.count(b"\n"), now.count(b"\r\n"))
                for ln in rows:
                    now = now.replace(ln + b"\r\n", b"")
                self.assertEqual(now.rstrip(), raw.rstrip())


def load_tests(loader, _tests, _pattern):
    return unittest.TestSuite(loader.loadTestsFromTestCase(c) for c in (TestLinkStep, TestRevert, TestChangelog))


def tearDownModule():
    T.tearDownModule()


if __name__ == "__main__":
    unittest.main(verbosity=2)
