"""#2047 claim 3: wiki-lint --hide-private hides a row that names a private note by a variant of its name, title, alias or a [[link]]."""
import os
import shutil
import sys
import tempfile
import unicodedata
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from test_note_privacy_paths import PY, SCRIPTS, put, run, fm   # noqa: E402


class LintHidesNameVariants(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="failclosed-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.wiki = os.path.join(self.tmp, "wiki")
        put(self.wiki, "secret-plan.md", fm("Harbor Ledger Plan", "project", "confidential: true\naliases: [Old Ledger, \"Tide Table\"]\n") + "# Plan\n")
        put(self.wiki, "cafe-secret.md", "")
        os.remove(os.path.join(self.wiki, "cafe-secret.md"))
        nfd = unicodedata.normalize("NFD", "café-hidden")
        put(self.wiki, nfd + ".md", fm("Cafe Hidden", "project", "archived: true\n") + "# Cafe\n")
        put(self.wiki, "open-note.md", fm("Open Note") + "# Open\nNo links.\n")

    def lint(self):
        r = run([PY, os.path.join(SCRIPTS, "wiki-lint.py"), self.wiki, "--hide-private"])
        return r.stdout

    def link_from(self, n, target):
        put(self.wiki, "pub-%d.md" % n, fm("Pub %d" % n, "concept") + "# Pub\nSee [[open-note]] and [[%s]].\n" % target)

    def test_a_broken_link_row_naming_a_private_note_is_hidden(self):
        variants = ["Secret-Plan", "SECRET-PLAN", "secret plan", "secret_plan", "secret\u2013plan", "secret\u2014plan",
                    "Harbor Ledger Plan", "harbor ledger plan", "Old Ledger", "tide table",
                    "caf\u00e9-hidden", "CAF\u00c9-HIDDEN", "Cafe Hidden", "secret-plan.md", "wiki/secret-plan"]
        put(self.wiki, "aaa-control.md", fm("Aaa Control", "concept") + "# Pub\nSee [[open-note]] and [[Unrelated Thing]].\n")
        self.assertIn("[[Unrelated Thing]]", self.lint())               # an ordinary broken link is still reported
        for i, v in enumerate(variants):           # one variant per run: the report lists at most 12 rows of a kind
            with self.subTest(variant=v):
                self.link_from(i, v)
                out = self.lint()
                self.assertNotIn("[[%s]]" % v, out)
                os.remove(os.path.join(self.wiki, "pub-%d.md" % i))

    def test_a_link_inside_a_message_is_hidden(self):
        put(self.wiki, "mover.md", fm("Mover", "concept", "superseded_by: [[SECRET-PLAN]]\n").replace("status: living", "status: superseded") + "# M\nSee [[open-note]] [[mover]].\n")
        put(self.wiki, "mover-two.md", fm("Mover Two", "concept", "supersedes: [[Harbor Ledger Plan]]\n") + "# M\nSee [[open-note]].\n")
        put(self.wiki, "mover-three.md", fm("Mover Three", "concept", "supersedes: [[Unrelated Thing]]\n") + "# M\nSee [[open-note]].\n")
        out = self.lint()
        self.assertIn("[[Unrelated Thing]]", out)
        self.assertNotIn("SECRET-PLAN", out)
        self.assertNotIn("Harbor Ledger Plan", out)


class CommaTitles(unittest.TestCase):
    """R1-4: a title or alias with a comma is one name, not two."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="failclosed-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.wiki = os.path.join(self.tmp, "wiki")
        put(self.wiki, "plan-x.md", fm("Budget, 2026", "project", 'confidential: true\naliases:\n  - "Costs, Q1"\n  - Tide Table\n') + "# Plan\n")
        put(self.wiki, "plan-y.md", fm("Plan Y", "project", "confidential: true\naliases: [Old Ledger, Tide Chart]\n") + "# Plan\n")
        put(self.wiki, "budget.md", fm("Budget", "concept") + "# Budget\nNothing links here.\n")
        put(self.wiki, "costs.md", fm("Costs", "concept") + "# Costs\nNothing links here.\n")

    def keys(self, name):
        sys.path.insert(0, SCRIPTS)
        try:
            import _notepriv
        finally:
            sys.path.remove(SCRIPTS)
        return _notepriv.name_keys(os.path.join(self.wiki, name))

    def test_a_title_with_a_comma_is_one_key(self):
        k = self.keys("plan-x.md")
        self.assertIn("budget,-2026", k)
        self.assertIn("costs,-q1", k)
        self.assertIn("tide-table", k)
        self.assertNotIn("budget", k)
        self.assertNotIn("costs", k)
        self.assertNotIn("2026", k)

    def test_an_inline_alias_list_is_still_split(self):
        k = self.keys("plan-y.md")
        self.assertTrue({"old-ledger", "tide-chart"} <= k, k)

    def test_lint_still_lists_the_public_notes_with_those_short_names(self):
        out = run([PY, os.path.join(SCRIPTS, "wiki-lint.py"), self.wiki, "--hide-private"]).stdout
        self.assertRegex(out, r"(?m)^   budget$")
        self.assertRegex(out, r"(?m)^   costs$")
        self.assertNotIn("plan-x", out)


if __name__ == "__main__":
    unittest.main()
