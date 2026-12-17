"""#2047 claim 2: the line reader (no PyYAML) and the parse (PyYAML) must agree on what a value is, so the same note is private on a
machine without PyYAML. Every case of the status tests is judged both ways and the two answers compared; the line reader's typed values
are compared with PyYAML's own for the YAML 1.1 forms (ints, floats, bool words, null, dates, flow lists, quoted strings).
The comparisons need PyYAML and skip, saying so, where it is not installed; the typed-value checks on their own do not."""
import datetime
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_note_privacy_failclosed import private, rule, have_yaml   # noqa: E402
import test_note_privacy_failclosed_status as S   # noqa: E402

TYPED = [  # (text after `status:`, a value to compare with, or a type for the kinds that have no plain Python twin)
    ("3", 3), ("-7", -7), ("0x1f", 31), ("0755", 493), ("0b101", 5), ("1_000", 1000), ("1:30", 90), ("1.5", 1.5), (".5", 0.5),
    ("1e3", "1e3"), ("yes", True), ("No", False), ("ON", True), ("off", False), ("TRUE", True), ("false", False),
    ("null", None), ("~", None), ("Null", None), ("2026-01-02", datetime.date), ("2026-01-02 10:00:00", datetime.datetime),
    ('"3"', "3"), ("'yes'", "yes"), ('"2026-01-02"', "2026-01-02"), ("archived", "archived"), ("archived, living", "archived, living"),
    ("superseded by [[x]]", "superseded by [[x]]"), ("living # a comment", "living"), ("yes please", "yes please"), ("3 apples", "3 apples"),
    ("[draft, living]", ["draft", "living"]), ("[]", []), ("[1, 'x', yes]", [1, "x", True]), ('["a, b", c]', ["a, b", "c"]),
    ("[draft, living]  # c", ["draft", "living"]),
]


class TypedValues(unittest.TestCase):
    def read(self, text):
        mod = rule(False)
        entries, _bad = mod.scan_block(["status: " + text])
        self.assertEqual(len(entries), 1, entries)
        return mod, entries[0][1]

    def test_the_line_reader_types_its_values(self):
        for text, want in TYPED:
            with self.subTest(value=text):
                mod, got = self.read(text)
                if isinstance(want, type):
                    self.assertNotIsInstance(got, (str, bool, int, float, list), got)
                    self.assertIsNot(got, mod.UNREADABLE)
                elif want == "1e3":                  # YAML 1.1 wants a dot in a float: `1e3` is a string
                    self.assertEqual(got, "1e3")
                else:
                    self.assertEqual(got, want)
                    self.assertIs(type(got), type(want))

    def test_what_it_cannot_judge_is_unreadable(self):
        for text in ("[a, [b]]", "[a, {b: c}]", "[a, b", "{a: 1}", "&x archived", "!!str archived", "*x", ">-", "'false' true", "'unclosed",
                     "[a: b]"):
            with self.subTest(value=text):
                mod, got = self.read(text)
                self.assertTrue(got is mod.UNREADABLE or (isinstance(got, list) and mod.UNREADABLE in got), got)

    def test_it_agrees_with_pyyaml(self):
        if not have_yaml():
            self.skipTest("PyYAML is not installed in this interpreter")
        yaml = rule(True).yaml
        for text, _want in TYPED:
            with self.subTest(value=text):
                _mod, got = self.read(text)
                theirs = yaml.safe_load("status: " + text)["status"]
                if isinstance(theirs, (datetime.date, datetime.datetime)):
                    self.assertNotIsInstance(got, (str, bool, int, float, list))
                else:
                    self.assertEqual(got, theirs)
                    self.assertIs(type(got), type(theirs))


class TwoPathsAgree(unittest.TestCase):
    CASES = {}
    for _t in (S.REPEATED, S.LIST_OR_MAPPING, S.NEXT_LINE_PRIVATE, S.ORDINARY):
        CASES.update(_t)

    def test_every_status_case_gets_the_same_answer_with_and_without_pyyaml(self):
        if not have_yaml():
            self.skipTest("skipped: no PyYAML, so there is nothing to compare the line reader with")
        for name, text in sorted(self.CASES.items()):
            with self.subTest(case=name):
                self.assertEqual(private(text, False), private(text, True))

    def test_without_pyyaml_alone_the_answers_are_the_expected_ones(self):
        # this half runs everywhere, including a machine with no PyYAML
        for name, text in sorted(self.CASES.items()):
            with self.subTest(case=name):
                self.assertEqual(private(text, False), name not in S.ORDINARY)

    def test_both_readers_agree_over_the_whole_corpus(self):
        """The 400 generated notes, the 100 hand-written ones and the status cases: the parse and the line reader give one answer each."""
        if not have_yaml():
            self.skipTest("skipped: no PyYAML, so there is nothing to compare the line reader with")
        sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
        import test_note_privacy_failclosed_allowlist as A
        with open(os.path.join(A.HERE, "ordinary_notes_100.txt"), encoding="utf-8") as fh:
            hand = fh.read().strip().split("\n%%\n")[:100]
        texts = {"gen-%d" % i: raw for i, raw in enumerate(A.corpus())}
        texts = {k: v.decode("utf-8", "replace").lstrip("\ufeff") for k, v in texts.items()}
        for i, fm in enumerate(hand):
            t = "---\n" + fm + "\n---\n\n# Heading\n\nSome body text. Another line.\n"
            texts["hand-%d" % i] = t.replace("\n", "\r\n") if i % 7 == 3 else t
        texts.update(self.CASES)
        with_yaml, without = rule(True), rule(False)
        disagree = []
        for name, t in sorted(texts.items()):
            a = with_yaml.is_private(with_yaml.fields_from_text(t))
            b = without.is_private(without.fields_from_text(t))
            if a != b:
                disagree.append((name, a, b))
        self.assertEqual(len(texts), 400 + 100 + len(self.CASES))
        self.assertEqual(disagree, [])


if __name__ == "__main__":
    unittest.main()
