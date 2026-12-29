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
        for line in ("- Ada Quill", '"Ada Quill"', "- [ ] Ada Quill"):
            self.check(line, ["Lunch with Ada Quill."], ["Lunch with Ada."])

    def test_a_name_wrapped_inside_a_code_comment(self):
        self.check("Ada Quill", ["# lunch with Ada\n# Quill at noon", "// lunch with Ada\n// Quill at noon", "    # with Ada\n    # Quill",
                                 "/// with Ada\n/// Quill", "x = 1  # with Ada\n       # Quill", "# with Ada\r\n# Quill", "> # with Ada\n> # Quill",
                                 "//with Ada\n//Quill", "x()  //with Ada\n// Quill", "///with Ada\n///Quill"],
                   ["# with Ada\n#\n# Quill", "Ada\n# Quill", "## Ada\n# Quill", "# Ada\n// Quill", "#ada\n#quill", "http://ada\n//quill",
                    "- Ada\n- Quill", "* Ada\n* Quill", "# Ada\n\n# Quill"])
        self.check("Ada Mary Quill", ["# with Ada\n# Mary\n# Quill"])
        self.check("Ada Quill", ["# Ada\nQuill is here"])        # as it was after #2272

    def test_a_listed_accent_typed_without_it(self):
        self.check("Zo\u00eb", ["Lunch with Zoe.", "ZOE came", "Zo\u00eb came", "Zoe\u0308 came"], ["Zoes", "a zoo"])
        self.check("Zoe\u0308 Example", ["Lunch with Zoe Example."])
        self.check("S\u00f8ren \u0141uk", ["Soren Luk came", "S\u00f8ren Luk came"])
        self.check("Wei\u00df", ["Weiss came", "Wei\u00df came"])

    def test_an_accented_name_that_is_an_ordinary_word_without_it(self):
        self.check("Ros\u00e9", ["Ros\u00e9 came"], ["the sun rose"])
        self.check("Th\u1ebf", ["Th\u1ebf came"], ["the plan"])
        self.check("T\u00f4 Th\u1ebf", ["T\u00f4 Th\u1ebf came"], ["back to the plan"])
        self.check("\u0110\u1ed7 Example", ["Do Example came"])


if __name__ == "__main__":
    unittest.main()
