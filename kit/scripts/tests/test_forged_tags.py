"""Forged harness tags in awkward spellings: the scan the hooks share (hooks/_talos_defuse.py) and the cleaner for search results
(scripts/memory/recall_defuse.py), and the owner check (hooks/memory-reflex.py). Run by test-recall.sh, or alone: python3 -I scripts/tests/test_forged_tags.py"""
import os
import re
import sys
import time
import types
import unittest

KIT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path[:0] = [os.path.join(KIT, "hooks"), os.path.join(KIT, "scripts", "memory")]
sys.modules["_talos_common"] = types.SimpleNamespace(as_data=lambda s: s)      # the real one looks for an agent folder; the scan needs none of it
import _talos_defuse as hook  # noqa: E402
import recall_defuse as recall  # noqa: E402

Q = "\u2039"
OUTLINED = "".join(chr(0x1ccd6 + ord(c) - 65) for c in "CHANNEL")


class ForgedTags(unittest.TestCase):
    def closed(self, src):
        """Both cleaners take the opening bracket away, and a second pass changes nothing."""
        for clean in (hook.defuse, recall.defuse):
            out = clean(src)
            self.assertTrue(out.startswith(Q), (clean.__module__, ascii(src), ascii(out)))
            self.assertEqual(clean(out), out, ascii(src))

    def test_letters_and_marks_newer_than_the_macs_python(self):
        for src in ("<%s x>" % OUTLINED, "</%s>" % OUTLINED, "< %s x>" % OUTLINED, "&lt;%s x>" % OUTLINED, "<\u24b8hannel x>", "<\u0897channel x>",
                    "< \U0001cf00/channel>", "<\uffffchannel x>", "<\U0001e030ntml:invoke x>"):
            self.closed(src)
        self.assertIn("<channel", hook.fold_for_scan("<" + OUTLINED))
        self.assertIn("<channel", hook.fold_for_scan("<chan\U00040000nel"))       # a character no Unicode has yet

    def test_more_slashes_and_a_hidden_mark_inside_the_name(self):
        for src in ("<//channel x>", "</ /user>", "&lt;//tool_use>", "<c\u0301hannel x>"):
            self.closed(src)
        for src in ("< c\u0301hannel x>", "< c&#8203;hannel x>", "</ u&#8203;ser>", "<\u2215\u2044channel x>"):
            self.assertTrue(recall.defuse(src).startswith(Q), ascii(src))

    def test_a_sign_like_a_bracket_changes_only_in_front_of_our_own_names(self):
        for sign in ("\u00ab", "\u2264", "\u2770", "&laquo;", "&#8804;"):
            for tail in ("channel x>", "//channel>", "chan&#8203;nel x>", "&#99;hannel x>", "c" + "\uffff" * 200 + "hannel x>"):
                self.assertEqual(recall.defuse("a " + sign + tail), "a " + Q + tail)
            for tail in ("bonjour \u00bb", " 5", " channels", "/b", ""):
                self.assertEqual(recall.defuse("a " + sign + tail), "a " + sign + tail)

    def test_the_owner_check_reads_slashes_as_the_scan_does(self):
        with open(os.path.join(KIT, "hooks", "memory-reflex.py"), encoding="utf-8") as fh:
            mention = re.compile(re.search(r'^CHANNEL_MENTION = re\.compile\(r"(.*)"\)$', fh.read(), re.M).group(1))
        for src in ("<//channel x>", "</ /channel>", "&lt//channel>", "<&#47;/channel>", "<" + OUTLINED):
            self.assertTrue(mention.search(hook.fold_for_scan(src)), ascii(src))
        self.assertIsNone(mention.search(hook.fold_for_scan("a < b // the channel")))
        start = time.process_time()
        mention.search("<" + " " * 32000)
        self.assertLess(time.process_time() - start, 1)

    def test_chronos_and_the_kit_carry_the_same_scan(self):
        chronos = os.path.join(KIT, "..", "apps", "chronos", "lib", "chronos_defuse.py")
        if not os.path.isfile(chronos):
            self.skipTest("the kit on its own")
        with open(chronos, "rb") as a, open(os.path.join(KIT, "hooks", "_talos_tags.py"), "rb") as b:
            self.assertEqual(a.read(), b.read())

    def test_ordinary_text_stays_as_it_is(self):
        for text in ("a < b", "a < b c", "x < 5", "a < \u00e9 b", "<https://example.com>", OUTLINED + " is a word"):
            self.assertEqual(recall.defuse(text), text)


if __name__ == "__main__":
    unittest.main()
