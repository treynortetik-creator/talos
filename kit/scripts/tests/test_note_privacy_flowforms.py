"""#2057 privacy review P1: a mark written inside a flow list, after a quote, or after a line-break character other than \\n is still a mark,
with and without PyYAML (the line reader used to see a mark only at the start of a line or inside `{...}`). The ordinary look-alikes stay
visible. The same table is run through the bridge's port by apps/bridge/test/memory-privacy-parity.test.ts. Every name is made up.

    python3 -m unittest discover -s scripts/tests          (from the kit folder)
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_note_privacy_failclosed import private, have_yaml, block   # noqa: E402

PRIVATE = {
    "tags-flow-pair": block("title: Ann Example", "tags: [confidential: true]"),
    "flow-pair-spaced": block("title: Ann Example", "[ confidential: true ]"),
    "flow-pair-quoted-key": block("title: Ann Example", '["confidential": true]'),
    "flow-status": block("title: Ann Example", "[status: archived]"),
    "flow-in-other-key": block("title: Ann Example", "x: [archived: 1]"),
    "flow-in-aliases": block("title: Ann Example", "aliases: [confidential: yes]"),
    "flow-list-item": block("title: Ann Example", "tags:", "- [confidential: true]"),
    "flow-list-item-indented": block("title: Ann Example", "tags:", "  - [confidential: true]"),
    "after-vtab": block("title: Ann\x0bconfidential: true"),
    "after-formfeed": block("title: Ann\x0cconfidential: true"),
    "after-fs": block("title: Ann\x1cconfidential: true"),
    "after-gs": block("title: Ann\x1dconfidential: true"),
    "after-nel": block("title: Ann\x85confidential: true"),
    "after-ls": block("title: Ann confidential: true"),
    "bare-flow-line": block("title: Ann Example", "[status: living]"),    # not a key line at all: cannot be judged
    "nested-flow": block("title: Ann Example", "meta: {a: [confidential: true]}"),
}
ORDINARY = {
    "aliases-flow": block("title: Ann Example", "aliases: [Ann, Annie]"),
    "aliases-list": block("title: Ann Example", "aliases:", "  - Ann", "  - Annie"),
    "tags-with-the-word": block("title: Ann Example", "tags: [confidential-report, archived-plan]"),
    "flow-false": block("title: Ann Example", "tags: [confidential: false]"),
    "plain": block("title: Ann Example", "type: person"),
    "false-mark": block("title: Ann Example", "confidential: false"),
}


class FlowForms(unittest.TestCase):
    def modes(self):
        return (True, False) if have_yaml() else (False,)

    def test_a_mark_in_a_flow_list_or_after_a_line_break_is_private(self):
        for name, text in sorted(PRIVATE.items()):
            for yp in self.modes():
                with self.subTest(case=name, pyyaml=yp):
                    self.assertTrue(private(text, yp))

    def test_ordinary_look_alikes_stay_visible(self):
        for name, text in sorted(ORDINARY.items()):
            for yp in self.modes():
                with self.subTest(case=name, pyyaml=yp):
                    self.assertFalse(private(text, yp))


if __name__ == "__main__":
    unittest.main()
