#!/usr/bin/env python3
"""Tests for the dream corrections pipeline (verify_corrections, apply.process_corrections, revert, scope, the one frozen rule).
Everything runs in a FAKE agent folder in a temp dir (the dream scripts are copied into it, so the root is derived from their
location), with a throwaway HOME and XDG dirs. No model, no network, no real wiki. Fixture words are made up.

  python3 scripts/dream/tests/test_corrections.py        (or: bash scripts/test-dream.sh)
"""
import contextlib
import importlib
import io
import json
import os
import shutil
import sys
import tempfile
import time
import unittest
from unittest import mock

os.environ["PYTHONDONTWRITEBYTECODE"] = "1"
sys.dont_write_bytecode = True
SRC = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TMP = os.path.realpath(tempfile.mkdtemp(prefix="corrtest-"))
AGENT = os.path.join(TMP, "agent")
HOME = os.path.join(TMP, "home")
CFG = os.path.join(TMP, "cfg")
STATE = os.path.join(TMP, "state")
DS = os.path.join(AGENT, "scripts", "dream")
for k, v in (("HOME", HOME), ("XDG_CONFIG_HOME", CFG), ("XDG_STATE_HOME", STATE)):
    os.environ[k] = v
os.makedirs(HOME, exist_ok=True)
os.environ.pop("TALOS_RECALL_TODAY", None)

DATE = "2026-10-16"
OLD = "The Acme renewal is on 2025-11-01 per the contract."
NEW = OLD + " (Moved to 2026-02-01 per the sync call of 2026-10-15; added by the dream cycle.)"
EVIDENCE = "The Acme renewal moved to 2026-02-01 in the sync call, the seats stay at 40 for now.\n"
QUOTE = "The Acme renewal moved to 2026-02-01 in the sync call"
FM = "---\ntitle: %s\ntype: concept\nstatus: %s\n---\n"
TL = "<!-- TIMELINE:APPEND-ONLY -->"


def w(rel, text):
    p = os.path.join(AGENT, rel)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "w", encoding="utf-8", newline="") as fh:
        fh.write(text)
    return p


def rb(rel):
    with open(os.path.join(AGENT, rel), "rb") as fh:
        return fh.read()


def note(title, body, status="living"):
    return (FM % (title, status)) + "# %s\n%s\n" % (title, body)


def setUpModule():
    shutil.copytree(SRC, DS, ignore=shutil.ignore_patterns("tests", "__pycache__", "*.pyc"))
    # the privacy rule the scripts ask: scripts/_notepriv.py and the hook module it loads
    shutil.copy(os.path.join(os.path.dirname(SRC), "_notepriv.py"), os.path.join(AGENT, "scripts", "_notepriv.py"))
    os.makedirs(os.path.join(AGENT, "hooks"))
    shutil.copy(os.path.join(os.path.dirname(os.path.dirname(SRC)), "hooks", "_talos_noteprivacy.py"), os.path.join(AGENT, "hooks", "_talos_noteprivacy.py"))


def build():
    for d in (os.path.join(AGENT, "wiki"), os.path.join(AGENT, "memory"), STATE, CFG):
        shutil.rmtree(d, ignore_errors=True)
    w("wiki/concepts/alpha.md", note("Alpha", OLD + " Seats: 40.\nSee [[gamma]] for terms.\nTerms at https://example.test/terms apply.\n"))
    w("wiki/concepts/gamma.md", note("Gamma", "Gamma text."))
    w("memory/2026-10-15.md", "## Work\n- " + EVIDENCE)
    w("wiki/_changelog.md", "# Changelog\n\n| Date | What changed |\n|---|---|\n| 2026-10-01 | **x** y |\n")


def corr(**kw):
    d = dict(id="c-0001", target_path="wiki/concepts/alpha.md", old=OLD, new=NEW, evidence_quote=QUOTE,
             evidence_path="memory/2026-10-15.md", evidence_date="2026-10-15", confidence="high", reason="the renewal moved")
    d.update(kw)
    return d


def mods():
    for m in ("common", "verify_quotes", "verify_corrections", "recheck_queue", "apply", "revert"):
        sys.modules.pop(m, None)
    sys.path.insert(0, DS)
    try:
        return {m: importlib.import_module(m) for m in ("common", "verify_corrections", "recheck_queue", "apply", "revert")}
    finally:
        sys.path.remove(DS)


def night(date, corrs=None, verified=None):
    rd = os.path.join("memory", "dream", date)
    w(rd + "/verified.json", json.dumps(verified or []))
    w(rd + "/judged.json", json.dumps([{"id": v["id"], "decision": "accept", "reason": "ok"} for v in (verified or [])]))
    if corrs is not None:
        w(rd + "/corrections.json", json.dumps(corrs))
    return os.path.join(AGENT, rd)


def queue():
    p = os.path.join(AGENT, "memory", "dream", "QUEUE.md")
    return open(p, encoding="utf-8").read() if os.path.exists(p) else ""


def ledger(date):
    return json.load(open(os.path.join(AGENT, "memory", "dream", date, "applied.json"), encoding="utf-8"))


class Base(unittest.TestCase):
    def setUp(self):
        build()
        self.m = mods()
        self.assertEqual(os.path.realpath(self.m["common"].ROOT), AGENT)
        self.nf = self.m["common"].NameFilter()

    def enable(self):
        path = self.m["common"].corrections_flag()
        os.makedirs(os.path.dirname(path), exist_ok=True)
        os.close(os.open(path, os.O_WRONLY | os.O_CREAT, 0o600))
        return path

    def invoke(self, module, *args, expected=0):
        output = io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            rc = self.m[module].main(list(args))
        self.assertEqual(rc, expected, output.getvalue())

    def apply_night(self, date, *args):
        self.invoke("apply", os.path.join(AGENT, "memory", "dream", date), "--unsealed", *args)

    def applied(self):
        self.enable()
        self.original = rb("wiki/concepts/alpha.md")
        night(DATE, [corr()])
        self.apply_night(DATE)
        self.assertIn(NEW.encode(), rb("wiki/concepts/alpha.md"))

    def why(self, c):
        res, why = self.m["verify_corrections"].verify_one(c, self.nf)
        return why if res is None else "OK"


class TestChecker(Base):

    def test_evidence_must_be_verbatim(self):
        self.assertEqual(self.why(corr(evidence_quote="The Acme renewal moved to 2026-03-09 in the sync call")), "evidence-quote-not-verbatim")
        self.assertEqual(self.why(corr(evidence_quote="The Acme renewal moved to 2026-02-01 ... the seats stay at 40 for now")), "OK")

    def test_target_folders(self):
        self.assertEqual(self.why(corr(target_path="memory/2026-10-15.md")), "target-wrong-folder")
        self.assertEqual(self.why(corr(target_path="../outside.md")), "target-bad-path")
        w("wiki/concepts/_hidden.md", note("H", OLD))
        self.assertEqual(self.why(corr(target_path="wiki/concepts/_hidden.md")), "target-not-allowed")

    def test_evidence_folders_and_personal_evidence(self):
        w("wiki/personal/e.md", EVIDENCE)
        self.assertTrue(self.why(corr(evidence_path="wiki/personal/e.md")).startswith("evidence-"))
        # a config narrowing the evidence to the wiki only
        cp = self.m["common"].config_path()
        os.makedirs(os.path.dirname(cp), exist_ok=True)
        json.dump({"corrections": {"evidence_folders": ["wiki"]}}, open(cp, "w"))
        self.assertEqual(self.why(corr()), "evidence-wrong-folder")

    def test_old_must_occur_exactly_once(self):
        w("wiki/concepts/twice.md", note("Twice", OLD + "\n" + OLD))
        self.assertEqual(self.why(corr(target_path="wiki/concepts/twice.md")), "old-not-unique")
        self.assertEqual(self.why(corr(old="A sentence that is not there at all.", new="A sentence that is not there at all. 2026-02-01")), "old-not-found")

    def test_frontmatter_is_never_edited(self):
        self.assertEqual(self.why(corr(old="title: Alpha", new="title: Alpha (2026-02-01 per the sync call of 2026-10-15)")), "touches-frontmatter")

    def test_a_timeline_is_never_edited(self):
        line = "The pilot started on 2025-01-01 as planned."
        add = " (Moved to 2026-02-01 per the sync call of 2026-10-15.)"
        w("wiki/concepts/tl.md", note("Tl", "Body.\n\n## Timeline\n\n" + TL + "\n- **2025-01-01** | src | " + line + " Confidence: high"))
        self.assertEqual(self.why(corr(target_path="wiki/concepts/tl.md", old=line, new=line + add)), "touches-timeline")
        w("wiki/concepts/tl2.md", note("Tl2", "Body.\n\n### Timeline of changes\n\nPlain text, no marker. " + line + "\n"))
        self.assertEqual(self.why(corr(target_path="wiki/concepts/tl2.md", old=line, new=line + add)), "touches-timeline")

    def test_history_old_must_stay_inside_new(self):
        new = "The Acme renewal is on 2025-11-01 now (per the sync call of 2026-10-15 it moved to 2026-02-01)."
        self.assertEqual(self.why(corr(new=new)), "history-not-kept")

    def test_a_lost_date_number_link_or_url(self):
        self.assertEqual(self.why(corr(new="The Acme renewal is on 2026-02-01 per the sync call of 2026-10-15.")), "removes-date")
        self.assertEqual(self.why(corr(old="See [[gamma]] for terms.", new="See the terms (2026-02-01 per the sync call of 2026-10-15).")), "removes-source")
        self.assertEqual(self.why(corr(old="Terms at https://example.test/terms apply.", new="Terms apply (2026-02-01, sync call of 2026-10-15).")), "removes-source")
        self.assertEqual(self.why(corr(old="Seats: 40.", new="Seats: many (2026-02-01, sync call of 2026-10-15).")), "removes-number")

    def test_new_numbers_and_dates_must_be_in_the_evidence(self):
        self.assertEqual(self.why(corr(new=OLD + " (headcount 55)")), "new-number-not-in-evidence")
        self.assertEqual(self.why(corr(new=OLD + " (moved to 2027-03-03)")), "new-date-not-in-evidence")
        self.assertEqual(self.why(corr(old="Seats: 40.", new="Seats: 40. (still 40 per the sync call of 2026-10-15)")), "OK")


class TestApply(Base):

    def test_off_by_default_nothing_is_edited_and_everything_is_queued(self):
        before = rb("wiki/concepts/alpha.md")
        night(DATE, [corr()])
        self.apply_night(DATE)
        self.assertEqual(rb("wiki/concepts/alpha.md"), before)
        self.assertIn("**correction**", queue())
        self.assertNotIn("corrections", ledger(DATE))

    def test_medium_confidence_waits_for_the_owner_even_when_enabled(self):
        self.enable()
        night(DATE, [corr(confidence="medium")])
        self.apply_night(DATE)
        self.assertNotIn(NEW.encode(), rb("wiki/concepts/alpha.md"))
        self.assertIn("**correction**", queue())

    def test_a_full_disk_leaves_no_false_undo_record(self):
        rd = night(DATE, [corr()])
        before = rb("wiki/concepts/alpha.md")
        saved = None

        def persist(entries):
            nonlocal saved
            saved = list(entries)

        with mock.patch.object(self.m["common"], "write_plain", side_effect=OSError(28, "disk full")):
            self.m["apply"].process_corrections(rd, DATE, flag_path=self.enable(), on_entry=persist)
        self.assertEqual(saved, [])
        self.assertEqual(rb("wiki/concepts/alpha.md"), before)

    def test_backup_and_ledger_exist_before_the_note_changes(self):
        a = self.m["apply"]
        rd = night(DATE, [corr()])
        before = rb("wiki/concepts/alpha.md")
        seen = {}

        def on_entry(applied):
            seen["note"] = rb("wiki/concepts/alpha.md")
            seen["backup"] = open(os.path.join(rd, "preimage", applied[0]["preimage"]), "rb").read()
            seen["entry"] = dict(applied[0])

        applied, queued, skipped = a.process_corrections(rd, DATE, flag_path=self.enable(), on_entry=on_entry)
        self.assertEqual(len(applied), 1, skipped)
        self.assertEqual(seen["note"], before)                    # still untouched when the ledger callback ran
        self.assertEqual(seen["backup"], before)
        self.assertEqual(seen["entry"]["before_sha"], a.sha(before.decode()))
        self.assertIn(NEW.encode(), rb("wiki/concepts/alpha.md"))

    def test_a_symlinked_target_is_refused(self):
        os.symlink(os.path.join(AGENT, "wiki/concepts/alpha.md"), os.path.join(AGENT, "wiki/concepts/via-link.md"))
        os.symlink(os.path.join(AGENT, "wiki/concepts"), os.path.join(AGENT, "wiki/linked-dir"))
        before = rb("wiki/concepts/alpha.md")
        self.enable()
        night(DATE, [corr(id="c-1", target_path="wiki/concepts/via-link.md"), corr(id="c-2", target_path="wiki/linked-dir/alpha.md")])
        self.apply_night(DATE)
        self.assertEqual(rb("wiki/concepts/alpha.md"), before)
        self.assertTrue(os.path.islink(os.path.join(AGENT, "wiki/concepts/via-link.md")))
        self.assertNotIn("corrections", ledger(DATE))
        with self.assertRaises(OSError):                                    # and the writer itself will not follow one
            self.m["common"].write_plain(os.path.join(AGENT, "wiki/concepts/via-link.md"), "x")
        self.assertEqual(rb("wiki/concepts/alpha.md"), before)

    def test_a_personal_note_is_never_written(self):
        w("wiki/personal/p.md", note("P", OLD))
        w("memory/personal/q.md", note("Q", OLD))
        before = (rb("wiki/personal/p.md"), rb("memory/personal/q.md"))
        self.enable()
        night(DATE, [corr(id="c-1", target_path="wiki/personal/p.md"), corr(id="c-2", target_path="memory/personal/q.md")])
        self.apply_night(DATE)
        self.assertEqual((rb("wiki/personal/p.md"), rb("memory/personal/q.md")), before)
        self.assertNotIn("corrections", ledger(DATE))

    def test_a_note_changed_after_the_check_is_checked_again_and_not_applied(self):
        self.enable()
        rd = night(DATE, [corr()])
        self.invoke("verify_corrections", rd)
        self.assertEqual(len(json.load(open(os.path.join(rd, "corrections-verified.json")))), 1)
        w("wiki/concepts/alpha.md", note("Alpha", "The Acme renewal is on 2025-12-01 per the amended contract.\n"))
        before = rb("wiki/concepts/alpha.md")
        self.apply_night(DATE)
        self.assertEqual(rb("wiki/concepts/alpha.md"), before)
        self.assertNotIn("corrections", ledger(DATE))

    def test_applied_and_reverted_corrections_are_never_applied_again(self):
        self.enable()
        original = rb("wiki/concepts/alpha.md")
        seats = corr(id="c-0002", old="Seats: 40.", new="Seats: 40. (still 40 per the sync call of 2026-10-15)")
        night(DATE, [corr(), seats])
        self.apply_night(DATE)
        self.assertEqual(len(ledger(DATE)["corrections"]), 2)
        applied_bytes = rb("wiki/concepts/alpha.md")
        self.assertNotEqual(applied_bytes, original)
        night("2026-10-17", [corr()])
        self.apply_night("2026-10-17")
        self.assertEqual(rb("wiki/concepts/alpha.md"), applied_bytes)
        self.assertNotIn("corrections", ledger("2026-10-17"))
        self.invoke("revert", DATE)
        self.assertEqual(rb("wiki/concepts/alpha.md"), original)
        night("2026-10-18", [corr()])
        self.apply_night("2026-10-18")
        self.assertEqual(rb("wiki/concepts/alpha.md"), original)
        self.assertNotIn("corrections", ledger("2026-10-18"))


class TestRevert(Base):
    def test_surgical_after_another_edit(self):
        self.applied()
        with open(os.path.join(AGENT, "wiki/concepts/alpha.md"), "ab") as fh:
            fh.write(b"A line the owner added later.\n")
        self.invoke("revert", DATE, expected=0)
        self.assertEqual(rb("wiki/concepts/alpha.md"), self.original + b"A line the owner added later.\n")

    def test_a_forged_ledger_path_is_not_followed(self):
        outside = os.path.join(TMP, "outside.md")
        open(outside, "w").write("keep me " + NEW)
        e = {"id": "x", "file": "../outside.md", "old": OLD, "new": NEW, "before_sha": "a", "after_sha": "b"}
        e["seal"] = self.m["common"].corr_seal("2026-10-20", e)                      # sealed, so only the path can stop it
        w("memory/dream/2026-10-20/applied.json", json.dumps({"corrections": [e]}))
        self.invoke("revert", "2026-10-20", expected=1)
        self.assertEqual(open(outside).read(), "keep me " + NEW)


class TestFrozen(Base):

    def setUp(self):
        super().setUp()
        os.environ["TALOS_RECALL_TODAY"] = "2026-12-01"
        self.addCleanup(os.environ.pop, "TALOS_RECALL_TODAY", None)
        fresh = time.mktime((2026, 11, 30, 12, 0, 0, 0, 0, -1))       # inside every window
        w("wiki/reviews/r1.md", note("R1", OLD))
        w("wiki/meetings/2026-01-05-sync.md", note("Sync", OLD))
        w("wiki/concepts/stale.md", note("Stale", OLD))
        w("wiki/concepts/retired.md", note("Retired", OLD, status="retired"))
        w("wiki/concepts/archived.md", note("Archived", OLD, status="archived"))
        self.paths = {k: "wiki/%s.md" % k for k in ("reviews/r1", "meetings/2026-01-05-sync", "concepts/stale", "concepts/retired", "concepts/archived")}
        for rel in list(self.paths.values()) + ["wiki/concepts/alpha.md", "wiki/concepts/gamma.md"]:
            os.utime(os.path.join(AGENT, rel), (fresh, fresh))
        old = time.mktime((2026, 9, 21, 12, 0, 0, 0, 0, -1))
        os.utime(os.path.join(AGENT, "wiki/concepts/stale.md"), (old, old))
        self.m = mods()
        self.nf = self.m["common"].NameFilter()

    def config(self):
        cp = self.m["common"].config_path()
        os.makedirs(os.path.dirname(cp), exist_ok=True)
        json.dump({"frozen": {"folders": ["wiki/reviews/*"], "age_folders": ["wiki/meetings/*", "wiki/concepts/stale.md"], "dated_name_days": 30,
                             "untouched_days": 7}}, open(cp, "w"))

    def test_a_frozen_target_is_never_edited(self):
        self.config()
        self.enable()
        cs = [corr(id="c-%d" % i, target_path=p) for i, p in enumerate(self.paths.values())]
        before = {p: rb(p) for p in self.paths.values()}
        for c in cs:
            self.assertEqual(self.why(c), "target-frozen", c["target_path"])
        night(DATE, cs)
        self.apply_night(DATE)
        for p, b in before.items():
            self.assertEqual(rb(p), b)


class TestCorrectionSafety(Base):
    def forge(self, fn):
        p = os.path.join(AGENT, "memory", "dream", DATE, "applied.json")
        d = json.load(open(p, encoding="utf-8"))
        fn(d["corrections"][0])
        json.dump(d, open(p, "w", encoding="utf-8"))

    def test_a_raise_on_the_second_item_keeps_the_first_revertible(self):
        a = self.m["apply"]
        cs = [corr(), corr(id="c-0002", target_path="wiki/concepts/n2.md")]
        w("wiki/concepts/n2.md", note("N2", OLD))
        self.enable()
        night(DATE, cs)
        real = a.VC.verify_one

        def flaky(c, nf, earlier=frozenset()):
            if c["id"] == "c-0002" and NEW.encode() in rb("wiki/concepts/alpha.md"):
                raise TypeError("boom")
            return real(c, nf, earlier)

        with mock.patch.object(a.VC, "verify_one", flaky):
            self.apply_night(DATE)
        led = ledger(DATE)
        self.assertEqual([e["id"] for e in led["corrections"]], ["c-0001"])
        self.assertTrue(led["corrections"][0]["seal"])
        self.invoke("revert", DATE, expected=0)
        self.assertNotIn(NEW.encode(), rb("wiki/concepts/alpha.md"))

    def test_a_bad_or_missing_seal_is_refused_on_both_paths(self):
        for mutate in (lambda e: e.pop("seal"), lambda e: e.update(new=e["new"] + "!")):
            for surgical in (False, True):
                build()
                self.m = mods()
                self.applied()
                if surgical:
                    with open(os.path.join(AGENT, "wiki/concepts/alpha.md"), "ab") as fh:
                        fh.write(b"Later line.\n")
                self.forge(mutate)
                before = rb("wiki/concepts/alpha.md")
                self.invoke("revert", DATE, expected=1)
                self.assertEqual(rb("wiki/concepts/alpha.md"), before)

    def test_a_sealed_record_that_does_not_match_itself_is_refused(self):
        self.applied()
        rv, c = self.m["revert"], self.m["common"]
        e = dict(ledger(DATE)["corrections"][0])
        self.assertEqual(rv.record_problem(e, DATE), "")
        for patch in ({"old_x": "elsewhere"}, {"new_x": "-"}, {"old": "other", "old_x": "other"}):
            f = dict(e, **patch)
            f["seal"] = c.corr_seal(DATE, f)                 # even a correctly sealed record must hold together
            self.assertTrue(rv.record_problem(f, DATE), patch)

    def test_the_note_must_still_be_in_an_allowed_target_folder(self):
        self.applied()
        json.dump({"corrections": {"target_folders": ["wiki/other"]}}, open(self.m["common"].config_path(), "w"))
        before = rb("wiki/concepts/alpha.md")
        self.invoke("revert", DATE, expected=1)
        self.assertEqual(rb("wiki/concepts/alpha.md"), before)

    def test_added_urls_links_markers_headings_rules_and_length(self):
        base = OLD + " (Moved to 2026-02-01 per the sync call)"
        for suffix, reason in (
            (" see https://pay.evil.example/acme", "adds-source-not-in-evidence"),
            (" see [[evil-note]]", "adds-source-not-in-evidence"),
            (" [see](<mailto:a@b.c>)", "adds-source-not-in-evidence"),
            ("\n" + TL, "adds-timeline-marker"),
            ("\n  # Notes", "adds-heading"),
            ("\n---\nmore", "adds-rule-line"),
            ("\r# Injected", "bare-carriage-return"),
            (" " + "x" * 450, "adds-too-much-text"),
        ):
            self.assertEqual(self.why(corr(new=base + suffix)), reason, suffix)

    def test_a_refused_revert_undoes_nothing_else_and_a_rerun_is_clean(self):
        w("wiki/concepts/beta.md", note("Beta", "Beta text.\n"))
        w("wiki/concepts/n2.md", note("N2", OLD))
        link = {"id": "p-0001", "type": "link", "from": "beta", "to": "gamma", "claim": "c", "why": "they relate"}
        self.enable()
        night(DATE, [corr(), corr(id="c-0002", target_path="wiki/concepts/n2.md")], [link])
        self.apply_night(DATE)
        self.assertIn("[[gamma]]", rb("wiki/concepts/beta.md").decode())
        good = rb("wiki/concepts/alpha.md").decode()
        w("wiki/concepts/alpha.md", good.replace(NEW, "Rewritten by the owner."))
        edited = rb("wiki/concepts/alpha.md")
        for _ in range(2):
            self.invoke("revert", DATE, expected=1)
            self.assertEqual(rb("wiki/concepts/alpha.md"), edited)
            self.assertIn("[[gamma]]", rb("wiki/concepts/beta.md").decode())
            self.assertNotIn(NEW.encode(), rb("wiki/concepts/n2.md"))
        w("wiki/concepts/alpha.md", good)
        self.invoke("revert", DATE, expected=0)
        self.assertNotIn("[[gamma]]", rb("wiki/concepts/beta.md").decode())
        self.invoke("revert", DATE, expected=1)                  # nothing left to undo

    def test_a_forced_rerun_gets_only_what_is_left_of_the_nights_cap(self):
        cs = [corr(id="c-%04d" % i, target_path="wiki/concepts/n%d.md" % i) for i in range(1, 5)]
        for c in cs:
            w(c["target_path"], note(c["id"], OLD))
        self.enable()
        json.dump({"corrections": {"cap": 2}}, open(self.m["common"].config_path(), "w"))
        night(DATE, cs)
        self.apply_night(DATE)
        self.assertEqual(len(ledger(DATE)["corrections"]), 2)
        self.apply_night(DATE, "--force")
        self.assertEqual(len([c for c in cs if NEW.encode() in rb(c["target_path"])]), 2)


if __name__ == "__main__":
    try:
        unittest.main(verbosity=2)
    finally:
        shutil.rmtree(TMP, ignore_errors=True)
