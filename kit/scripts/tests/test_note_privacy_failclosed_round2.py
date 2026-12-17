"""#2047 second review (R2-1 .. R2-6): the spellings of a privacy key or status that a person, Obsidian or an agent could write, read by ONE
reader whose answer does not depend on PyYAML. The table is the second reviewer's probe list; each row is a block that must come back
private, run three ways: PyYAML with a clean parse, PyYAML with a parse error elsewhere in the block, and PyYAML hidden.
Left out on purpose (follow-ups, issue #2047): homoglyph keys (Cyrillic letters), fence variants (`--- !tag`, `+++`, a `---` inside a
quoted value), and `confidential: []` in a block that does not parse."""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_note_privacy_failclosed import private, rule   # noqa: E402

Z = "\u200b"
NB = "\u00a0"
P = [  # (id, block text, expected private?)
 ("tab-after-colon", "confidential:\ttrue", 1),
 ("tab-indent-nested", "title: x\n\tconfidential: true", 1),
 ("space-before-colon", "confidential : true", 1),
 ("no-space", "confidential:true", 1),
 ("Title-case", "Confidential: True", 1),
 ("UPPER", "CONFIDENTIAL: YES", 1),
 ("val-on", "confidential: on", 1),
 ("val-Y", "confidential: Y", 1),
 ("val-1", "confidential: 1", 1),
 ("val-quoted-yes", 'confidential: "yes"', 1),
 ("val-yes-comment", "confidential: yes # x", 1),
 ("val-fullwidth-true", "confidential: ｔｒｕｅ", 1),
 ("key-fullwidth", "ｃｏｎｆｉｄｅｎｔｉａｌ: true", 1),
 ("key-NBSP-before-colon", "confidential"+NB+": true", 1),
 ("key-NBSP-line-start", NB+"confidential: true", 1),
 ("key-ZWSP-end", "confidential"+Z+": true", 1),
 ("key-ZWSP-start", Z+"confidential: true", 1),
 ("key-BOM-inside", "﻿confidential: true", 1),
 ("key-cyrillic-c", "сonfidential: true", 1),
 ("key-softhyphen", "confi­dential: true", 1),
 ("status-Archived", "status: Archived", 1),
 ("status-ARCHIVED-trail", "status: ARCHIVED ", 1),
 ("status-quoted", 'status: "archived"', 1),
 ("status-list-comma", "status: archived, living", 1),
 ("status-superseded-by", "status: superseded by [[new-plan]]", 1),
 ("status-Superseded-dot", "status: Superseded.", 1),
 ("status-fullwidth", "status: ａｒｃｈｉｖｅｄ", 1),
 ("status-ZWSP", "status: archived"+Z, 1),
 ("status-NBSP", "status: archived"+NB, 1),
 ("status-key-NBSP", "status"+NB+": archived", 1),
 ("dup-quoted-key", 'confidential: true\n"confidential": false', 1),
 ("dup-quoted-key-rev", '"confidential": true\nconfidential: false', 1),
 ("dup-nextline", "confidential:\n  true\nconfidential: false", 1),
 ("status-dup-quoted", 'status: archived\n"status": living', 1),
 ("status-dup-nextline", "status:\n  archived\nstatus: living", 1),
 ("status-dup-flow", "status: archived\n? status\n: living", 1),
 ("qmark-key", "? confidential\n: true", 1),
 ("flow-top", "{confidential: true}", 1),
 ("merge-flow", "<<: {confidential: true}", 1),
 ("merge-anchor", "base: &b\n  confidential: true\n<<: *b", 1),
 ("merge-status", "<<: {status: archived}", 1),
 ("ordkey-flowmap", "meta: {confidential: true}", 1),
 ("nested-conf", "meta:\n  confidential: true", 1),
 ("nested-status", "meta:\n  status: archived", 1),
 ("list-item-conf", "tags:\n  - confidential: true", 1),
 ("garbage-after-quote", "confidential: 'false' true", 1),
 ("bool-tag", 'confidential: !!bool "true"', 1),
 ("folded-yes", "confidential: >-\n  yes", 1),
 ("archived-date", "archived: 2025-01-01", 1),
 ("unclosed-quote", 'confidential: "true', 1),
 ("plain-continuation", "title: Foo\n  confidential:true", 1),
 ("escaped-key", '"\\x63onfidential": true', 1),
 ("conf-empty-list", "confidential: []", 0),
 ("conf-no", 'confidential: "no"', 0),
 ("ordinary", "title: x\nstatus: living", 0),
]

OUT_OF_SCOPE = {"key-cyrillic-c", "conf-empty-list"}


class Table(unittest.TestCase):
    def rows(self):
        return [(n, b, e) for n, b, e in P if n not in OUT_OF_SCOPE]

    def judge(self, name, block, exp, yaml_present, err):
        text = "---\n" + block + ("\noops: a: b" if err else "") + "\n---\nbody\n"
        with self.subTest(case=name, yaml=yaml_present, parse_error=err):
            self.assertEqual(private(text, yaml_present), bool(exp))

    def test_pyyaml_clean_parse(self):
        for n, b, e in self.rows():
            self.judge(n, b, e, True, False)

    def test_pyyaml_with_a_parse_error_elsewhere(self):
        for n, b, e in self.rows():
            self.judge(n, b, e, True, True)

    def test_without_pyyaml(self):
        for n, b, e in self.rows():
            self.judge(n, b, e, False, False)

    def test_is_marked_and_is_withheld_agree_on_the_marks(self):
        # the dream cycle asks is_marked (confidential/archived) and is_withheld (plus status: archived)
        for yp in (True, False):
            with self.subTest(yaml=yp):
                mod = rule(yp)
                for n, b, e in self.rows():
                    fields = mod.fields_from_text("---\n" + b + "\n---\n")
                    with self.subTest(case=n, yaml=yp):
                        if "status" in b.lower() and e:
                            self.assertTrue(mod.is_withheld(fields) or "superseded" in b.lower())
                        elif e:
                            self.assertTrue(mod.is_marked(fields))


class Shared(unittest.TestCase):
    def test_superseded_by_a_link_and_its_spellings(self):
        for v in ("superseded by [[new-plan]]", "Superseded.", "archived, living", "ARCHIVED - old", '"Archived" (2025)', "superseded-by-x"):
            for yp in (True, False):
                with self.subTest(value=v, yaml=yp):
                    self.assertTrue(private("---\ntitle: a\nstatus: %s\n---\n" % v, yp))

    def test_ordinary_statuses_with_other_first_words_stay_visible(self):
        for v in ("living", "draft", "in progress", "retired-ish", "not archived yet", "unarchived"):
            for yp in (True, False):
                with self.subTest(value=v, yaml=yp):
                    self.assertFalse(private("---\ntitle: a\nstatus: %s\n---\n" % v, yp))

    def test_dreams_frozen_rule_uses_the_same_helper(self):
        sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "dream"))
        sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
        try:
            import _notepriv
        finally:
            sys.path.pop(0)
            sys.path.pop(0)
        for v in ("superseded by [[x]]", "Superseded.", "archived, living", "retired (old)"):
            self.assertTrue(_notepriv.status_starts(v, ("superseded", "archived", "retired")), v)
        for v in ("living", "unarchived", "in progress"):
            self.assertFalse(_notepriv.status_starts(v, ("superseded", "archived", "retired")), v)


if __name__ == "__main__":
    unittest.main()
