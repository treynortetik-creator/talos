"""#2047 review R1-1 and R1-3: every `status:` a note carries is looked at, and a status that is not a plain string is not skipped."""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_note_privacy_failclosed import private, rule, block   # noqa: E402


REPEATED = {
    "archived-then-living": block("title: a", "status: archived", "status: living"),
    "living-then-archived": block("title: a", "status: living", "status: archived"),
    "superseded-first": block("title: a", "status: superseded", "status: living", "status: draft"),
    "quoted": block("title: a", 'status: "archived"', "status: living"),
    "three": block("title: a", "status: draft", "status: archived", "status: living"),
}
LIST_OR_MAPPING = {
    "inline-list": block("title: a", "status: [archived]"),
    "block-list": block("title: a", "status:", "  - living", "  - archived"),
    "mapping-key": block("title: a", "status: {archived: true}"),
    "mapping-value": block("title: a", "status:", "  state: archived"),
    "superseded-in-list": block("title: a", "status: [draft, Superseded]"),
}
ORDINARY = {
    "string": block("title: a", "status: living"), "quoted": block("title: a", 'status: "draft"'),
    "empty": block("title: a", "status:"), "null": block("title: a", "status: null"),
    "list-of-ordinary": block("title: a", "status: [draft, living]"), "none": block("title: a"),
    # a status that is not a word (a number, a yes/no, a date, a list of numbers) says nothing about archived or superseded
    "number": block("title: a", "status: 3"), "bool": block("title: a", "status: yes"),
    "date": block("title: a", "status: 2026-01-02"), "list-of-number": block("title: a", "status: [1]"),
    "list-of-mixed": block("title: a", "status: [draft, 2, no]"),
    # a plain value on the next line (a plain multi-line scalar) is read as the text it is
    "next-line-living": block("title: a", "status:", "  living"),
    "next-line-no": block("title: a", "confidential:", "  no"),
    "next-line-false": block("title: a", "archived:", "  false"),
    "next-line-multi": block("title: a", "status:", "  living and", "  well"),
}
NEXT_LINE_PRIVATE = {
    "next-line-archived": block("title: a", "status:", "  archived"),
    "next-line-superseded-multi": block("title: a", "status:", "  superseded by", "  the new plan"),
    "next-line-true": block("title: a", "confidential:", "  true"),
    "next-line-yes": block("title: a", "archived:", "  yes"),
    "next-line-list": block("title: a", "confidential:", "  - x"),
    "next-line-mapping": block("title: a", "status:", "  state: archived"),
    "next-line-folded-then-key": block("title: a", "confidential:", "  maybe", "title2: b"),
}
PRIVATE_CASES = dict(REPEATED, **LIST_OR_MAPPING, **NEXT_LINE_PRIVATE, **{"entry-says-archived": block("title: a", "status: [draft, archived]")})


class RepeatedStatus(unittest.TestCase):
    """R1-1: `status:` written twice in the same case. The parser keeps the last one; the note must still be private."""

    def test_any_private_status_wins_in_either_order(self):
        for yp in (True, False):
            for name, text in REPEATED.items():
                with self.subTest(case=name, yaml=yp):
                    self.assertTrue(private(text, yp))

    def test_withheld_sees_the_repeat_too(self):
        mod = rule()
        self.assertTrue(mod.is_withheld(mod.fields_from_text(block("title: a", "status: archived", "status: living"))))

    def test_two_ordinary_statuses_stay_visible(self):
        for yp in (True, False):
            with self.subTest(yaml=yp):
                self.assertFalse(private(block("title: a", "status: living", "status: draft"), yp))


class OddStatusTypes(unittest.TestCase):
    """R1-3: a status that parses to a list, a mapping or another type was skipped, on a clean parse."""

    def test_a_list_or_mapping_is_private_only_if_an_entry_says_archived_or_superseded(self):
        for yp in (True, False):
            for name, text in LIST_OR_MAPPING.items():
                with self.subTest(case=name, yaml=yp):
                    self.assertTrue(private(text, yp))
            with self.subTest(case="list-of-ordinary", yaml=yp):
                self.assertFalse(private(ORDINARY["list-of-ordinary"], yp))

    def test_a_status_that_is_not_a_word_is_visible(self):
        for yp in (True, False):
            for name in ("number", "bool", "date", "list-of-number", "list-of-mixed"):
                with self.subTest(case=name, yaml=yp):
                    self.assertFalse(private(ORDINARY[name], yp))

    def test_ordinary_statuses_stay_visible(self):
        for yp in (True, False):
            for name, text in ORDINARY.items():
                with self.subTest(case=name, yaml=yp):
                    self.assertFalse(private(text, yp))

    def test_an_unreadable_status_or_confidential_value_stays_private(self):
        for yp in (True, False):
            for name, lines in (("folded-status", ["status: >-", "  archived"]), ("tagged-status", ["status: !!str archived"]),
                                ("date-confidential", ["confidential: 2026-01-02"]), ("number-confidential", ["confidential: 3"]),
                                ("unreadable-confidential", ["confidential: *x"])):
                with self.subTest(case=name, yaml=yp):
                    self.assertTrue(private(block("title: a", "oops: a: b", *lines), yp) if yp else private(block("title: a", *lines), yp))


class CommentBeforeNextLineValue(unittest.TestCase):
    """cbafa9872 review R1-1: a comment line between an empty key and its value must not turn a private nested key visible."""

    def test_a_comment_before_the_value_stays_private_on_both_readers(self):
        for name, text in (("nested-comment-col0", block("title: a", "meta:", "  confidential:", "# c", "    true")),
                           ("nested-comment-keycol", block("title: a", "meta:", "  confidential:", "  # c", "    true")),
                           ("nested-status", block("title: a", "meta:", "  status:", "  # c", "    archived")),
                           ("value-comment-value", block("title: a", "meta:", "  confidential:", "    false", "    # c", "    true")),
                           ("status-comment-status", block("title: a", "meta:", "  status:", "    living", "    # c", "    archived")),
                           ("col0-comment-between", block("title: a", "meta:", "  confidential:", "    no", "# c", "    yes"))):
            for yp in (True, False):
                with self.subTest(case=name, yaml=yp):
                    self.assertTrue(private(text, yp))



class CommentAfterTheValue(unittest.TestCase):
    """A comment after a one-line next-line value, with nothing more indented below it, still reads the value."""

    def test_a_trailing_comment_keeps_an_ordinary_value_visible(self):
        for yp in (True, False):
            with self.subTest(yaml=yp):
                self.assertFalse(private(block("title: a", "status:", "  living", "# c", "tags: [x]"), yp))


if __name__ == "__main__":
    unittest.main()
