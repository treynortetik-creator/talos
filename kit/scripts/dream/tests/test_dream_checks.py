#!/usr/bin/env python3
"""Dream-cycle checks that run with no model: gap verdicts (digest), the stale-note list (collect), the queue recheck and
the queue-time stale gate (apply). Same fake-agent setup as test_dream.py; fake names only. Every date is fixed: a note
that is "stale" or "fresh" is so against an explicit today, never the real clock.

  python3 scripts/dream/tests/test_dream_checks.py        (bash scripts/test-dream.sh runs it too)
"""
import contextlib
import fcntl
import hashlib
import importlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import test_dream as T  # noqa: E402  (its module setup makes the temp dirs; its cases are not re-run from here)

KIT_SCRIPTS = os.path.dirname(T.SRC)
TODAY_FIXED = "2026-10-16"
RUN = "memory/dream/" + T.FIXED
QUOTE = "Acme renewal is on 2025-11-01"


def fm(extra=""):
    return "---\ntitle: X\ntype: concept\nstatus: living\n%s---\n" % extra


def load(name):
    for m in ("common", "verify_quotes", "apply", "digest", "stale_check", "recheck_queue", "collect"):
        sys.modules.pop(m, None)
    sys.path.insert(0, T.DREAM_SCRIPTS)
    try:
        return importlib.import_module(name)
    finally:
        sys.path.remove(T.DREAM_SCRIPTS)


def wiki_hashes():
    out = {}
    for root, _, files in os.walk(os.path.join(T.AGENT, "wiki")):
        for f in files:
            p = os.path.join(root, f)
            out[p] = hashlib.sha1(open(p, "rb").read()).hexdigest()
    return out


def agent():
    T.build_agent()
    shutil.copy(os.path.join(KIT_SCRIPTS, "wiki-lint.py"), os.path.join(T.AGENT, "scripts", "wiki-lint.py"))


class TestGapVerdicts(unittest.TestCase):
    def setUp(self):
        agent()
        self.run_dir = os.path.join(T.AGENT, RUN)
        os.makedirs(self.run_dir)
        T.w("wiki/concepts/orrery.md", fm() + "# Orrery\nThe orrery budget is approved for the spring quarter.\n")
        T.w("wiki/personal/diary.md", fm() + "# Diary\nThe private diary mentions the spring quarter budget.\n")
        T.w(RUN + "/gaps.json", json.dumps({"date": T.FIXED, "handed": ["g1", "g2", "g3"],
                                            "searches": [{"id": "g1", "query": "orrery budget"}, {"id": "g2", "query": "lunar tide table"},
                                                         {"id": "g3", "query": "diary budget"}]}))

    def verdicts(self, gaps):
        D = load("digest")
        return D.gap_verdicts(self.run_dir, {"judgements": [], "gaps": gaps})

    def test_exists_with_a_quote_that_is_not_in_the_note_is_downgraded(self):
        ex, miss, unc = self.verdicts([{"id": "g1", "verdict": "exists", "note": "wiki/concepts/orrery.md",
                                        "quote": "The orrery budget was cancelled entirely last year"}])
        self.assertEqual((ex, miss, unc), ([], [], ["orrery budget"]))

    def test_exists_with_a_real_quote_is_kept(self):
        ex, miss, unc = self.verdicts([{"id": "g1", "verdict": "exists", "note": "wiki/concepts/orrery.md",
                                        "quote": "The orrery budget is  approved\nfor the spring quarter."}])
        self.assertEqual((ex, miss, unc), (["orrery budget"], [], []))

    def test_a_short_quote_does_not_count(self):
        self.assertEqual(self.verdicts([{"id": "g1", "verdict": "exists", "note": "wiki/concepts/orrery.md", "quote": "orrery"}])[0], [])

    def test_a_personal_note_is_never_quoted(self):
        for note in ("wiki/personal/diary.md", "wiki/Personal/diary.md", "wiki/../memory/personal/x.md", "../outside.md"):
            ex, _, unc = self.verdicts([{"id": "g3", "verdict": "exists", "note": note,
                                         "quote": "The private diary mentions the spring quarter budget."}])
            self.assertEqual((ex, unc), ([], ["diary budget"]), note)

    def test_missing_and_unclear_and_unknown_ids(self):
        ex, miss, unc = self.verdicts([{"id": "g2", "verdict": "missing"}, {"id": "g1", "verdict": "maybe"}, {"id": "zz", "verdict": "missing"}])
        self.assertEqual((ex, miss, unc), ([], ["lunar tide table"], ["orrery budget"]))

    def test_bad_model_output_degrades_one_item_not_the_digest(self):
        good = {"id": "g2", "verdict": "missing"}
        real = {"id": "g1", "verdict": "exists", "note": "wiki/concepts/orrery.md",
                "quote": "The orrery budget is approved for the spring quarter."}
        D = load("digest")
        for label, gaps in (("null", None), ("string", "x"), ("number", 7), ("object", {"id": "g2"})):
            self.assertEqual(D.gap_verdicts(self.run_dir, {"gaps": gaps}), ([], [], []), label)
        bad_items = ({"id": "g1", "verdict": "exists", "note": "wiki/concepts/orrery.md", "quote": 123},
                     {"id": ["g1"], "verdict": "missing"}, {"id": {"a": 1}, "verdict": "missing"}, "not a dict", 5, None, ["g1"],
                     {"id": "g1", "verdict": "exists", "note": 99, "quote": None}, {"id": "g1", "verdict": ["exists"]})
        for bad in bad_items:
            ex, miss, unc = self.verdicts([bad, good, real])
            self.assertEqual((miss, ex), (["lunar tide table"], ["orrery budget"]), repr(bad))
        # and the whole digest is still built when the model wrote nonsense
        T.w(RUN + "/collect.json", json.dumps({"note_count": 3}))
        T.w(RUN + "/judged.json", json.dumps({"judgements": [], "gaps": [{"id": ["g1"], "verdict": "missing"}, 7, good,
                                                                         {"id": "g1", "verdict": "exists", "quote": 123}]}))
        r = T.run("digest.py", T.FIXED)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("1 gap nothing on file (lunar tide table)", r.stdout)
        T.w(RUN + "/judged.json", json.dumps({"judgements": [], "gaps": None}))
        r = T.run("digest.py", T.FIXED)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("quiet night", r.stdout)

    def test_digest_line_names_the_verdicts(self):
        T.w(RUN + "/collect.json", json.dumps({"note_count": 3}))
        T.w(RUN + "/judged.json", json.dumps({"judgements": [], "gaps": [
            {"id": "g1", "verdict": "exists", "note": "wiki/concepts/orrery.md", "quote": "The orrery budget is approved for the spring quarter."},
            {"id": "g2", "verdict": "missing"},
            {"id": "g3", "verdict": "exists", "note": "wiki/concepts/orrery.md", "quote": "this sentence is nowhere in the note"}]}))
        line = T.run("digest.py", T.FIXED).stdout.strip()
        self.assertIn("1 weak search already answered by a note (orrery budget)", line)
        self.assertIn("1 gap nothing on file (lunar tide table)", line)
        self.assertIn("1 weak search left open (diary budget)", line)

    def test_collect_keeps_the_query_of_every_lead_it_hands_out(self):
        T.w("scripts/gap_log.py", "def off():\n    return False\n"
            "def leads(days, seen=(), drop=lambda s: False):\n"
            "    return [], [{'id': 'g9', 'ids': ['g9', 'g8'], 'query': 'orrery budget', 'count': 2, 'confidence': None, 'top': ''}]\n")
        r = T.run("collect.py", "--no-recall", "--date", T.FIXED)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        g = T.jl(RUN + "/gaps.json")
        self.assertEqual(g["handed"], ["g9", "g8"])
        self.assertEqual(g["searches"], [{"id": "g9", "query": "orrery budget"}])


class TestStaleList(unittest.TestCase):
    def setUp(self):
        agent()
        T.w("wiki/concepts/old-fact.md", fm("stale_after: 2026-09-01\nverified: 2026-03-04\n") + "# Old fact\nbody\n")
        T.w("wiki/concepts/no-verified.md", fm("stale_after: 2026-10-01\n") + "# No verified\nbody\n")
        T.w("wiki/concepts/due-today.md", fm("stale_after: 2026-10-16\n") + "# Due today\nbody\n")
        T.w("wiki/concepts/fresh.md", fm("stale_after: 2026-12-31\n") + "# Fresh\nbody\n")
        T.w("wiki/concepts/bad-date.md", fm("stale_after: next-week\n") + "# Bad\nbody\n")
        T.w("wiki/concepts/a-stub.md", "---\ntitle: S\ntype: concept\nstatus: stub\nstale_after: 2026-01-01\n---\nstub\n")
        T.w("wiki/personal/private.md", fm("stale_after: 2026-01-01\n") + "# Private\nbody\n")
        T.w("wiki/examples/shipped.md", fm("stale_after: 2026-01-01\n") + "# Shipped example\nbody\n")
        T.w("wiki/concepts/_hidden.md", fm("stale_after: 2026-01-01\n") + "# Hidden\nbody\n")

    def listing(self):
        S = load("stale_check")
        import datetime
        return {r["slug"]: r for r in S.stale_notes(datetime.date(2026, 10, 16))}

    def test_lists_only_notes_past_their_date_with_the_verified_date_when_present(self):
        got = self.listing()
        self.assertEqual(sorted(got), ["no-verified", "old-fact"])
        self.assertEqual((got["old-fact"]["verified"], got["old-fact"]["days_over"], got["old-fact"]["stale_after"]), ("2026-03-04", 45, "2026-09-01"))
        self.assertIsNone(got["no-verified"]["verified"])
        self.assertEqual(got["no-verified"]["path"], "wiki/concepts/no-verified.md")

    def test_a_private_or_example_or_bookkeeping_note_is_never_listed_or_read(self):
        text = json.dumps(self.listing())
        for bad in ("private", "shipped", "_hidden", "a-stub"):
            self.assertNotIn(bad, text)

    def test_the_lint_rules_come_from_the_release_not_the_data_folder(self):
        rel = os.path.join(T.TMP, "release")
        shutil.rmtree(rel, ignore_errors=True)
        os.makedirs(os.path.join(rel, ".claude-plugin"))
        T.w(".claude-plugin/plugin.json", "{}", base=rel)
        os.makedirs(os.path.join(rel, "scripts"))
        os.makedirs(os.path.join(rel, "hooks"))
        shutil.copy(os.path.join(KIT_SCRIPTS, "..", "hooks", "_talos_noteprivacy.py"), os.path.join(rel, "hooks", "_talos_noteprivacy.py"))
        for f in ("_agent_root.py", "_talos_layout.py", "_notepriv.py", "wiki-lint.py"):
            if os.path.exists(os.path.join(KIT_SCRIPTS, f)):
                shutil.copy(os.path.join(KIT_SCRIPTS, f), os.path.join(rel, "scripts", f))
        shutil.copytree(T.SRC, os.path.join(rel, "scripts", "dream"), ignore=shutil.ignore_patterns("tests", "__pycache__", "*.pyc"))
        T.w("scripts/wiki-lint.py", "raise RuntimeError('decoy lint from the data folder')\n")      # in the agent folder
        env = dict(os.environ, CLAUDE_PROJECT_DIR=T.AGENT, TALOS_RECALL_TODAY=TODAY_FIXED, PYTHONDONTWRITEBYTECODE="1")
        env.pop("PYTHONPATH", None)
        r = subprocess.run([sys.executable, os.path.join(rel, "scripts", "dream", "stale_check.py")], capture_output=True, text=True,
                           env=env, cwd=T.TMP, timeout=120)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertNotIn("decoy", r.stdout + r.stderr)
        self.assertIn("old-fact.md", r.stdout)

    def test_today_comes_from_the_environment_when_it_is_set(self):
        S = load("stale_check")
        old = os.environ.get("TALOS_RECALL_TODAY")
        try:
            os.environ["TALOS_RECALL_TODAY"] = "2026-09-02"
            self.assertEqual([r["slug"] for r in S.stale_notes()], ["old-fact"])
            os.environ["TALOS_RECALL_TODAY"] = "not-a-date"
            self.assertEqual(S.today(), __import__("datetime").date.today())
        finally:
            if old is None:
                os.environ.pop("TALOS_RECALL_TODAY", None)
            else:
                os.environ["TALOS_RECALL_TODAY"] = old

    def test_lint_and_the_dream_list_agree_on_the_same_wiki(self):
        for n in ("past", "future"):                                    # far-apart dates: the answer does not depend on the real clock
            T.w("wiki/concepts/%s.md" % n, fm("stale_after: %s\n" % ("2000-01-01" if n == "past" else "2999-01-01")) + "# %s\nbody\n" % n)
        lint = subprocess.run([sys.executable, os.path.join(T.AGENT, "scripts", "wiki-lint.py"), "wiki"], capture_output=True, text=True,
                              cwd=T.AGENT, env=dict(os.environ, HOME=T.HOME))
        from_lint = set(re.findall(r"^\s*(?:[-*]\s*)?\[?\[?([a-z-]+)\]?\]?[: ].*declared stale_after", lint.stdout, re.M))
        S = load("stale_check")
        import datetime
        from_dream = {r["slug"] for r in S.stale_notes(datetime.date.today())}
        self.assertIn("past", from_lint, lint.stdout)
        # the one deliberate difference: lint reads a private note, the dream cycle never does
        self.assertEqual(from_dream, from_lint - {"private"})
        self.assertNotIn("future", from_dream)

    def test_collect_puts_the_list_in_its_batch_before_any_model(self):
        r = T.run("collect.py", "--no-recall", "--date", T.FIXED) if False else subprocess.run(
            [sys.executable, os.path.join(T.DREAM_SCRIPTS, "collect.py"), "--no-recall", "--date", T.FIXED], capture_output=True, text=True,
            cwd=T.TMP, env=dict(os.environ, HOME=T.HOME, XDG_CONFIG_HOME=T.CFG, TALOS_RECALL_TODAY=TODAY_FIXED))
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        coll = T.jl(RUN + "/collect.json")
        self.assertEqual(sorted(x["slug"] for x in coll["stale_notes"]), ["no-verified", "old-fact"])
        self.assertEqual(coll["stale_count"], 2)
        shard = T.jl(RUN + "/shards/shard-01.json")
        self.assertEqual(sorted(x["slug"] for x in shard["stale_notes"]["notes"]), ["no-verified", "old-fact"])
        self.assertIn("never evidence", shard["stale_notes"]["instructions"])
        self.assertIn("2 notes past their stale_after", r.stdout)


def queue_item(key, id_, date, file_, quote, extra=""):
    return ('- [ ] **stale-fact** (%s, %s): the renewal date  <!-- dq:%s -->\n  - from: [[alpha]]\n  - quote A (%s:3): "%s"\n%s'
            '  - proposed action: Check it.\n') % (id_, date, key, file_, quote, extra)


class TestRecheck(unittest.TestCase):
    A = "wiki/concepts/alpha.md"

    def setUp(self):
        agent()
        self.q = os.path.join(T.AGENT, "memory/dream/QUEUE.md")

    def queue(self, *items, head="# Dream cycle QUEUE\n\n"):
        T.w("memory/dream/QUEUE.md", head + "\n## 2026-10-10\n" + "".join(items))

    def recheck(self, *args):
        r = T.run("recheck_queue.py", "--date", "2026-10-16", *args)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        return r.stdout

    def test_an_unchanged_item_passes_and_the_file_is_left_alone(self):
        self.queue(queue_item("aa11", "p-0001", "2026-10-10", self.A, QUOTE))
        before = open(self.q).read()
        out = self.recheck()
        self.assertEqual(open(self.q).read(), before)
        self.assertIn("nothing to clear", out)

    def test_the_quote_is_gone(self):
        self.queue(queue_item("aa11", "p-0001", "2026-10-10", self.A, QUOTE))
        T.w(self.A, fm() + "# Alpha\nThe renewal moved and the old sentence is gone.\n")
        out = self.recheck()
        self.assertIn("AUTO-RESOLVED", out)
        self.assertIn("quoted text", out)
        self.assertNotIn("p-0001", open(self.q).read().split("cleared-dedup-keys")[0])
        self.assertIn("dq:aa11", open(self.q).read())                   # the key stays: tomorrow's run does not queue it again
        cleared = T.rd("memory/dream/QUEUE-cleared-2026-10-16.md")
        self.assertIn("p-0001", cleared)
        self.assertIn("quoted text", cleared)

    def test_the_old_text_is_gone(self):
        self.queue(queue_item("bb22", "p-0002", "2026-10-10", self.A, QUOTE, extra='  - old: "renewal is on 2024-01-01"\n'))
        out = self.recheck()
        self.assertIn("`old` text", out)
        self.assertNotIn("p-0002", open(self.q).read().split("cleared-dedup-keys")[0])

    def test_the_target_note_is_gone(self):
        self.queue(queue_item("cc33", "p-0003", "2026-10-10", self.A, QUOTE))
        os.remove(os.path.join(T.AGENT, self.A))
        out = self.recheck()
        self.assertIn("AUTO-RESOLVED", out)
        self.assertIn("note no longer exists", out)

    def test_a_frozen_target_is_rejected(self):
        self.queue(queue_item("dd44", "p-0004", "2026-10-10", self.A, QUOTE))
        T.w(self.A, "---\ntitle: Alpha\nstatus: superseded\n---\n# Alpha\nThe Acme renewal is on 2025-11-01 per the contract.\n")
        out = self.recheck()
        self.assertIn("AUTO-REJECTED", out)
        self.assertIn("frozen", out)
        self.assertNotIn("p-0004", open(self.q).read().split("cleared-dedup-keys")[0])

    def test_duplicates_are_deduped_and_the_first_is_kept(self):
        self.queue(queue_item("ee55", "p-0005", "2026-10-10", self.A, QUOTE), queue_item("ee55", "p-0009", "2026-10-11", self.A, QUOTE))
        out = self.recheck()
        self.assertIn("p-0009", out)
        body = open(self.q).read()
        self.assertIn("p-0005", body)
        self.assertEqual(body.count("<!-- dq:ee55 -->"), 1)
        self.assertNotIn("p-0009", body)

    def test_a_private_target_is_never_opened_and_its_item_stays(self):
        p = "wiki/personal/diary.md"
        self.queue(queue_item("ff66", "p-0006", "2026-10-10", p, QUOTE))
        before = open(self.q).read()
        self.recheck()
        self.assertEqual(open(self.q).read(), before)

    def test_a_ticked_item_is_left_alone(self):
        self.queue(queue_item("aa11", "p-0001", "2026-10-10", self.A, QUOTE).replace("- [ ]", "- [x]", 1))
        T.w(self.A, fm() + "# Alpha\nnothing here\n")
        before = open(self.q).read()
        self.recheck()
        self.assertEqual(open(self.q).read(), before)

    def test_a_link_item_whose_link_now_exists_is_resolved(self):
        T.w(self.A, fm() + "# Alpha\n\n## Related\n- [[beta]] - same renewal\n")
        link = "- [ ] **link** (p-0007, 2026-10-10): x  <!-- dq:1a2b -->\n  - from: [[alpha]] -> [[beta]]  (over nightly cap)\n" \
               '  - quote A (%s:3): "%s"\n  - proposed action: Add it.\n' % (self.A, QUOTE)
        self.queue(link)
        self.assertIn("link now exists", self.recheck())

    def test_nothing_in_the_wiki_is_written_and_a_dry_run_changes_nothing(self):
        self.queue(queue_item("aa11", "p-0001", "2026-10-10", self.A, QUOTE), queue_item("dd44", "p-0004", "2026-10-10", "wiki/concepts/beta.md", QUOTE))
        T.w(self.A, "---\ntitle: Alpha\nstatus: archived\n---\n# Alpha\nThe Acme renewal is on 2025-11-01.\n")
        before, q0 = wiki_hashes(), open(self.q).read()
        self.recheck("--dry-run")
        self.assertEqual(open(self.q).read(), q0)
        self.assertFalse(os.path.exists(os.path.join(T.AGENT, "memory/dream/QUEUE-cleared-2026-10-16.md")))
        self.recheck()
        self.assertEqual(wiki_hashes(), before)

    def test_queue_lines_written_by_apply_are_read_back_by_the_recheck(self):
        """The recheck reads the very lines apply.py writes (same format), and apply runs it before it queues anything."""
        run_dir = os.path.join(T.AGENT, RUN)
        os.makedirs(run_dir)
        v = {"id": "p-0001", "type": "stale-fact", "from": "alpha", "to": "", "claim": "renewal date", "why": "w", "quote_from": QUOTE,
             "file_from": self.A, "line_from": 2}
        json.dump([v], open(os.path.join(run_dir, "verified.json"), "w"))
        json.dump({"judgements": [{"id": "p-0001", "decision": "accept", "reason": "ok"}]}, open(os.path.join(run_dir, "judged.json"), "w"))
        T.load_common().write_seal(run_dir)
        self.assertEqual(T.run("apply.py", run_dir).returncode, 0)
        self.assertIn("p-0001", open(self.q).read())
        T.w(self.A, fm() + "# Alpha\nthe sentence changed completely\n")
        out = self.recheck()
        self.assertIn("p-0001", out)
        # and the next night's apply runs the recheck itself, before it looks at the new items
        T.w(self.A, fm() + "# Alpha\nThe Acme renewal is on 2025-11-01 per the contract.\n")
        r2 = os.path.join(T.AGENT, "memory/dream/2026-10-17")
        os.makedirs(r2)
        json.dump([dict(v, id="p-0001", quote_from="the sentence about something else entirely")], open(os.path.join(r2, "verified.json"), "w"))
        json.dump({"judgements": [{"id": "p-0001", "decision": "accept", "reason": "ok"}]}, open(os.path.join(r2, "judged.json"), "w"))
        T.load_common().write_seal(r2)
        T.w(self.A, fm() + "# Alpha\nThe Acme renewal is on 2025-11-01 per the contract.\n")
        self.queue(queue_item("zz99", "p-0042", "2026-10-10", self.A, "a sentence that was removed from the note"))
        res = T.run("apply.py", r2)
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertNotIn("p-0042", open(self.q).read().split("cleared-dedup-keys")[0])
        self.assertIn("cleared 1", res.stdout)


class TestQueueRace(unittest.TestCase):
    A = "wiki/concepts/alpha.md"

    def setUp(self):
        agent()
        self.q = os.path.join(T.AGENT, "memory/dream/QUEUE.md")
        self.lock = os.path.join(os.path.dirname(self.q), ".QUEUE.md.lock")
        T.w("memory/dream/QUEUE.md", "# Dream cycle QUEUE\n\n## 2026-10-10\n" +
            queue_item("aa11", "p-0001", "2026-10-10", self.A, "a sentence that was removed from the note"))

    def edit_during_walk(self, rq, probe=None):
        real = rq.C.wiki_slugs

        def walk():
            if probe:
                probe()
            with open(self.q, "a", encoding="utf-8") as fh:
                fh.write("- [x] ticked by hand while the night run was looking\n")
            return real()
        rq.C.wiki_slugs = walk

    def test_an_edit_made_during_the_recheck_survives_and_the_rewrite_is_skipped(self):
        rq = load("recheck_queue")
        self.edit_during_walk(rq)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            got = rq.recheck_file(rq.C.QUEUE, "2026-10-16")
        text = open(self.q).read()
        self.assertIn("ticked by hand while the night run was looking", text)
        self.assertIn("p-0001", text)                                        # not cleared tonight: found again tomorrow
        self.assertEqual(got, [])
        self.assertIn("changed", out.getvalue())
        self.assertFalse(os.path.exists(os.path.join(T.AGENT, "memory/dream/QUEUE-cleared-2026-10-16.md")))   # no log for a drop that did not happen
        # the next night, with nobody editing, clears it
        rq = load("recheck_queue")
        self.assertEqual([c["id"] for c in rq.recheck_file(rq.C.QUEUE, "2026-10-17")], ["p-0001"])
        self.assertIn("ticked by hand", open(self.q).read())

    def test_an_edit_made_while_the_cleared_log_is_written_survives(self):
        # the last window: after the log is written, right before the queue is swapped (review R2-1)
        rq = load("recheck_queue")
        real = rq.C.write

        def write(path, text):
            real(path, text)
            if os.path.basename(path).startswith("QUEUE-cleared-"):
                with open(self.q, "a") as fh:
                    fh.write("\nsaved by an editor just now\n")
        rq.C.write = write
        try:
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                got = rq.recheck_file(rq.C.QUEUE, "2026-10-16")
        finally:
            rq.C.write = real
        self.assertIn("saved by an editor just now", open(self.q).read())
        self.assertEqual(got, [])
        self.assertIn("changed", out.getvalue())

    def test_a_second_taker_of_the_lock_is_held_off_while_the_recheck_runs(self):
        rq = load("recheck_queue")
        seen = []

        def probe():
            fd = os.open(self.lock, os.O_RDWR)
            try:
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    seen.append("got it")
                except BlockingIOError:
                    seen.append("held off")
            finally:
                os.close(fd)
        self.edit_during_walk(rq, probe)
        with contextlib.redirect_stdout(io.StringIO()):
            rq.recheck_file(rq.C.QUEUE, "2026-10-16")
        self.assertEqual(seen, ["held off"])
        self.assertEqual(os.stat(self.lock).st_mode & 0o777, 0o600)
        # released afterwards
        fd = os.open(self.lock, os.O_RDWR)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        os.close(fd)

    def test_a_lock_file_that_is_a_link_is_never_followed_and_the_recheck_still_runs(self):
        victim = os.path.join(T.TMP, "victim.txt")
        T.w("victim.txt", "keep me\n", base=T.TMP)
        os.symlink(victim, self.lock)
        rq = load("recheck_queue")
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            got = rq.recheck_file(rq.C.QUEUE, "2026-10-16")
        self.assertEqual([c["id"] for c in got], ["p-0001"])
        self.assertEqual(open(victim).read(), "keep me\n")
        self.assertIn("lock", out.getvalue())
        os.unlink(self.lock)

    def test_apply_keeps_the_lock_while_it_appends_to_the_queue(self):
        st = TestStaleGate("test_gate_unit")
        st.setUp()
        st.stage(st.item())
        ap = load("apply")
        seen = []
        real = ap.queue_entry

        def entry(*a, **k):
            fd = os.open(self.lock, os.O_RDWR)
            try:
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    seen.append("got it")
                except BlockingIOError:
                    seen.append("held off")
            finally:
                os.close(fd)
            return real(*a, **k)
        ap.queue_entry = entry
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(ap.main([st.run_dir]), 0)
        self.assertEqual(seen, ["held off"])
        self.assertIn("p-0001", open(self.q).read())


class TestStaleGate(unittest.TestCase):
    A = "wiki/concepts/alpha.md"

    def setUp(self):
        agent()
        self.run_dir = os.path.join(T.AGENT, RUN)
        os.makedirs(self.run_dir)

    def item(self, **kw):
        v = {"id": "p-0001", "type": "stale-fact", "from": "alpha", "to": "", "claim": "renewal date", "why": "w", "quote_from": QUOTE,
             "file_from": self.A, "line_from": 2}
        v.update(kw)
        return v

    def stage(self, v):
        json.dump([v], open(os.path.join(self.run_dir, "verified.json"), "w"))
        json.dump({"judgements": [{"id": v["id"], "decision": "accept", "reason": "ok"}]}, open(os.path.join(self.run_dir, "judged.json"), "w"))
        T.load_common().write_seal(self.run_dir)

    def test_gate_unit(self):
        T.load_common()
        ap = load("apply")
        self.assertIsNone(ap.stale_gate(self.item()))
        code = lambda **kw: (ap.stale_gate(self.item(**kw)) or ("none",))[0]
        self.assertEqual(code(quote_from="a sentence that is no longer in the note"), "quote")
        self.assertEqual(code(file_from="wiki/concepts/nothing.md"), "gone")
        T.w("wiki/concepts/old.md", "---\ntitle: Old\nstatus: superseded\n---\n# Old\n" + QUOTE + " in the contract.\n")
        self.assertEqual(code(file_from="wiki/concepts/old.md"), "frozen")
        T.w("wiki/personal/p.md", fm() + QUOTE + " here\n")
        for f in ("wiki/personal/p.md", "../escape.md", ""):         # never opened: held as "other"
            self.assertEqual(code(file_from=f), "other", f)

    def test_a_note_changed_after_checking_is_held_not_queued(self):
        self.stage(self.item())
        T.w(self.A, fm() + "# Alpha\nThe renewal was rewritten after the quote was checked.\n")
        before = wiki_hashes()
        r = T.run("apply.py", self.run_dir)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        led = T.jl(RUN + "/applied.json")
        self.assertEqual([h["id"] for h in led["held"]], ["p-0001"])
        self.assertEqual(led["queued"], [])
        self.assertFalse(os.path.exists(self.q()) and "p-0001" in open(self.q()).read())
        self.assertIn("held 1", r.stdout)
        self.assertEqual(wiki_hashes(), before)

    def test_an_unchanged_note_is_queued_as_before(self):
        self.stage(self.item())
        before = wiki_hashes()
        r = T.run("apply.py", self.run_dir)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        led = T.jl(RUN + "/applied.json")
        self.assertEqual(led.get("held", []), [])
        self.assertEqual([e["id"] for e in led["queued"]], ["p-0001"])
        self.assertIn("p-0001", open(self.q()).read())
        self.assertEqual(wiki_hashes(), before)

    def test_the_digest_says_how_many_were_held(self):
        T.w(RUN + "/collect.json", json.dumps({"note_count": 2}))
        T.w(RUN + "/applied.json", json.dumps({"applied": [], "queued": [], "held": [{"id": "p-0001", "type": "stale-fact", "code": "gone", "reason": "note gone"}]}))
        self.assertIn("1 held back: note gone 1", T.run("digest.py", T.FIXED).stdout)

    def stage_many(self, items):
        json.dump(items, open(os.path.join(self.run_dir, "verified.json"), "w"))
        json.dump({"judgements": [{"id": v["id"], "decision": "accept", "reason": "ok"} for v in items]},
                  open(os.path.join(self.run_dir, "judged.json"), "w"))
        T.load_common().write_seal(self.run_dir)

    def test_a_verified_item_in_the_archive_or_an_index_is_not_held(self):
        T.w("wiki/_archive/x.md", fm() + "# Old\n" + QUOTE + " in the old contract.\n")
        T.w("wiki/index.md", fm() + "# Index\n" + QUOTE + " as listed.\n")
        ap = load("apply")
        for f in ("wiki/_archive/x.md", "wiki/index.md"):
            self.assertIsNone(ap.stale_gate(self.item(file_from=f)), f)
        self.stage_many([self.item(id="p-0001", file_from="wiki/_archive/x.md"), self.item(id="p-0002", file_from="wiki/index.md")])
        r = T.run("apply.py", self.run_dir)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        led = T.jl(RUN + "/applied.json")
        self.assertEqual(led["held"], [])
        self.assertEqual(sorted(e["id"] for e in led["queued"]), ["p-0001", "p-0002"])

    def test_each_hold_has_its_own_reason_and_the_digest_names_them(self):
        T.w("wiki/concepts/old.md", "---\ntitle: Old\nstatus: superseded\n---\n# Old\n" + QUOTE + " in the contract.\n")
        self.stage_many([self.item(id="p-0001", file_from="wiki/concepts/nothing.md"),
                         self.item(id="p-0002", file_from="wiki/concepts/old.md"),
                         self.item(id="p-0003", quote_from="a sentence that is no longer in the note")])
        r = T.run("apply.py", self.run_dir)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        held = {h["id"]: h for h in T.jl(RUN + "/applied.json")["held"]}
        self.assertEqual(sorted(held), ["p-0001", "p-0002", "p-0003"])
        self.assertEqual(len({h["reason"] for h in held.values()}), 3)
        self.assertEqual([held[i]["code"] for i in ("p-0001", "p-0002", "p-0003")], ["gone", "frozen", "quote"])
        T.w(RUN + "/collect.json", json.dumps({"note_count": 2}))
        line = T.run("digest.py", T.FIXED).stdout
        self.assertIn("3 held back: note gone 1, note archived or replaced 1, quote no longer in the note 1", line)
        self.assertNotIn("changed", line)

    def q(self):
        return os.path.join(T.AGENT, "memory/dream/QUEUE.md")


def tearDownModule():
    shutil.rmtree(T.TMP, ignore_errors=True)


if __name__ == "__main__":
    unittest.main(verbosity=2)
