#!/usr/bin/env python3
"""The personal vault's guard terms, found however ordinary text spells them: a name wrapped over two lines, a curly apostrophe, an
accent written as two characters. The real hook (check-vault.py), and the dream cycle's filter that uses the same list.
Run: python3 kit/scripts/tests/test_vault_guard_terms.py"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unicodedata
import unittest

KIT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(KIT, "scripts", "dream"))


class VaultTerms(unittest.TestCase):
    def setUp(self):
        b = self.box = tempfile.mkdtemp(prefix="vault-terms-")
        self.addCleanup(shutil.rmtree, b, True)
        for d in ("home", "agent/wiki", "vault", "cfg/talos"):
            os.makedirs(os.path.join(b, d))
        with open(b + "/cfg/talos/vault-dir", "w") as fh:
            fh.write(b + "/vault\n")

    def terms(self, *terms, **kw):
        with open(self.box + "/vault/_guard-terms.txt", "w", encoding=kw.get("encoding", "utf-8")) as fh:
            fh.write("\n".join(terms) + "\n")

    def verdict(self, text):
        b = self.box
        env = {"PATH": os.environ["PATH"], "HOME": b + "/home", "XDG_CONFIG_HOME": b + "/cfg", "XDG_STATE_HOME": b + "/state",
               "CLAUDE_PROJECT_DIR": b + "/agent", "PYTHONDONTWRITEBYTECODE": "1"}
        call = {"tool_name": "Write", "tool_input": {"file_path": b + "/agent/wiki/x.md", "content": text}, "cwd": b + "/agent"}
        p = subprocess.run([sys.executable, os.path.join(KIT, "hooks", "check-vault.py")], input=json.dumps(call), text=True,
                           capture_output=True, env=env, cwd=b + "/agent", timeout=30)
        return (json.loads(p.stdout).get("hookSpecificOutput") or {}).get("permissionDecision", "allow")

    def test_a_term_wrapped_over_two_lines(self):
        self.terms("Lakeside Clinic")
        self.assertEqual(self.verdict("Out on Friday morning for the appointment at Lakeside\nClinic, back by noon."), "ask")
        self.assertEqual(self.verdict("> Out on Friday for Lakeside\n> Clinic, back by noon."), "ask")

    def test_a_curly_or_straight_apostrophe(self):
        self.terms("Example\u2019s Bakery")
        self.assertEqual(self.verdict("Meet at Example's Bakery."), "ask")
        self.terms("Example's Bakery")
        self.assertEqual(self.verdict("Meet at Example\u2019s Bakery."), "ask")

    def test_a_hyphen_of_any_kind_and_a_line_that_ends_in_one(self):
        import common
        texts = ["with Quill-Vane", "with Quill\u2011Vane", "with Quill\u2010Vane", "with Quill\u2013Vane", "with Quill\u2212Vane",
                 "with Quill-\nVane", "> with Quill-\n> Vane", "with Quill- \r\n  Vane", "# with Quill-\n# Vane", "// Quill\u2010\n// Vane"]
        allowed = ("Quill-\n\nVane", "Quill\n- Vane", "Quill Vane", "Quill-Vanes", "Quill\u2014Vane")
        for n, term in enumerate(("Quill-Vane", "Quill\u2011Vane", "Quill\u2013Vane")):
            self.terms(term)
            f = common.NameFilter([term.lower()])
            # the hook runs as its own process: every text for the first term, one of each kind for the others
            for text in texts:
                if n == 0 or text == texts[1]:
                    self.assertEqual(self.verdict(text), "ask", (term, text))
                self.assertEqual(f.filter_text(text), ("", 1 + text.count("\n")), (term, text))
            for text in allowed:
                if n == 0 or text == allowed[0]:
                    self.assertEqual(self.verdict(text), "allow", (term, text))
                self.assertEqual(f.filter_text(text)[1], 0, (term, text))

    def test_two_edits_of_one_call_are_not_read_as_one_text(self):
        self.terms("Lakeside Clinic")
        self.assertEqual(self.verdict(["by the Lakeside", "Clinic hours"]), "allow")
        self.assertEqual(self.verdict(["one", "Lakeside\nClinic"]), "ask")

    def test_the_dream_filter_reads_a_byte_order_mark_and_a_two_part_accent(self):
        import common
        self.terms("Oakridge", unicodedata.normalize("NFD", "Caf\u00e9 Exemple"), encoding="utf-8-sig")
        f = common.NameFilter(common.name_terms(self.box + "/vault"))
        for text in ("from Oakridge", "at Caf\u00e9 Exemple", "at Cafe\u0301 Exemple", "at Cafe\u0301\nExemple"):
            self.assertEqual(f.filter_text(text)[0], "", text)


if __name__ == "__main__":
    unittest.main()
