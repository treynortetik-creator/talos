#!/usr/bin/env python3
"""The personal vault's guard terms, second part (#2323): a list line written as a bullet or in quotes, and a listed name in italics, wrapped
inside a code comment, or typed without its accent. The real hook (check-vault.py) and the dream cycle's filter, which reads the same list;
and the ordinary text that must still pass. Every name is made up. Run: python3 kit/scripts/tests/test_vault_guard_spellings.py"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import test_vault_guard_terms as base  # noqa: E402  (also puts scripts/dream on the path)
import common  # noqa: E402


class Spellings(unittest.TestCase):
    setUp, terms, verdict = base.VaultTerms.setUp, base.VaultTerms.terms, base.VaultTerms.verdict

    def check(self, term, asks=(), passes=()):
        """The hook's answer for each text, and the dream filter's with the list read from the same file."""
        self.terms(term)
        names = common.NameFilter(common.name_terms(self.box + "/vault"))
        for text, want in [(t, True) for t in asks] + [(t, False) for t in passes]:
            self.assertEqual(self.verdict(text), "ask" if want else "allow", (term, text))
            self.assertEqual(names.filter_text(text)[1] > 0, want, ("dream", term, text))
            self.assertEqual(names.hits(text), want, ("dream hits", term, text))

    def test_a_list_line_written_as_a_bullet_or_in_quotes(self):
        for line in ("- Ada Quill", "* Ada Quill", "+ Ada Quill", "\u2022 Ada Quill", "  -  Ada Quill  ", "1. Ada Quill", "2) Ada Quill",
                     "- [ ] Ada Quill", '"Ada Quill"', "'Ada Quill'", "\u201cAda Quill\u201d", "\u2018Ada Quill\u2019", "`Ada Quill`",
                     '- "Ada Quill"', "\u2022Ada Quill", "**Ada Quill**", "*Ada Quill*", "_Ada Quill_", "__Ada Quill__", "> Ada Quill", ">Ada Quill",
                     "> - Ada Quill", '"Ada Quill",', "- 'Ada Quill';", "Ada Quill,", '- **"Ada Quill"**,', "* *Ada Quill*", "\t- `Ada Quill` ,"):
            self.check(line, ["Lunch with Ada Quill.", "- Ada Quill", '"Ada Quill"'], ["Lunch with Ada.", "- a bullet", 'a "word"'])

    def test_a_line_with_only_a_mark_guards_nothing(self):
        for line in ("- ", "*", "1. ", '""', '- ""', "- [ ] ", "---", "***", "```", '"', "> ", "\u2022", '"",'):
            self.check(line, passes=["- a point\n* another - one\n---\n1. two", 'an empty "" string, - [ ] a box'])

    def test_what_a_mark_or_a_quote_is_part_of_is_kept(self):
        self.check("-Ada", ["see -Ada here"], ["Ada was here"])
        self.check("3 Quill Lane", ["at 3 Quill Lane"], ["at Quill Lane"])
        self.check("Ada's", ["it is Ada's"], ["Ada was here"])
        self.check("Example Inc.", ["at Example Inc. today"], ["an example in code"])

    def test_a_name_in_underscore_italics(self):
        self.check("Ada Quill", ["Lunch with _Ada Quill_.", "__Ada Quill__ came", "_Lunch with Ada Quill_", "_Ada Quill came_, late",
                                 "Ada _Quill_ came", "_Ada_ Quill came", "Ada **Quill** came", "Ada _Quill", "_a\nb\nc Ada Quill_", "_Ada\nQuill_ came", "the rest is cut off: _Ada Quill"])
        self.check("Quill", ["Lunch with _Quill_.", "_Lunch with Quill_", "_Quill came_", "(__Quill__)", "_Lunch with\nQuill_", "_Lunch (late) with Quill_",
                             "_Quill; late_", "(_Quill came_)", "see._Quill_", "_Lunch with Quill (late)_", "[_Quill came_](x)"])

    def test_an_identifier_still_passes_the_hook(self):
        self.terms("Quill", "Ada Quill")        # the dream filter has always dropped these: there `_` ends a word
        for text in ("quill_count = 1", "my_quill = 1", "_quill = 1", "self._quill, self.type_", "a_quill_b", "ada quill_count",
                     "_quill = 1\nkind = type_", "type_ = _quill", "_quill;\nreturn type_", "f(_quill)\nreturn type_", "_quill(a, type_)",
                     "{ _quill }\ntype_", "_quill[type_]", "return _quill\nif x:\n    return type_", "g(_quill, a)(type_)", "=> _quill, x => type_",
                     "a line with _quill\n\nand another with type_"):
            self.assertEqual(self.verdict(text), "allow", text)

    def test_a_name_wrapped_inside_a_code_comment(self):
        self.check("Ada Quill", ["# lunch with Ada\n# Quill at noon", "// lunch with Ada\n// Quill at noon", "    # with Ada\n    # Quill",
                                 "/// with Ada\n/// Quill", "x = 1  # with Ada\n       # Quill", "# with Ada\r\n# Quill", "> # with Ada\n> # Quill",
                                 "//with Ada\n//Quill", "x()  //with Ada\n// Quill", "///with Ada\n///Quill"],
                   ["# with Ada\n#\n# Quill", "Ada\n# Quill", "## Ada\n# Quill", "# Ada\n// Quill", "#ada\n#quill", "http://ada\n//quill",
                    "- Ada\n- Quill", "* Ada\n* Quill", "# Ada\n\n# Quill"])
        self.check("Ada Mary Quill", ["# with Ada\n# Mary\n# Quill"])
        self.check("Ada Quill", ["# Ada\nQuill is here"])        # as it was after #2272

    def test_the_dream_filter_drops_both_lines_of_a_wrapped_comment(self):
        names = common.NameFilter(["ada quill"])
        self.assertEqual(names.filter_text("one\n# with Ada\n# Quill\ntwo"), ("one\ntwo", 2))
        self.assertEqual(names.filter_text("# one\n# two _three_"), ("# one\n# two _three_", 0))

    def test_a_listed_accent_typed_without_it(self):
        self.check("Zo\u00eb", ["Lunch with Zoe.", "ZOE came", "Zo\u00eb came", "Zoe\u0308 came"], ["Zoes", "a zoo"])
        self.check("Zoe\u0308 Example", ["Lunch with Zoe Example."])
        self.check("S\u00f8ren \u0141uk", ["Soren Luk came", "S\u00f8ren Luk came"])
        self.check("Wei\u00df", ["Weiss came", "Wei\u00df came"])

    def test_a_term_without_an_accent_finds_no_accented_word(self):
        self.terms("Resume Example")
        self.assertEqual(self.verdict("R\u00e9sum\u00e9 Example"), "allow")
        self.terms("Soren")
        self.assertEqual(self.verdict("S\u00f8ren"), "allow")

    def test_an_accented_name_that_is_an_ordinary_word_without_it(self):
        self.check("Ros\u00e9", ["Ros\u00e9 came"], ["the sun rose"])
        self.check("Th\u1ebf", ["Th\u1ebf came"], ["the plan"])
        self.check("T\u00f4 Th\u1ebf", ["T\u00f4 Th\u1ebf came"], ["back to the plan"])
        self.check("\u0110\u1ed7 Example", ["Do Example came"])

    def test_a_list_line_that_is_only_an_accent_matches_nothing_else_and_ends(self):
        self.assertEqual(common.NameFilter(["\u0323"]).filter_text("a b - c."), ("a b - c.", 0))

    def test_letters_of_other_scripts_are_matched_as_listed(self):
        self.check("\u0430\u0439\u0430", ["\u0430\u0439\u0430 x"], ["\u0430\u0438\u0430 x"])

    def test_a_long_text_of_marks_is_quick(self):
        self.terms("Ada Quill")
        for text in ("_a " * 100000, "# a\n" * 100000, "a_ _" * 100000, "> " * 100000, "\n " * 100000, "(_a " * 100000, "_a) " * 100000,
                     "_a (b_ " * 100000, "; " * 100000, "Ada" + " " * 100000, "//" * 100000, "Ada\n" + ">" * 100000):
            self.assertEqual(self.verdict(text), "allow")        # the guard's own time limit would make it ask

    def test_both_copies_of_the_shared_block_are_the_same(self):
        blocks = []
        for path in ("hooks/check-vault.py", "scripts/dream/common.py"):
            with open(os.path.join(base.KIT, path), encoding="utf-8") as fh:
                blocks.append(fh.read().split("\n# ---- one block, ")[1].split("\n# ---- end of the shared block")[0])
        self.assertIn("def term_pattern", blocks[0])
        self.assertEqual(blocks[0], blocks[1])


if __name__ == "__main__":
    unittest.main()
