#!/usr/bin/env python3
"""#2021: the nightly dream cycle never reads a confidential or archived note into a night, and never lists, links, quotes or queues one.
A note marked `confidential:` or `archived:` (the odder spellings too) is private; an ordinary note beside it is the control. A `status:`
word keeps its own, older verdict (frozen). Same fake-agent setup as test_dream.py; made-up names only.

  python3 scripts/dream/tests/test_dream_privacy.py        (bash scripts/test-dream.sh runs it too)
"""
import datetime
import importlib
import json
import os
import shutil
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import test_dream as T  # noqa: E402  (its module setup makes the temp dirs; its cases are not re-run from here)

KIT_SCRIPTS = os.path.dirname(T.SRC)
RUN = "memory/dream/" + T.FIXED
QUOTE = "The loom budget is approved for the spring quarter"
CONTROL = "wiki/concepts/orrery.md"
PRIVATE = {
    "wiki/concepts/secret-lens.md": "confidential: true\n",
    "wiki/concepts/shelved-gear.md": "archived: true\n",
    "wiki/concepts/quoted-yes.md": 'confidential: "yes"\n',
    "wiki/concepts/unclosed-tray.md": None,                      # a block that never closes, with a privacy line in it
}


def fm(title, extra=""):
    return "---\ntitle: %s\ntype: concept\nstatus: living\n%s---\n" % (title, extra)


def load(name):
    for m in ("common", "verify_quotes", "apply", "digest", "stale_check", "recheck_queue", "collect"):
        sys.modules.pop(m, None)
    sys.path.insert(0, T.DREAM_SCRIPTS)
    try:
        return importlib.import_module(name)
    finally:
        sys.path.remove(T.DREAM_SCRIPTS)


def agent():
    T.build_agent()
    shutil.copy(os.path.join(KIT_SCRIPTS, "wiki-lint.py"), os.path.join(T.AGENT, "scripts", "wiki-lint.py"))
    T.w(CONTROL, fm("Orrery", "stale_after: 2026-09-01\n") + "# Orrery\n%s. See [[gamma]].\n" % QUOTE)
    for rel, extra in PRIVATE.items():
        slug = os.path.basename(rel)[:-3]
        if extra is None:
            T.w(rel, "---\ntitle: %s\nconfidential: true\n\n# %s\n%s. See [[gamma]].\n" % (slug, slug, QUOTE))
        else:
            T.w(rel, fm(slug, extra + "stale_after: 2026-09-01\n") + "# %s\n%s. See [[gamma]].\n" % (slug, QUOTE))
    for h in ("hub-a", "hub-b"):          # two hubs link every note, so each pair of notes is a missing-link candidate
        T.w("wiki/concepts/%s.md" % h, fm(h) + "# %s\n" % h + " ".join("[[%s]]" % os.path.basename(p)[:-3] for p in [CONTROL, "wiki/concepts/gamma.md"] + list(PRIVATE)) + "\n")


def private_slugs():
    return [os.path.basename(p)[:-3] for p in PRIVATE]


class TestCollectLeavesPrivateNotesOut(unittest.TestCase):
    def setUp(self):
        agent()

    def what_the_night_carries(self):
        """Everything the cycle hands on EXCEPT the text of a public note (a public note may link to a private one by name: that is the
        public note's own words): paths, titles, link candidates, lint lines, neighbours and the stale list, of the run and every shard."""
        docs = [T.jl(RUN + "/collect.json")]
        sdir = os.path.join(T.AGENT, RUN, "shards")
        docs += [json.load(open(os.path.join(sdir, f), encoding="utf-8")) for f in sorted(os.listdir(sdir))]
        out = []
        for d in docs:
            for n in d.get("notes", []):
                if isinstance(n, dict):
                    out.append(json.dumps({k: v for k, v in n.items() if k != "text"}))
            for k in ("candidate_links", "lint_hits", "stale_notes", "rolled_over", "errors"):
                out.append(json.dumps(d.get(k, "")))
        return "\n".join(out)

    def test_no_shard_names_or_quotes_a_private_note(self):
        r = T.run("collect.py", "--no-recall", "--date", T.FIXED, "--max-notes", "30")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        coll = T.jl(RUN + "/collect.json")
        paths = [n["path"] for n in coll["notes"]]
        self.assertIn(CONTROL, paths)                              # the control is read into a shard
        text = self.what_the_night_carries() + r.stdout
        for slug in private_slugs():
            self.assertNotIn(slug, text, slug)
        self.assertEqual(coll["private_notes_excluded"], len(PRIVATE))      # a count, never a name
        self.assertEqual([s["slug"] for s in coll["stale_notes"]], ["orrery"])      # the stale list: the control only

    def test_neighbour_excerpts_skip_private_notes(self):
        col = load("collect")
        self.assertTrue(col.neighbour_ok(CONTROL))
        for rel in PRIVATE:
            self.assertFalse(col.neighbour_ok(rel), rel)

    def test_the_link_graph_has_no_private_node(self):
        col = load("collect")
        nodes, adj = col.load_graph()
        self.assertIn("orrery", nodes)
        for slug in private_slugs():
            self.assertNotIn(slug, nodes, slug)
            self.assertFalse(any(slug in nb for nb in adj.values()), slug)
        self.assertEqual([p for p in col.ai_pairs(nodes, adj, ["orrery"]) if set(PRIVATE) & {p["a"], p["b"]}], [])


class TestCommonRules(unittest.TestCase):
    def setUp(self):
        agent()
        self.C = load("common")

    def test_allowed_input_and_readable_text(self):
        self.assertTrue(self.C.allowed_input(CONTROL))
        self.assertIn(QUOTE, self.C.readable_text(CONTROL))
        for rel in PRIVATE:
            self.assertFalse(self.C.allowed_input(rel), rel)
            self.assertIsNone(self.C.readable_text(rel), rel)
        self.assertTrue(self.C.allowed_input("memory/2026-10-15.md"))            # a daily log has no frontmatter and no privacy field

    def test_a_private_note_is_frozen_and_a_status_word_still_is(self):
        self.assertFalse(self.C.is_frozen(CONTROL))
        for rel in PRIVATE:
            self.assertTrue(self.C.is_frozen(rel), rel)
        T.w("wiki/concepts/old.md", "---\ntitle: Old\nstatus: superseded\n---\n# Old\ntext\n")
        self.assertTrue(self.C.is_frozen("wiki/concepts/old.md"))
        self.assertFalse(self.C.is_private_note("wiki/concepts/old.md"))            # a status word is the frozen rule, not the privacy rule

    def test_the_text_only_form_apply_uses(self):
        ap = load("apply")
        self.assertFalse(ap.frozen(fm("Orrery") + "# Orrery\n"))
        self.assertTrue(ap.frozen(fm("Secret", "confidential: true\n") + "# Secret\n"))
        self.assertTrue(ap.frozen(fm("Shelved", "archived: true\n") + "# Shelved\n"))
        self.assertTrue(ap.frozen(fm("Shelved", "archived: yes\n") + "# Shelved\n"))

    def test_the_walker_does_not_walk_a_personal_folder(self):
        T.w("wiki/personal/diary-page.md", fm("Diary") + "# Diary\n")
        slugs = self.C.wiki_slugs()
        self.assertIn("orrery", slugs)
        self.assertNotIn("diary-page", slugs)

    def test_a_status_word_on_the_next_line_still_freezes(self):
        # main froze `status:` with its word on the next line (the old regex's \s* crossed the newline); #2047's shared matcher must not undo it
        T.w("wiki/concepts/next-line-old.md", "---\ntitle: Next Line Old\nstatus:\n  superseded\n---\n# Old\ntext\n")
        self.assertTrue(self.C.is_frozen("wiki/concepts/next-line-old.md"))
        T.w("wiki/concepts/next-line-living.md", "---\ntitle: Next Line Living\nstatus:\n  living\n---\n# Living\ntext\n")
        self.assertFalse(self.C.is_frozen("wiki/concepts/next-line-living.md"))

    def test_a_byte_order_mark_does_not_hide_a_status(self):
        T.w("wiki/concepts/bom-old.md", "﻿---\ntitle: Bom Old\nstatus: superseded\n---\n# Old\n")
        self.assertTrue(self.C.is_frozen("wiki/concepts/bom-old.md"))
        self.assertEqual(self.C.front_of("﻿---\r\ntitle: A\r\n---\r\nbody"), "title: A")


class TestStatusArchived(unittest.TestCase):
    """`status: archived` counts as archived for the cycle (like the rule's module says); `status: superseded` stays a frozen input."""

    ARCH, SUPER = "wiki/concepts/shelf-tide.md", "wiki/concepts/old-ledger.md"

    def setUp(self):
        agent()
        T.w(self.ARCH, "---\ntitle: Shelf Tide\ntype: concept\nstatus: archived\n---\n# Shelf Tide\nARCHIVED-BODY. See [[gamma]].\n")
        T.w(self.SUPER, "---\ntitle: Old Ledger\ntype: concept\nstatus: superseded\n---\n# Old Ledger\nSUPERSEDED-BODY. See [[gamma]].\n")
        T.w("wiki/concepts/hub-a.md", fm("hub-a") + "# hub-a\n[[orrery]] [[shelf-tide]] [[old-ledger]] [[gamma]]\n")
        T.w("wiki/concepts/hub-b.md", fm("hub-b") + "# hub-b\n[[orrery]] [[shelf-tide]] [[old-ledger]] [[gamma]]\n")

    def test_the_shards_leave_out_an_archived_status_and_keep_a_superseded_one(self):
        r = T.run("collect.py", "--no-recall", "--date", T.FIXED, "--max-notes", "30")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        sdir = os.path.join(T.AGENT, RUN, "shards")
        text = "".join(open(os.path.join(sdir, f), encoding="utf-8").read() for f in os.listdir(sdir))
        self.assertNotIn("ARCHIVED-BODY", text)
        self.assertNotIn("shelf-tide", json.dumps(T.jl(RUN + "/collect.json")["candidate_links"]))
        self.assertIn("SUPERSEDED-BODY", text)                       # a superseded note is an input as before

    def test_it_is_no_link_target_and_no_quote_source(self):
        C = load("common")
        self.assertFalse(C.allowed_input(self.ARCH))
        self.assertTrue(C.allowed_input(self.SUPER))
        self.assertTrue(C.is_frozen(self.ARCH))
        self.assertTrue(C.is_frozen(self.SUPER))                       # frozen as before
        col = load("collect")
        nodes, _adj = col.load_graph()
        self.assertNotIn("shelf-tide", nodes)
        self.assertIn("old-ledger", nodes)
        vq = load("verify_quotes")
        self.assertEqual(vq.resolve(self.ARCH)[1], "private-note")
        self.assertIsNotNone(vq.resolve(self.SUPER)[0])

    def test_apply_skips_a_link_to_it(self):
        run_dir = os.path.join(T.AGENT, RUN)
        os.makedirs(run_dir)
        T.w("wiki/concepts/alpha.md", fm("Alpha") + "# Alpha\nAlpha text.\n\n## Related\n- [[gamma]] - old\n")
        prop = lambda i, to, ft: {"id": "p-%04d" % i, "type": "link", "from": "alpha", "to": to, "claim": "alpha relates to " + to,
                                  "why": "both cover the loom budget (%d)" % i, "quote_from": "q one", "file_from": "wiki/concepts/alpha.md",
                                  "quote_to": "q two", "file_to": ft}
        json.dump([prop(1, "shelf-tide", self.ARCH), prop(2, "old-ledger", self.SUPER)], open(os.path.join(run_dir, "verified.json"), "w"))
        json.dump({"judgements": [{"id": "p-%04d" % i, "decision": "accept", "reason": "ok"} for i in (1, 2)]}, open(os.path.join(run_dir, "judged.json"), "w"))
        T.load_common().write_seal(run_dir)
        r = T.run("apply.py", run_dir)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        led = T.jl(RUN + "/applied.json")
        self.assertEqual([s["id"] for s in led["skipped"]], ["p-0001"])
        alpha = T.rd("wiki/concepts/alpha.md")
        self.assertNotIn("shelf-tide", alpha)


class TestRuleMissing(unittest.TestCase):
    def test_collect_says_so_and_stops(self):
        agent()
        os.remove(os.path.join(T.AGENT, "hooks", "_talos_noteprivacy.py"))
        r = T.run("collect.py", "--no-recall", "--date", T.FIXED)
        self.assertEqual(r.returncode, 3)
        self.assertIn("talos: note-privacy rule missing (hooks/_talos_noteprivacy.py); private-note filtering failed closed; reinstall the kit", r.stderr)


class TestStaleList(unittest.TestCase):
    def test_private_notes_are_not_listed(self):
        agent()
        S = load("stale_check")
        slugs = [r["slug"] for r in S.stale_notes(datetime.date(2026, 10, 16))]
        self.assertEqual(slugs, ["orrery"])


class TestQueueRecheck(unittest.TestCase):
    def item(self, key, id_, rel):
        return ('- [ ] **stale-fact** (%s, 2026-10-10): the loom budget  <!-- dq:%s -->\n  - from: [[%s]]\n  - quote A (%s:3): "%s"\n'
                '  - proposed action: Check it.\n') % (id_, key, os.path.basename(rel)[:-3], rel, QUOTE)

    def test_items_about_a_private_note_leave_the_queue_and_the_control_stays(self):
        agent()
        items = [self.item("aa01", "p-0001", CONTROL)] + [self.item("bb%02d" % i, "p-%04d" % (i + 2), rel) for i, rel in enumerate(PRIVATE)]
        T.w("memory/dream/QUEUE.md", "# Dream cycle QUEUE\n\n\n## 2026-10-10\n" + "".join(items))
        r = T.run("recheck_queue.py", "--date", "2026-10-16")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        queue = T.rd("memory/dream/QUEUE.md").split("cleared-dedup-keys")[0]
        self.assertIn("p-0001", queue)                                 # the control item is still open
        for i, rel in enumerate(PRIVATE):
            self.assertNotIn("p-%04d" % (i + 2), queue, rel)
        self.assertEqual(r.stdout.count("AUTO-REJECTED"), len(PRIVATE))
        self.assertIn("now private", r.stdout)
        cleared = T.rd("memory/dream/QUEUE-cleared-2026-10-16.md")          # the log of what left keeps no quote from a private note
        self.assertNotIn(QUOTE, cleared)
        for slug in private_slugs():
            self.assertNotIn(slug, cleared, slug)
        self.assertEqual(cleared.count("details are not kept"), len(PRIVATE))


class TestQuotesAndLinks(unittest.TestCase):
    def test_a_private_note_is_not_a_quote_source_or_a_link_target(self):
        agent()
        vq = load("verify_quotes")
        res, why = vq.resolve(CONTROL)
        self.assertEqual(why, "")
        for rel in PRIVATE:
            res, why = vq.resolve(rel)
            self.assertIsNone(res, rel)
            self.assertEqual(why, "private-note", rel)

    def test_apply_skips_a_link_to_a_private_note(self):
        agent()
        run_dir = os.path.join(T.AGENT, RUN)
        os.makedirs(run_dir)
        T.w("wiki/concepts/alpha.md", fm("Alpha") + "# Alpha\nAlpha text.\n\n## Related\n- [[gamma]] - old\n")
        prop = lambda i, to, ft: {"id": "p-%04d" % i, "type": "link", "from": "alpha", "to": to, "claim": "alpha relates to " + to,
                                  "why": "both cover the loom budget (%d)" % i, "quote_from": "q one", "file_from": "wiki/concepts/alpha.md",
                                  "quote_to": "q two", "file_to": ft}
        ver = [prop(1, "orrery", CONTROL), prop(2, "secret-lens", "wiki/concepts/secret-lens.md"), prop(3, "shelved-gear", "wiki/concepts/shelved-gear.md")]
        json.dump(ver, open(os.path.join(run_dir, "verified.json"), "w"))
        json.dump({"judgements": [{"id": "p-%04d" % i, "decision": "accept", "reason": "ok"} for i in (1, 2, 3)]}, open(os.path.join(run_dir, "judged.json"), "w"))
        T.load_common().write_seal(run_dir)
        r = T.run("apply.py", run_dir)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        led = T.jl(RUN + "/applied.json")
        self.assertEqual([a["id"] for a in led["applied"]], ["p-0001"])
        self.assertEqual(sorted(s["id"] for s in led["skipped"]), ["p-0002", "p-0003"])
        alpha = T.rd("wiki/concepts/alpha.md")
        self.assertIn("[[orrery]]", alpha)
        self.assertNotIn("secret-lens", alpha)
        self.assertNotIn("shelved-gear", alpha)


if __name__ == "__main__":
    unittest.main()
