"""#2047 review R1-2: a block that no parser read as a mapping is judged by an allow-list, not by a list of known bad forms.

When PyYAML is missing, or the block does not parse (`title: a: b`), the note is private unless every line can be tied to a
top-level key that is not confidential, archived or status. Two kinds of test:
  - probes: odd spellings of a privacy key that used to leak, each next to a parse error (PyYAML present) and alone (PyYAML hidden);
  - a corpus: 400 made-up ordinary notes and every .md file of the kit, none of which may come out private, with and without PyYAML.
"""
import os
import random
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from test_note_privacy_failclosed import private, rule, block   # noqa: E402
from test_note_privacy_paths import KIT                          # noqa: E402

BREAK = "title: a: b"        # not valid YAML: with PyYAML installed the whole block stops being a mapping

PROBES = {
    "folded-status": ["status: >-", "  archived"],
    "tagged-status": ["status: !!str archived"],
    "anchored-status": ["status: &x archived"],
    "aliased-status": ["status: *x"],
    "list-status": ["status: [archived]"],
    "list-superseded": ["status: [draft, superseded]"],
    "literal-status": ["status: |", "  archived"],
    "plain-status": ["status: archived"],
    "plain-superseded": ["status: superseded"],
    "quoted-status": ['status: "Archived"'],
    "flow-mapping": ["confidential: {value: true}"],
    "flow-mapping-short": ["{confidential: true}"],
    "flow-list": ["archived: [yes]"],
    "folded-confidential": ["confidential: >", "  true"],
    "tagged-confidential": ["confidential: !!bool true"],
    "anchored-archived": ["archived: &a yes"],
    "plain-confidential": ["confidential: true"],
    "quoted-key": ['"confidential": true'],
    "single-quoted-key": ["'archived': yes"],
    "escaped-key": ['"confidenti\\u0061l": true'],
    "complex-key": ["? confidential", ": true"],
    "indented-key": ["  confidential: true"],
    "continuation": ["confidential:", "  true"],
    "list-item-key": ["- confidential: true"],
    "no-space-after-colon": ["confidential:true"],
    "spaced-colon": ["confidential : yes"],
    "upper-case": ["CONFIDENTIAL: TRUE"],
    "under-privacy-key": ["confidential: false", "  archived"],
    "bare-word": ["archived"],
    "tabbed": ["\tconfidential: true"],
}


class Probes(unittest.TestCase):
    def test_with_pyyaml_and_a_parse_error_elsewhere(self):
        for name, lines in PROBES.items():
            with self.subTest(case=name):
                self.assertTrue(private(block("title: a", BREAK, *lines), True))

    def test_without_pyyaml(self):
        for name, lines in PROBES.items():
            with self.subTest(case=name):
                self.assertTrue(private(block("title: a", *lines), False))

    def test_an_unclosed_block_is_judged_the_same_way(self):
        for yp in (True, False):
            with self.subTest(yaml=yp):
                self.assertTrue(private("---\ntitle: a\nstatus: >-\n  archived\n", yp))
                self.assertFalse(private("---\ntitle: a\ntags:\n  - archived-docs\n", yp))     # a tag that is exactly "archived" is a mark (#2049)


# ---- the corpus --------------------------------------------------------------------------------------------------------------

WORDS = ["archived", "confidential", "superseded", "Archived", "CONFIDENTIAL", "status", "private"]


def titles(r, i):
    return r.choice(["title: Note %d", "title: 'Note %d'", 'title: "Note %d"', "title: Note %d: a colon title",
                     "title: Why we archived the %d plan", "title: Confidential handling, part %d", 'title: "Superseded: part %d"',
                     "title: Note %d # with a comment"]) % i


def description(r):
    w1, w2 = r.sample(WORDS, 2)
    return r.choice([
        ["description: A note that mentions %s material and %s." % (w1, w2)],
        ['description: "Mentions %s: and %s"' % (w1, w2)],
        ["description: >-", "  Folded text about %s notes" % w1, "  and a second line about %s." % w2],
        ["description: |", "  Literal text: %s" % w1, "  more: %s" % w2],
        ["description: A long line that goes on", "  and continues on a second line about %s" % w1],
        ["description: 'It''s about %s'" % w1],
        ["description: Mentions the archived: confidential: status: words"],
        ["description: >", "", "  blank line first, then %s" % w1],
    ])


def tags(r):
    ws = r.sample(WORDS, r.randint(1, 3))
    tw = [w + "-docs" for w in ws]          # a tag that is exactly private, confidential, archived or superseded is a private mark (#2049): ordinary tags only contain the words
    return r.choice([
        ["tags: [%s]" % ", ".join(tw)],
        ["tags:"] + ["  - %s" % w for w in tw],
        ["tags:"] + ["- %s" % w for w in tw],
        ["tags: [%s]" % ", ".join('"%s"' % w for w in tw)],
        ["aliases:", "  - Old %s name" % ws[0], '  - "Other: name"'],
        ["aliases: [%s, Another]" % ws[0]],
        ["related:", "  - '[[archived-plan]]'", "  - \"[[confidential-memo]]\""],
        ["see_also:", "  note: archived", "  other: confidential"],
    ])


def plain_flags(r):
    return r.choice([
        ["confidential: false"], ["archived: no"], ["confidential: 'no'"], ['archived: "false"'], ["confidential: off"],
        ["archived: 0"], ["confidential:"], ["archived: null"], ["confidential: false", "archived: false"],
        ["status: living"], ["status: draft"], ["status: stable"], ['status: "living"'], ["status: living # still true"],
        ["status:"], [],
    ])


def corpus(n=400, seed=2047):
    """n ordinary notes as raw bytes: no privacy marks, but plenty of the words, in every shape an ordinary note takes."""
    r = random.Random(seed)
    out = []
    for i in range(n):
        lines = [titles(r, i), "type: %s" % r.choice(["project", "concept", "person", "decision"])]
        parts = [description(r), tags(r), plain_flags(r),
                 [r.choice(["created: 2026-01-0%d" % r.randint(1, 9), "updated: '2026-02-1%d'" % r.randint(0, 9)])],
                 [r.choice(["url: https://example.test/a:b", "source: C:\\notes\\a.md", "owner: ''", "x-extra: {a: 1}"])]]
        r.shuffle(parts)
        for p in parts:
            if r.random() < 0.8:
                lines += p
        body = "---\n" + "\n".join(lines) + "\n---\n# Note %d\nBody text about archived and confidential things.\n" % i
        if i % 5 == 1:
            body = body.replace("\n", "\r\n")
        raw = body.encode("utf-8")
        if i % 7 == 3:
            raw = b"\xef\xbb\xbf" + raw
        if i % 11 == 4:
            raw = b"\n\n" + raw
        out.append(raw)
    return out


def kit_notes():
    found = []
    for dp, dns, fns in os.walk(KIT):
        dns[:] = [d for d in dns if d not in ("node_modules", ".git", "__pycache__")]
        found += [os.path.join(dp, f) for f in fns if f.endswith(".md")]
    return sorted(found)


class Corpus(unittest.TestCase):
    def verdicts(self, yp):
        mod = rule(yp)
        gen = [raw for raw in corpus()]
        bad_gen = [i for i, raw in enumerate(gen) if mod.is_private(mod.fields_from_text(mod.decode(raw)))]
        kit = kit_notes()
        bad_kit = [p for p in kit if mod.is_private(mod.read_fields(p)[0])]
        return len(gen), bad_gen, len(kit), bad_kit

    def test_no_ordinary_note_turns_private(self):
        for yp in (True, False):
            with self.subTest(pyyaml=yp):
                n, bad, k, badk = self.verdicts(yp)
                print("corpus (pyyaml %s): %d of %d generated notes private, %d of %d kit .md files private" % (yp, len(bad), n, len(badk), k))
                self.assertEqual(n, 400)
                self.assertGreaterEqual(k, 30)
                self.assertEqual(bad, [], "generated notes")
                self.assertEqual(badk, [], "kit notes")

    def test_the_hundred_hand_written_notes_stay_visible(self):
        """100 ordinary notes written by hand for the second review (ordinary_notes_100.txt, `%%` between them; every 7th with CRLF)."""
        with open(os.path.join(HERE, "ordinary_notes_100.txt"), encoding="utf-8") as fh:
            notes = fh.read().strip().split("\n%%\n")[:100]
        self.assertEqual(len(notes), 100)
        for yp in (True, False):
            with self.subTest(pyyaml=yp):
                mod = rule(yp)
                bad = []
                for i, fm in enumerate(notes):
                    text = "---\n" + fm + "\n---\n\n# Heading\n\nSome body text. Another line.\n"
                    if i % 7 == 3:
                        text = text.replace("\n", "\r\n")
                    if mod.is_private(mod.fields_from_text(text)):
                        bad.append((i, fm[:60]))
                print("hand-written corpus (pyyaml %s): %d of 100 private" % (yp, len(bad)))
                self.assertEqual(bad, [])

    def test_the_corpus_really_contains_the_words_and_the_hard_shapes(self):
        raw = b"".join(corpus())
        for w in (b"archived", b"confidential", b"superseded", b"\r\n", b"\xef\xbb\xbf", b"description: >-", b"title: Note 3: a colon"):
            self.assertIn(w, raw)

    def test_the_corpus_has_parse_errors_so_the_non_mapping_branch_is_used(self):
        mod = rule(True)
        broken = 0
        for raw in corpus():
            text = mod.decode(raw)
            block_lines = mod.split_frontmatter(text)[0]
            try:
                broken += not isinstance(mod.yaml.safe_load(block_lines), dict)
            except Exception:
                broken += 1
        self.assertGreater(broken, 40)


if __name__ == "__main__":
    unittest.main()
