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
import subprocess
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


def build():
    for d in (AGENT, STATE, CFG):
        shutil.rmtree(d, ignore_errors=True)
    shutil.copytree(SRC, DS, ignore=shutil.ignore_patterns("tests", "__pycache__", "*.pyc"))
    # the privacy rule the scripts ask: scripts/_notepriv.py and the hook module it loads
    shutil.copy(os.path.join(os.path.dirname(SRC), "_notepriv.py"), os.path.join(AGENT, "scripts", "_notepriv.py"))
    os.makedirs(os.path.join(AGENT, "hooks"))
    shutil.copy(os.path.join(os.path.dirname(os.path.dirname(SRC)), "hooks", "_talos_noteprivacy.py"), os.path.join(AGENT, "hooks", "_talos_noteprivacy.py"))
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


def run(script, *args, env=None):
    e = dict(os.environ, PYTHONDONTWRITEBYTECODE="1")
    e.update(env or {})
    e.pop("PYTHONPATH", None)
    return subprocess.run([sys.executable, os.path.join(DS, script)] + list(args), capture_output=True, text=True, env=e, cwd=TMP, timeout=120)


def night(date, corrs=None, verified=None):
    rd = os.path.join("memory", "dream", date)
    w(rd + "/verified.json", json.dumps(verified or []))
    w(rd + "/judged.json", json.dumps([{"id": v["id"], "decision": "accept", "reason": "ok"} for v in (verified or [])]))
    if corrs is not None:
        w(rd + "/corrections.json", json.dumps(corrs))
    return os.path.join(AGENT, rd)


def apply_night(date, *args, env=None):
    r = run("apply.py", os.path.join(AGENT, "memory", "dream", date), "--unsealed", *args, env=env)
    return r


def switch(cmd):
    return run("corrections_switch.py", cmd)


def queue():
    p = os.path.join(AGENT, "memory", "dream", "QUEUE.md")
    return open(p, encoding="utf-8").read() if os.path.exists(p) else ""


def ledger(date):
    return json.load(open(os.path.join(AGENT, "memory", "dream", date, "applied.json"), encoding="utf-8"))


class Base(unittest.TestCase):
    def setUp(self):
        build()
        self.m = mods()
        self.nf = self.m["common"].NameFilter()

    def why(self, c, earlier=frozenset()):
        res, why = self.m["verify_corrections"].verify_one(c, self.nf, earlier)
        return why if res is None else "OK"


class TestChecker(Base):
    """C5 and C6: every rule, passing and failing."""

    def test_a_good_correction_passes_and_gets_a_line_number(self):
        res, why = self.m["verify_corrections"].verify_one(corr(), self.nf)
        self.assertEqual(why, "")
        self.assertEqual(res["line"], 7)
        c, matches = corr(), self.m["apply"].matches_finding
        accepted = {c["id"]: dict(type="stale-fact", file_from=c["target_path"], quote_from=OLD, file_to=c["evidence_path"], quote_to=QUOTE)}
        self.assertTrue(matches(c, accepted))
        self.assertFalse(matches(c, {}))
        self.assertFalse(matches(corr(evidence_quote=EVIDENCE), accepted))

    def test_required_fields(self):
        for k in ("id", "target_path", "old", "new", "evidence_quote", "evidence_path", "evidence_date", "confidence", "reason"):
            self.assertEqual(self.why(corr(**{k: ""})), "missing-" + k)
        self.assertEqual(self.why("nope"), "not-an-object")
        self.assertEqual(self.why(corr(evidence_date="soon")), "bad-evidence_date")

    def test_confidence(self):
        self.assertEqual(self.why(corr(confidence="medium")), "OK")
        self.assertEqual(self.why(corr(confidence="low")), "bad-confidence")

    def test_evidence_must_be_verbatim(self):
        self.assertEqual(self.why(corr(evidence_quote="The Acme renewal moved to 2026-03-09 in the sync call")), "evidence-quote-not-verbatim")
        self.assertEqual(self.why(corr(evidence_quote="too short")), "evidence-quote-not-verbatim")
        two = "The Acme renewal ... moved to 2026-02-01 ... in the sync call"
        self.assertEqual(self.why(corr(evidence_quote=two)), "evidence-quote-not-verbatim")        # one "..." at most
        self.assertEqual(self.why(corr(evidence_quote="The Acme renewal moved to 2026-02-01 ... the seats stay at 40 for now")), "OK")

    def test_the_evidence_may_not_be_the_old_text(self):
        w("memory/2026-10-14.md", "- " + OLD + "\n")
        self.assertEqual(self.why(corr(evidence_path="memory/2026-10-14.md", evidence_date="2026-10-14", evidence_quote=OLD)),
                         "evidence-is-the-old-text")

    def test_target_folders(self):
        self.assertEqual(self.why(corr(target_path="memory/2026-10-15.md")), "target-wrong-folder")
        self.assertEqual(self.why(corr(target_path="../outside.md")), "target-bad-path")
        self.assertEqual(self.why(corr(target_path="wiki/concepts/alpha.txt")), "target-not-md")
        w("wiki/personal/p.md", note("P", OLD))
        self.assertEqual(self.why(corr(target_path="wiki/personal/p.md")), "target-personal")
        w("wiki/concepts/_hidden.md", note("H", OLD))
        self.assertEqual(self.why(corr(target_path="wiki/concepts/_hidden.md")), "target-not-allowed")
        self.assertEqual(self.why(corr(target_path="wiki/concepts/nothere.md")), "target-missing")

    def test_evidence_folders_and_personal_evidence(self):
        w("wiki/personal/e.md", EVIDENCE)
        self.assertTrue(self.why(corr(evidence_path="wiki/personal/e.md")).startswith("evidence-"))
        w("notes/loose.md", EVIDENCE)
        self.assertTrue(self.why(corr(evidence_path="notes/loose.md")).startswith("evidence-"))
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

    def test_overlap_is_dropped_and_a_repeated_id_too(self):
        a = corr(id="c-1")
        b = corr(id="c-2", old="per the contract.", new="per the contract. (see 2026-02-01 per the sync call of 2026-10-15)")
        keep, dropped = self.m["verify_corrections"].verify_all([a, b, corr(id="c-1")])
        self.assertEqual([c["id"] for c in keep], ["c-1"])
        self.assertEqual(sorted(d["drop_reason"] for d in dropped), ["duplicate-id", "overlaps-another-correction"])

    def test_the_evidence_date_must_match_the_file_name(self):
        self.assertEqual(self.why(corr(evidence_date="2026-10-16")), "evidence-date-mismatch")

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

    def test_cli_writes_the_three_files_and_never_edits(self):
        before = rb("wiki/concepts/alpha.md")
        rd = night(DATE, [corr(), corr(id="c-2", confidence="low")])
        r = run("verify_corrections.py", rd)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("1 verified, 1 dropped of 2", r.stdout)
        for f in ("corrections-verified.json", "corrections-dropped.json", "corrections-verify-summary.json"):
            self.assertTrue(os.path.isfile(os.path.join(rd, f)), f)
        self.assertEqual(rb("wiki/concepts/alpha.md"), before)


class TestApply(Base):
    """C7: the gated apply."""

    def many(self, n):
        out = []
        for i in range(1, n + 1):
            w("wiki/concepts/n%d.md" % i, note("N%d" % i, OLD))
            out.append(corr(id="c-%04d" % i, target_path="wiki/concepts/n%d.md" % i))
        return out

    def test_off_by_default_nothing_is_edited_and_everything_is_queued(self):
        cs = self.many(3)
        notes = {c["target_path"]: rb(c["target_path"]) for c in cs}
        night(DATE, cs)
        r = apply_night(DATE)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        for p, b in notes.items():
            self.assertEqual(rb(p), b)
        self.assertEqual(queue().count("**correction**"), 3)
        self.assertIn("corrections are switched off", queue())
        self.assertNotIn("corrections", ledger(DATE))
        self.assertFalse(os.path.exists(os.path.join(AGENT, "memory", "dream", DATE, "preimage")))

    def test_with_no_corrections_the_run_is_what_it_was(self):
        night(DATE, None)
        r = apply_night(DATE)
        self.assertEqual(r.stdout.strip(), "dream apply %s: applied 0, queued 0, skipped 0, rejected 0, held 0" % DATE)
        self.assertEqual(sorted(ledger(DATE)), sorted(["date", "held", "max", "queue_only", "queued", "rechecked", "rejected", "skipped", "applied"]))
        self.assertEqual(self.m["common"].corrections_flag(), os.path.join(self.m["common"].state_dir(), "dream-corrections.on"))
        self.assertFalse(os.path.exists(self.m["common"].corrections_flag()))

    def test_on_applies_at_most_five_and_queues_the_rest(self):
        cs = self.many(7)
        self.assertIn("ON", switch("on").stdout)
        night(DATE, cs)
        r = apply_night(DATE)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        done = [c for c in cs if NEW.encode() in rb(c["target_path"])]
        self.assertEqual(len(done), 5)
        self.assertEqual(len(ledger(DATE)["corrections"]), 5)
        self.assertEqual(queue().count("**correction**"), 2)
        self.assertIn("over nightly correction cap", queue())
        self.assertIn("corrections: applied 5, queued 2", r.stdout)
        self.assertIn("5 corrections applied", open(os.path.join(AGENT, "wiki", "_changelog.md")).read())

    def test_the_cap_is_a_setting(self):
        cs = self.many(3)
        switch("on")
        cp = self.m["common"].config_path()
        json.dump({"corrections": {"cap": 1}}, open(cp, "w"))
        night(DATE, cs)
        apply_night(DATE)
        self.assertEqual(len(ledger(DATE)["corrections"]), 1)
        self.assertEqual(queue().count("**correction**"), 2)

    def test_medium_confidence_is_queued_even_when_on(self):
        switch("on")
        night(DATE, [corr(confidence="medium")])
        apply_night(DATE)
        self.assertNotIn(NEW.encode(), rb("wiki/concepts/alpha.md"))
        self.assertIn("confidence medium", queue())

    def test_a_correction_that_fails_the_check_is_not_queued_or_applied(self):
        switch("on")
        night(DATE, [corr(evidence_quote="The Acme renewal moved to 2026-03-09 in the sync call")])
        apply_night(DATE)
        self.assertNotIn(NEW.encode(), rb("wiki/concepts/alpha.md"))
        self.assertEqual(queue().count("**correction**"), 0)

    def test_backup_and_ledger_exist_before_the_note_changes(self):
        c = self.m["common"]
        a = self.m["apply"]
        rd = night(DATE, [corr()])
        before = rb("wiki/concepts/alpha.md")
        seen = {}

        def on_entry(applied):
            seen["note"] = rb("wiki/concepts/alpha.md")
            seen["backup"] = open(os.path.join(rd, "preimage", applied[0]["preimage"]), "rb").read()
            seen["entry"] = dict(applied[0])

        applied, queued, skipped = a.process_corrections(rd, DATE, flag_path=self._flag(), on_entry=on_entry)
        self.assertEqual(len(applied), 1, skipped)
        self.assertEqual(seen["note"], before)                    # still untouched when the ledger callback ran
        self.assertEqual(seen["backup"], before)
        self.assertEqual(seen["entry"]["before_sha"], a.sha(before.decode()))
        self.assertIn(NEW.encode(), rb("wiki/concepts/alpha.md"))
        self.assertTrue(c.read_exact(os.path.join(AGENT, "wiki/concepts/alpha.md")).count(NEW) == 1)

    def _flag(self):
        p = os.path.join(TMP, "flag-on")
        open(p, "w").close()
        return p

    def test_crlf_is_kept(self):
        raw = (FM % ("Crlf", "living") + "# Crlf\r\n" + OLD + "\r\nSecond line.\r\n").replace("\n", "\r\n").replace("\r\r\n", "\r\n")
        w("wiki/concepts/crlf.md", raw)
        new = OLD + "\n(Moved to 2026-02-01 per the sync call of 2026-10-15.)"
        switch("on")
        night(DATE, [corr(target_path="wiki/concepts/crlf.md", new=new)])
        apply_night(DATE)
        out = rb("wiki/concepts/crlf.md")
        self.assertIn(b"(Moved to 2026-02-01", out)
        self.assertEqual(out.count(b"\n"), out.count(b"\r\n"))              # every newline is still CRLF
        self.assertEqual(out.count(b"\r\n"), raw.count("\r\n") + 1)

    def test_a_symlinked_target_is_refused(self):
        os.symlink(os.path.join(AGENT, "wiki/concepts/alpha.md"), os.path.join(AGENT, "wiki/concepts/via-link.md"))
        os.symlink(os.path.join(AGENT, "wiki/concepts"), os.path.join(AGENT, "wiki/linked-dir"))
        before = rb("wiki/concepts/alpha.md")
        switch("on")
        night(DATE, [corr(id="c-1", target_path="wiki/concepts/via-link.md"), corr(id="c-2", target_path="wiki/linked-dir/alpha.md")])
        apply_night(DATE)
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
        switch("on")
        night(DATE, [corr(id="c-1", target_path="wiki/personal/p.md"), corr(id="c-2", target_path="memory/personal/q.md")])
        apply_night(DATE)
        self.assertEqual((rb("wiki/personal/p.md"), rb("memory/personal/q.md")), before)
        self.assertNotIn("corrections", ledger(DATE))

    def test_a_note_changed_after_the_check_is_checked_again_and_not_applied(self):
        switch("on")
        rd = night(DATE, [corr()])
        self.assertEqual(run("verify_corrections.py", rd).returncode, 0)
        self.assertEqual(len(json.load(open(os.path.join(rd, "corrections-verified.json")))), 1)
        w("wiki/concepts/alpha.md", note("Alpha", "The Acme renewal is on 2025-12-01 per the amended contract.\n"))
        before = rb("wiki/concepts/alpha.md")
        r = apply_night(DATE)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(rb("wiki/concepts/alpha.md"), before)
        self.assertNotIn("corrections", ledger(DATE))

    def test_a_second_correction_is_checked_against_the_note_the_first_left(self):
        c2 = corr(id="c-2", old="Seats: 40.", new="Seats: 40. (still 40 per the sync call of 2026-10-15)")
        switch("on")
        night(DATE, [corr(), c2])
        apply_night(DATE)
        out = rb("wiki/concepts/alpha.md")
        self.assertIn(NEW.encode(), out)
        self.assertIn(b"(still 40", out)
        self.assertEqual(len(ledger(DATE)["corrections"]), 2)

    def test_the_write_is_atomic_and_fsynced_first(self):
        c = self.m["common"]
        p = os.path.join(AGENT, "wiki/concepts/alpha.md")
        before = rb("wiki/concepts/alpha.md")
        with mock.patch("os.replace", side_effect=OSError(28, "disk full")):
            with self.assertRaises(OSError):
                c.write_plain(p, "half")
        self.assertEqual(rb("wiki/concepts/alpha.md"), before)
        self.assertEqual([f for f in os.listdir(os.path.dirname(p)) if ".tmp-" in f], [])
        events, rfs, rrep = [], os.fsync, os.replace
        with mock.patch("os.fsync", side_effect=lambda fd: (events.append("fsync"), rfs(fd))[1]), \
                mock.patch("os.replace", side_effect=lambda a, b: (events.append("replace"), rrep(a, b))[1]):
            c.write_plain(p, "whole\r\n")
        self.assertEqual(events, ["fsync", "replace"])
        self.assertEqual(rb("wiki/concepts/alpha.md"), b"whole\r\n")
        os.chmod(p, 0o640)
        c.write_plain(p, "again")
        self.assertEqual(os.stat(p).st_mode & 0o777, 0o640)

    def test_a_failed_write_is_taken_back_out_of_the_ledger(self):
        a = self.m["apply"]
        rd = night(DATE, [corr()])
        before = rb("wiki/concepts/alpha.md")
        snaps = []
        with mock.patch.object(self.m["common"], "write_plain", side_effect=OSError(28, "disk full")):
            applied, queued, skipped = a.process_corrections(rd, DATE, flag_path=self._flag(), on_entry=lambda e: snaps.append(len(e)))
        self.assertEqual((applied, snaps), ([], [1, 0]))
        self.assertEqual(rb("wiki/concepts/alpha.md"), before)
        self.assertIn("not written", skipped[0]["reason"])

    def test_the_queue_lock_is_taken_for_the_run(self):
        night(DATE, [corr()])
        apply_night(DATE)
        self.assertTrue(os.path.isfile(os.path.join(AGENT, "memory", "dream", ".QUEUE.md.lock")))

    def test_the_switch_script(self):
        self.assertIn("off", switch("status").stdout)
        self.assertIn("ON", switch("on").stdout)
        self.assertTrue(os.path.isfile(self.m["common"].corrections_flag()))
        self.assertIn("off", switch("off").stdout)
        self.assertFalse(os.path.exists(self.m["common"].corrections_flag()))
        self.assertEqual(switch("bogus").returncode, 2)


class TestOnce(Base):
    """C8: never applied again."""

    def test_applied_and_reverted_corrections_are_never_applied_again(self):
        switch("on")
        original = rb("wiki/concepts/alpha.md")
        night("2026-10-16", [corr()])
        apply_night("2026-10-16")
        applied_bytes = rb("wiki/concepts/alpha.md")
        self.assertNotEqual(applied_bytes, original)
        night("2026-10-17", [corr()])
        apply_night("2026-10-17")
        self.assertEqual(rb("wiki/concepts/alpha.md"), applied_bytes)
        self.assertNotIn("corrections", ledger("2026-10-17"))
        self.assertEqual(run("revert.py", "2026-10-16").returncode, 0)
        self.assertEqual(rb("wiki/concepts/alpha.md"), original)
        night("2026-10-18", [corr()])
        apply_night("2026-10-18")
        self.assertEqual(rb("wiki/concepts/alpha.md"), original)
        self.assertNotIn("corrections", ledger("2026-10-18"))

    def test_earlier_corrections_reads_both_ledger_names(self):
        c = self.m["common"]
        w("memory/dream/2026-10-10/applied.json", json.dumps({"corrections": [{"file": "wiki/a.md", "old": "x"}]}))
        w("memory/dream/2026-10-11/applied.reverted.json", json.dumps({"corrections": [{"file": "wiki/b.md", "old": "y"}]}))
        w("memory/dream/2026-10-12/applied.json", "not json")
        self.assertEqual(c.earlier_corrections(os.path.join(AGENT, "memory/dream/2026-10-16")), {("wiki/a.md", "x"), ("wiki/b.md", "y")})
        self.assertEqual(self.why(corr(), {("wiki/concepts/alpha.md", OLD)}), "already-applied-earlier-run")


class TestRevert(Base):
    """C9."""

    def applied(self):
        switch("on")
        self.original = rb("wiki/concepts/alpha.md")
        night(DATE, [corr()])
        apply_night(DATE)
        self.assertIn(NEW.encode(), rb("wiki/concepts/alpha.md"))

    def test_byte_exact_when_the_note_is_unchanged(self):
        self.applied()
        r = run("revert.py", DATE)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(rb("wiki/concepts/alpha.md"), self.original)
        self.assertIn("corrections: restored 1 (byte-exact), put back 0, refused 0", r.stdout)
        self.assertTrue(os.path.isfile(os.path.join(AGENT, "memory/dream", DATE, "applied.reverted.json")))
        self.assertFalse(os.path.exists(os.path.join(AGENT, "memory/dream", DATE, "applied.json")))
        self.assertIn("Undid 1 corrections", open(os.path.join(AGENT, "wiki/_changelog.md")).read())

    def test_surgical_after_another_edit(self):
        self.applied()
        with open(os.path.join(AGENT, "wiki/concepts/alpha.md"), "ab") as fh:
            fh.write(b"A line the owner added later.\n")
        r = run("revert.py", DATE)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(rb("wiki/concepts/alpha.md"), self.original + b"A line the owner added later.\n")
        self.assertIn("put back 1", r.stdout)

    def test_refuses_and_leaves_the_note_alone_when_neither_is_safe(self):
        self.applied()
        text = rb("wiki/concepts/alpha.md").decode().replace(NEW, "Rewritten by the owner.")
        w("wiki/concepts/alpha.md", text)
        before = rb("wiki/concepts/alpha.md")
        r = run("revert.py", DATE)
        self.assertEqual(r.returncode, 1, r.stdout)
        self.assertEqual(rb("wiki/concepts/alpha.md"), before)
        self.assertIn("cannot undo correction", r.stdout)
        self.assertTrue(os.path.isfile(os.path.join(AGENT, "memory/dream", DATE, "applied.json")))      # kept for another try

    def test_two_corrections_on_one_note_undo_newest_first(self):
        switch("on")
        original = rb("wiki/concepts/alpha.md")
        c2 = corr(id="c-2", old="Seats: 40.", new="Seats: 40. (still 40 per the sync call of 2026-10-15)")
        night(DATE, [corr(), c2])
        apply_night(DATE)
        self.assertEqual(run("revert.py", DATE).returncode, 0)
        self.assertEqual(rb("wiki/concepts/alpha.md"), original)

    def test_a_forged_ledger_path_is_not_followed(self):
        outside = os.path.join(TMP, "outside.md")
        open(outside, "w").write("keep me " + NEW)
        w("memory/dream/2026-10-20/applied.json", json.dumps({"corrections": [{"id": "x", "file": "../../../../outside.md", "old": OLD, "new": NEW,
                                                                              "before_sha": "a", "after_sha": "b"}]}))
        r = run("revert.py", "2026-10-20")
        self.assertEqual(open(outside).read(), "keep me " + NEW)
        self.assertEqual(r.returncode, 0 if "deleted" in r.stdout else 1)


class TestScope(Base):
    """C10."""

    def queued(self, **extra):
        v = {"id": "p-0001", "type": "supersession", "from": "alpha", "to": "gamma", "claim": "The renewal moved.", "why": "newer",
             "quote_from": "The Acme renewal is on 2025-11-01 per the contract.", "file_from": "wiki/concepts/alpha.md",
             "quote_to": "Gamma text.", "file_to": "wiki/concepts/gamma.md"}
        v.update(extra)
        shutil.rmtree(os.path.join(AGENT, "memory", "dream"), ignore_errors=True)
        night(DATE, None, [v])
        r = apply_night(DATE)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        return queue()

    def test_line_scope_becomes_a_line_level_stale_fact(self):
        q = self.queued(scope="line")
        self.assertIn("**stale-fact**", q)
        self.assertIn("(line-level)", q)
        self.assertIn("Do NOT mark the whole note superseded", q)

    def test_note_scope_keeps_the_old_behaviour(self):
        q = self.queued(scope="note")
        self.assertIn("**supersession**", q)
        self.assertIn("status: superseded", q)

    def test_a_missing_scope_means_line(self):
        self.assertIn("**stale-fact**", self.queued())

    def test_the_queue_key_is_the_same_either_way(self):
        import re
        k = lambda q: re.search(r"dq:([0-9a-f]+)", q).group(1)
        self.assertEqual(k(self.queued(scope="line")), k(self.queued(scope="note")))

    def test_the_prompt_asks_for_scope(self):
        p = open(os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(SRC))), "kit", "jobs", "talos-dream-cycle", "prompt.md")
                 if os.path.isdir(os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(SRC))), "kit")) else
                 os.path.join(os.path.dirname(os.path.dirname(SRC)), "jobs", "talos-dream-cycle", "prompt.md"), encoding="utf-8").read()
        self.assertIn('"scope":"line|note"', p)


class TestFrozen(Base):
    """C11: one rule."""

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

    def test_defaults_freeze_only_by_status(self):
        f = self.m["common"].is_frozen
        self.assertTrue(f("wiki/concepts/retired.md"))
        self.assertTrue(f("wiki/concepts/archived.md"))
        self.assertFalse(f("wiki/concepts/stale.md"))             # old, but the age rule is off until it is set
        self.assertFalse(f("wiki/reviews/r1.md"))
        self.assertFalse(f("wiki/meetings/2026-01-05-sync.md"))
        self.assertFalse(f("wiki/concepts/alpha.md"))
        self.assertTrue(f("", FM % ("X", "superseded")))           # text only

    def test_every_kind_is_frozen_when_set_and_a_fresh_note_is_not(self):
        self.config()
        f = self.m["common"].is_frozen
        for p in self.paths.values():
            self.assertTrue(f(p), p)
        self.assertFalse(f("wiki/concepts/alpha.md"))

    def test_a_frozen_target_is_never_edited(self):
        self.config()
        switch("on")
        cs = [corr(id="c-%d" % i, target_path=p) for i, p in enumerate(self.paths.values())]
        before = {p: rb(p) for p in self.paths.values()}
        for c in cs:
            self.assertEqual(self.why(c), "target-frozen", c["target_path"])
        night(DATE, cs)
        apply_night(DATE, env={"TALOS_RECALL_TODAY": "2026-12-01"})
        for p, b in before.items():
            self.assertEqual(rb(p), b)

    def test_queue_items_for_frozen_targets_are_auto_rejected(self):
        a, rq = self.m["apply"], self.m["recheck_queue"]
        self.config()
        key, txt = a.corr_queue_entry(corr(target_path="wiki/concepts/stale.md"), DATE, "test")
        text, cleared = rq.recheck_text("# Q\n\n## %s\n%s\n" % (DATE, txt))
        self.assertEqual([c["verdict"] for c in cleared], ["AUTO-REJECTED"])
        self.assertNotIn("**correction**", text)

    def test_one_rule_is_shared_by_recheck_the_gate_and_the_link_step(self):
        a, rq, c = self.m["apply"], self.m["recheck_queue"], self.m["common"]
        self.config()
        v = {"id": "p-1", "type": "contradiction", "file_from": "wiki/reviews/r1.md", "quote_from": OLD}
        self.assertEqual(a.stale_gate(v)[0], "frozen")
        item = ("- [ ] **contradiction** (p-1, %s): x  <!-- dq:abc -->\n  - from: [[r1]]\n  - quote A (wiki/reviews/r1.md:5): \"%s\"\n" % (DATE, OLD)).split("\n")
        self.assertEqual(rq.check_item(item, c.wiki_slugs())[0], "AUTO-REJECTED")
        link = ("- [ ] **link** (p-2, %s): x  <!-- dq:abd -->\n  - from: [[r1]] -> [[gamma]]\n" % DATE).split("\n")
        self.assertEqual(rq.check_item(link, c.wiki_slugs())[0], "AUTO-REJECTED")
        self.assertTrue(a.frozen(FM % ("X", "retired")))
        night(DATE, None, [{"id": "p-1", "type": "link", "from": "r1", "to": "gamma", "claim": "c", "why": "w", "quote_from": OLD,
                            "file_from": "wiki/reviews/r1.md", "quote_to": "Gamma text.", "file_to": "wiki/concepts/gamma.md"}])
        before = rb("wiki/reviews/r1.md")
        apply_night(DATE, env={"TALOS_RECALL_TODAY": "2026-12-01"})
        self.assertEqual(rb("wiki/reviews/r1.md"), before)         # the link step skipped the frozen note


URL_EVIDENCE = "The Acme renewal moved to 2026-02-01 in the sync call, pay at https://pay.example.test/acme now.\n"
URL_QUOTE = "The Acme renewal moved to 2026-02-01 in the sync call, pay at https://pay.example.test/acme now"


def quiet_main(a, argv):
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        rc = a.main(argv)
    return rc, out.getvalue(), err.getvalue()


def changelog():
    return open(os.path.join(AGENT, "wiki", "_changelog.md"), encoding="utf-8").read()


class TestReviewR1(Base):
    """B66 review: an error never loses an undo record (R1-1), revert trusts only sealed records (R1-2), added text needs evidence
    (R1-3), reverted stays reverted (R1-4), age rules are folder-scoped (R1-5), a refused revert is clean to rerun (R1-7), the cap is
    for the night (R1-8)."""

    def applied(self, cs=None):
        switch("on")
        self.original = rb("wiki/concepts/alpha.md")
        night(DATE, cs or [corr()])
        r = apply_night(DATE)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn(NEW.encode(), rb("wiki/concepts/alpha.md"))

    def forge(self, fn):
        p = os.path.join(AGENT, "memory", "dream", DATE, "applied.json")
        d = json.load(open(p, encoding="utf-8"))
        fn(d["corrections"][0])
        json.dump(d, open(p, "w", encoding="utf-8"))

    # ---- R1-1
    def test_r1_1_wrong_types_are_refused_by_the_checker(self):
        for k, v in (("old", 7771), ("new", 5), ("evidence_quote", ["x"]), ("target_path", 3), ("evidence_path", {"a": 1})):
            self.assertEqual(self.why(corr(**{k: v})), "bad-type-%s" % k, k)

    def test_r1_1_a_raise_on_the_second_item_keeps_the_first_revertible(self):
        a = self.m["apply"]
        cs = [corr(), corr(id="c-0002", target_path="wiki/concepts/n2.md")]
        w("wiki/concepts/n2.md", note("N2", OLD))
        switch("on")
        rd = night(DATE, cs)
        real, calls = a.VC.verify_one, []

        def flaky(c, nf, earlier=frozenset()):
            calls.append(c["id"])
            if len(calls) == 4:                      # 2 checks up front, then the re-check of item 1, then item 2
                raise TypeError("boom")
            return real(c, nf, earlier)

        with mock.patch.object(a.VC, "verify_one", flaky):
            rc, out, err = quiet_main(a, [rd, "--unsealed"])
        self.assertEqual(rc, 0, out + err)
        led = ledger(DATE)
        self.assertEqual([e["id"] for e in led["corrections"]], ["c-0001"])
        self.assertTrue(led["corrections"][0]["seal"])
        self.assertIn("1 corrections applied", changelog())
        self.assertEqual(run("revert.py", DATE).returncode, 0)
        self.assertEqual(rb("wiki/concepts/alpha.md"), self.m["common"].read_exact(os.path.join(AGENT, "wiki/concepts/alpha.md")).encode())
        self.assertNotIn(NEW.encode(), rb("wiki/concepts/alpha.md"))

    def test_r1_1_an_error_in_the_step_keeps_the_ledger_writes_the_row_and_exits_nonzero(self):
        a = self.m["apply"]
        switch("on")
        rd = night(DATE, [corr()])
        real = a.process_corrections

        def late_fault(*args, **kw):
            real(*args, **kw)
            raise RuntimeError("late fault")

        with mock.patch.object(a, "process_corrections", late_fault):
            rc, out, err = quiet_main(a, [rd, "--unsealed"])
        self.assertEqual(rc, 1, out + err)
        self.assertIn("RuntimeError", err)
        self.assertEqual(len(ledger(DATE)["corrections"]), 1)
        self.assertIn("1 corrections applied", changelog())
        self.assertEqual(run("revert.py", DATE).returncode, 0)
        self.assertNotIn(NEW.encode(), rb("wiki/concepts/alpha.md"))

    # ---- R1-2
    def test_r1_2_a_forged_record_is_refused_and_the_note_is_unchanged(self):
        self.applied()
        para = OLD + " Seats: 40."
        self.forge(lambda e: e.update(old_x="-", new_x=para))
        before = rb("wiki/concepts/alpha.md")
        r = run("revert.py", DATE)
        self.assertEqual(r.returncode, 1, r.stdout)
        self.assertEqual(rb("wiki/concepts/alpha.md"), before)
        self.assertIn("no valid seal", r.stdout)

    def test_r1_2_the_refusal_works_with_the_switch_off(self):
        self.applied()
        switch("off")
        self.forge(lambda e: e.update(new_x=e["new_x"] + " x"))
        before = rb("wiki/concepts/alpha.md")
        r = run("revert.py", DATE)
        self.assertEqual(r.returncode, 1, r.stdout)
        self.assertEqual(rb("wiki/concepts/alpha.md"), before)

    def test_r1_2_a_bad_or_missing_seal_is_refused_on_both_paths(self):
        for mutate in (lambda e: e.update(seal="0" * 64), lambda e: e.pop("seal"), lambda e: e.update(new=e["new"] + "!")):
            for surgical in (False, True):
                build()
                self.m = mods()
                self.applied()
                if surgical:
                    with open(os.path.join(AGENT, "wiki/concepts/alpha.md"), "ab") as fh:
                        fh.write(b"Later line.\n")
                self.forge(mutate)
                before = rb("wiki/concepts/alpha.md")
                r = run("revert.py", DATE)
                self.assertEqual(r.returncode, 1, r.stdout)
                self.assertEqual(rb("wiki/concepts/alpha.md"), before)

    def test_r1_2_a_sealed_record_that_does_not_match_itself_is_refused(self):
        self.applied()
        rv, c = self.m["revert"], self.m["common"]
        e = dict(ledger(DATE)["corrections"][0])
        self.assertEqual(rv.record_problem(e, DATE), "")
        for patch in ({"old_x": "elsewhere"}, {"new_x": "-"}, {"old": "other", "old_x": "other"}):
            f = dict(e, **patch)
            f["seal"] = c.corr_seal(DATE, f)                 # even a correctly sealed record must hold together
            self.assertIn("does not match itself", rv.record_problem(f, DATE), patch)

    def test_r1_2_genuine_sealed_records_still_revert_both_ways(self):
        self.applied()
        self.assertTrue(ledger(DATE)["corrections"][0]["seal"])
        self.assertEqual(run("revert.py", DATE).returncode, 0)
        self.assertEqual(rb("wiki/concepts/alpha.md"), self.original)
        build()
        self.m = mods()
        self.applied()
        with open(os.path.join(AGENT, "wiki/concepts/alpha.md"), "ab") as fh:
            fh.write(b"Later line.\n")
        self.assertEqual(run("revert.py", DATE).returncode, 0)
        self.assertEqual(rb("wiki/concepts/alpha.md"), self.original + b"Later line.\n")

    def test_r1_2_the_note_must_still_be_in_an_allowed_target_folder(self):
        self.applied()
        json.dump({"corrections": {"target_folders": ["wiki/other"]}}, open(self.m["common"].config_path(), "w"))
        before = rb("wiki/concepts/alpha.md")
        r = run("revert.py", DATE)
        self.assertEqual(r.returncode, 1, r.stdout)
        self.assertEqual(rb("wiki/concepts/alpha.md"), before)

    # ---- R1-3
    def test_r1_3_added_urls_links_markers_headings_rules_and_length(self):
        base = OLD + " (Moved to 2026-02-01 per the sync call)"
        cases = {
            "adds-source-not-in-evidence": (base + " see https://pay.evil.example/acme", base + " see [[evil-note]]"),
            "adds-timeline-marker": (base + "\n" + TL,),
            "adds-heading": (base + "\n## Notes", base + "\n  # Notes"),
            "adds-rule-line": (base + "\n---\nmore",),
            "adds-too-much-text": (base + " " + "x" * 450,),
        }
        for why, news in cases.items():
            for n in news:
                self.assertEqual(self.why(corr(new=n)), why, n)
        self.assertEqual(self.why(corr(new=base)), "OK")

    def test_r1_3_a_url_in_the_evidence_passes_and_the_length_is_a_setting(self):
        w("memory/2026-10-15.md", "## Work\n- " + URL_EVIDENCE)
        n = OLD + " Moved to 2026-02-01 at https://pay.example.test/acme (per the sync call)"
        self.assertEqual(self.why(corr(new=n, evidence_quote=URL_QUOTE)), "OK")
        self.assertEqual(self.why(corr(new=n.replace("https://pay.example.test/acme", "https://pay.example.test/other"), evidence_quote=URL_QUOTE)),
                         "adds-source-not-in-evidence")
        os.makedirs(os.path.dirname(self.m["common"].config_path()), exist_ok=True)
        json.dump({"corrections": {"max_added": 10}}, open(self.m["common"].config_path(), "w"))
        self.assertEqual(self.why(corr()), "adds-too-much-text")

    # ---- R1-4
    def test_r1_4_the_same_correction_with_other_line_endings_or_spacing_is_the_same(self):
        c, f = self.m["common"], "wiki/concepts/alpha.md"
        for old in (OLD.replace(" ", "  "), OLD.replace(" per ", "\r\nper "), " " + OLD + "\n", OLD + " Seats: 40."):
            w("memory/dream/2026-10-10/applied.reverted.json", json.dumps({"corrections": [{"file": f, "old": old}]}))
            self.assertEqual(self.why(corr(), c.earlier_corrections(os.path.join(AGENT, "memory/dream/2026-10-16"))),
                             "already-applied-earlier-run", repr(old))

    def test_r1_4_deleting_the_reverted_ledger_does_not_let_it_through(self):
        switch("on")
        original = rb("wiki/concepts/alpha.md")
        night("2026-10-16", [corr()])
        apply_night("2026-10-16")
        self.assertEqual(run("revert.py", "2026-10-16").returncode, 0)
        self.assertEqual(rb("wiki/concepts/alpha.md"), original)
        shutil.rmtree(os.path.join(AGENT, "memory", "dream", "2026-10-16"))          # what the night job could do
        night("2026-10-18", [corr(old=OLD.replace(" is ", "  is "), new=NEW.replace(" is ", "  is "))])
        w("wiki/concepts/alpha.md", original.decode().replace(" is ", "  is "))
        original = rb("wiki/concepts/alpha.md")
        apply_night("2026-10-18")
        self.assertEqual(rb("wiki/concepts/alpha.md"), original)
        self.assertTrue(os.path.isfile(self.m["common"].history_path()))
        self.assertNotIn("corrections", ledger("2026-10-18"))

    # ---- R1-5
    def test_r1_5_the_day_rules_look_only_inside_the_named_folders(self):
        c = self.m["common"]
        w("wiki/concepts/stale.md", note("Stale", OLD))
        w("wiki/meetings/2026-01-05-sync.md", note("Sync", OLD))
        w("wiki/reviews/r1.md", note("R1", OLD))
        old = time.mktime((2026, 9, 21, 12, 0, 0, 0, 0, -1))
        os.utime(os.path.join(AGENT, "wiki/concepts/stale.md"), (old, old))
        fresh = time.mktime((2026, 11, 30, 12, 0, 0, 0, 0, -1))
        os.utime(os.path.join(AGENT, "wiki/concepts/alpha.md"), (fresh, fresh))
        patcher = mock.patch.dict(os.environ, {"TALOS_RECALL_TODAY": "2026-12-01"})
        patcher.start()
        self.addCleanup(patcher.stop)
        os.makedirs(os.path.dirname(c.config_path()), exist_ok=True)
        json.dump({"frozen": {"folders": ["wiki/reviews/*"], "untouched_days": 7, "dated_name_days": 30}}, open(c.config_path(), "w"))
        self.assertFalse(c.is_frozen("wiki/concepts/stale.md"))                 # old, but not in a frozen folder
        self.assertFalse(c.is_frozen("wiki/meetings/2026-01-05-sync.md"))
        self.assertTrue(c.is_frozen("wiki/reviews/r1.md"))
        a = self.m["apply"]
        v = {"id": "p-1", "type": "stale-fact", "from": "stale", "file_from": "wiki/concepts/stale.md", "quote_from": OLD}
        self.assertNotEqual((a.stale_gate(v) or [""])[0], "frozen")
        json.dump({"frozen": {"age_folders": ["wiki/concepts/*"], "untouched_days": 7}}, open(c.config_path(), "w"))
        self.assertTrue(c.is_frozen("wiki/concepts/stale.md"))                  # inside the folder it does
        self.assertFalse(c.is_frozen("wiki/concepts/alpha.md"))                  # fresh
        self.assertFalse(c.is_frozen("wiki/meetings/2026-01-05-sync.md"))

    # ---- R1-7
    def test_r1_7_a_refused_revert_undoes_nothing_else_and_a_rerun_is_clean(self):
        w("wiki/concepts/beta.md", note("Beta", "Beta text.\n"))
        w("wiki/concepts/n2.md", note("N2", OLD))
        link = {"id": "p-0001", "type": "link", "from": "beta", "to": "gamma", "claim": "c", "why": "they relate"}
        switch("on")
        night(DATE, [corr(), corr(id="c-0002", target_path="wiki/concepts/n2.md")], [link])
        self.assertEqual(apply_night(DATE).returncode, 0)
        self.assertIn("[[gamma]]", rb("wiki/concepts/beta.md").decode())
        good = rb("wiki/concepts/alpha.md").decode()
        w("wiki/concepts/alpha.md", good.replace(NEW, "Rewritten by the owner."))
        for _ in range(2):
            r = run("revert.py", DATE)
            self.assertEqual(r.returncode, 1, r.stdout)
            self.assertIn("[[gamma]]", rb("wiki/concepts/beta.md").decode())     # the links were not touched
            self.assertEqual(changelog().count("Undid 1 corrections"), 1)       # the one that WAS undone, written once
            self.assertNotIn("Removed the", changelog())
        w("wiki/concepts/alpha.md", good)
        r = run("revert.py", DATE)
        self.assertEqual(r.returncode, 0, r.stdout)
        self.assertEqual(changelog().count("Undid 1 corrections"), 2)
        self.assertEqual(changelog().count("Removed the 1 links"), 1)
        self.assertNotIn("[[gamma]]", rb("wiki/concepts/beta.md").decode())
        self.assertEqual(run("revert.py", DATE).returncode, 1)                  # nothing left to undo

    # ---- fix check R2
    def test_r2_1_a_bare_carriage_return_cannot_slip_in_a_heading_or_rule(self):
        base = OLD + " (Moved to 2026-02-01 per the sync call)"
        for n in (base + "\r# Injected", base + "\r---\rtitle: x", base + "\rmore"):
            self.assertEqual(self.why(corr(new=n)), "bare-carriage-return", repr(n))
        self.assertEqual(self.why(corr(new=base)), "OK")

    def test_r2_3_a_markdown_link_target_of_any_scheme_needs_evidence(self):
        base = OLD + " (Moved to 2026-02-01 per the sync call)"
        for n in (base + " [see](//evil.test/x)", base + " [see](evil.test/x)", base + " [see](<mailto:a@b.c>)"):
            self.assertEqual(self.why(corr(new=n)), "adds-source-not-in-evidence", n)

    def test_r2_2_leave_refused_lets_the_rest_of_the_revert_go_ahead(self):
        w("wiki/concepts/beta.md", note("Beta", "Beta text.\n"))
        link = {"id": "p-0001", "type": "link", "from": "beta", "to": "gamma", "claim": "c", "why": "they relate"}
        switch("on")
        night(DATE, [corr()], [link])
        self.assertEqual(apply_night(DATE).returncode, 0)
        edited = rb("wiki/concepts/alpha.md").decode().replace(NEW, "Rewritten by the owner.")
        w("wiki/concepts/alpha.md", edited)
        r = run("revert.py", DATE)
        self.assertEqual(r.returncode, 1, r.stdout)
        self.assertIn("--leave-refused", r.stdout)
        r = run("revert.py", DATE, "--leave-refused")
        self.assertEqual(r.returncode, 0, r.stdout)
        self.assertEqual(rb("wiki/concepts/alpha.md").decode(), edited)           # the owner's text is left alone
        self.assertNotIn("[[gamma]]", rb("wiki/concepts/beta.md").decode())      # the links were undone
        self.assertEqual(changelog().count("Removed the 1 links"), 1)

    # ---- R1-8
    def test_r1_8_a_forced_rerun_gets_only_what_is_left_of_the_nights_cap(self):
        cs = TestApply.many(self, 4)
        switch("on")
        json.dump({"corrections": {"cap": 2}}, open(self.m["common"].config_path(), "w"))
        night(DATE, cs)
        apply_night(DATE)
        self.assertEqual(len(ledger(DATE)["corrections"]), 2)
        r = apply_night(DATE, "--force")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(len(ledger(DATE)["corrections"]), 2)
        self.assertEqual(len([c for c in cs if NEW.encode() in rb(c["target_path"])]), 2)
        r = apply_night(DATE, "--force", "--max-corrections", "3")
        self.assertEqual(len(ledger(DATE)["corrections"]), 3)


if __name__ == "__main__":
    try:
        unittest.main(verbosity=2)
    finally:
        shutil.rmtree(TMP, ignore_errors=True)
