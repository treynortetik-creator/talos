"""#2194: a memory/STATE.md over the budget must still start the session with HARD DATES. The dates have room set aside before any
other section is placed, and closed rows only get what is left over. Every name is made up.

    python3 scripts/tests/test_state_digest.py          (from the kit folder)
"""
import importlib.util
import json
import os
import random
import shutil
import subprocess
import sys
import tempfile
import unittest

HOOKS = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "hooks")
DATE = "- 2026-12-28 HARDDATE-MARK tax filing\n"
DATES = "## HARD DATES\n" + DATE
CLOSED = "- 2026-12-18 CLOSED-ROW: the old mailing list was exported and archived for good\n"
STEP = "- a step for the spring workshop, still to do, with details\n"


class StateDigest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = os.path.realpath(tempfile.mkdtemp(prefix="state-digest-"))
        cls.agent = os.path.join(cls.tmp, "agent")
        os.makedirs(os.path.join(cls.agent, "memory"))
        shutil.copytree(HOOKS, os.path.join(cls.agent, "hooks"), ignore=shutil.ignore_patterns("__pycache__"))
        cls.env = {k: v for k, v in os.environ.items() if not k.startswith(("TALOS_", "CLAUDE", "CHRONOS_"))}
        cls.env.update(PYTHONDONTWRITEBYTECODE="1", HOME=cls.tmp, XDG_STATE_HOME=os.path.join(cls.tmp, "state"),
                       CLAUDE_PROJECT_DIR=cls.agent)
        # -I and a script run from another folder: the hook finds its own siblings only when they are on the path
        sys.path.insert(0, HOOKS)
        sys.dont_write_bytecode = True
        spec = importlib.util.spec_from_file_location("session_start_2194", os.path.join(HOOKS, "session-start.py"))
        cls.hook = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.hook)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def fit(self, text):
        """The digest of one over-budget STATE.md, straight from read_state."""
        self.assertGreater(len(text), self.hook.MAX_STATE_CHARS, "this case must be over the budget")
        real, self.hook.read_text = self.hook.read_text, lambda _path: text
        try:
            return self.hook.read_state("STATE.md", self.hook.MAX_STATE_CHARS)
        finally:
            self.hook.read_text = real

    def shows_dates(self, *cases):
        for text in cases:
            with self.subTest(text[:90]):
                self.assertIn("HARDDATE-MARK", self.fit(text))

    def closed_under_heading(self, digest, heading):
        if "CLOSED-ROW" in digest:
            self.assertIn(heading, digest[:digest.index("CLOSED-ROW")])

    def test_the_issue_through_the_real_hook(self):
        state = "# STATE\n\n## ACTIVE FIVE\n" + "".join("- bet %d: grow the spring workshop list, next step is the venue call\n" % i for i in range(5))
        state += "\n## FUSES\n- 2026-12-23 visa window shuts\n\n## WAITING ON\n- Acme: signed copy, open since 2026-12-10\n\n## BLOCKERS\n- none\n\n" + DATES
        state += "".join("- 2027-0%d-15 quarterly review with the landlord about the lease terms\n" % i for i in range(1, 7))
        for row in ("was pending with Bo", "was waiting on Bo for the logo; he sent it", "both fuses burned out", "the active five was trimmed",
                    "no blockers left", "moved out of hard dates"):
            with self.subTest(row):
                with open(os.path.join(self.agent, "memory", "STATE.md"), "w", encoding="utf-8") as fh:
                    fh.write(state + "\n## RECENTLY CLOSED\n- 2026-12-18 " + row + "\n" + CLOSED * 27)
                r = subprocess.run([sys.executable, "hooks/session-start.py"], input='{"source":"startup"}', cwd=self.agent, env=self.env,
                                   capture_output=True, text=True, timeout=60)
                digest = json.loads(r.stdout)["hookSpecificOutput"]["additionalContext"]
                for kept in ("HARDDATE-MARK", "2027-06-15", "bet 4", "visa window", "signed copy", "section truncated"):
                    self.assertIn(kept, digest)
                self.closed_under_heading(digest, "## RECENTLY CLOSED")

    def test_closed_headings_that_name_another_section(self):
        for closed in ("## RECENTLY CLOSED\n### December", "## RECENTLY CLOSED\n### Was waiting on others", "## RECENTLY CLOSED\n### Old blockers",
                       "## RECENTLY CLOSED\n### Hard dates that passed", "## RECENTLY CLOSED\n### FUSES", "## RECENTLY CLOSED (fuses, blockers)",
                       "## 6. Recently closed: blockers", "## Closed blockers", "## Closed\n### Was waiting on others", "### RECENTLY CLOSED (old blockers)",
                       "# RECENTLY CLOSED\n## Was closed while waiting on Bo", "# RECENTLY CLOSED\n## December\n### Old blockers"):
            for dates in ("## HARD DATES\n", "## 5. Hard dates\n### Taxes\n", "# HARD DATES\n## Taxes\n"):
                with self.subTest(closed=closed, dates=dates):
                    digest = self.fit("# STATE\n\n## FUSES\n- the visa window\n\n" + dates + DATE + "\n" + closed + "\n" + CLOSED * 40)
                    self.assertIn("HARDDATE-MARK", digest)
                    self.closed_under_heading(digest, closed.split("\n")[0])

    def test_dates_that_come_after_a_long_closed_section(self):
        self.shows_dates(*("# RECENTLY CLOSED\n" + CLOSED * 60 + "\n" + dates + "\n" + DATE for dates in (
            "## HARD DATES", "## \U0001f534 Upcoming hard dates", "## HARD DATES (none closed)", "# HARD DATES", "## Hard dates, fuses and blockers")))
        self.shows_dates("## RECENTLY CLOSED\n" + CLOSED * 60 + "\n## Notes\n### HARD DATES\n" + DATE)

    def test_a_long_live_section_never_takes_the_dates_room(self):
        for name in ("ACTIVE FIVE", "WAITING ON", "BLOCKERS", "FUSES"):
            self.shows_dates("## " + name + "\n" + STEP * 90 + "\n" + DATES, "# " + name + "\n" + ("\n## Item\n" + STEP * 10) * 6 + "\n# HARD DATES\n" + DATE,
                             "## " + name + "\n" + ("\n### Item\n" + STEP * 10) * 6 + "\n" + DATES,
                             "## " + name + "\n" + ("\n### Item\n" + STEP * 10) * 6 + "\n### HARD DATES\n" + DATE)
        self.shows_dates("".join("## " + n + "\n" + STEP * 30 + "\n" for n in ("FUSES", "ACTIVE FIVE", "WAITING ON", "BLOCKERS")) + DATES)

    def test_long_dates_are_cut_short_and_every_part_shows(self):
        later = "- 2027-01-15 a quarterly review with the landlord about the lease\n"
        live = "## ACTIVE FIVE\n" + STEP * 60
        self.shows_dates(live + "\n" + DATES + later * 40, live + "\n## HARD DATES\n### Next year\n" + later * 8 + "\n### This month\n" + DATE,
                         live + "\n## HARD DATES\n### Waiting on Bo\n" + later * 8 + "\n### Taxes\n" + DATE,
                         live + "\n## HARD DATES\n" + DATE.rstrip() + " with a very long note" * 60)
        digest = self.fit(live + "\n" + DATES + later * 40)
        self.assertTrue(all(line in (later.strip(), DATE.strip()) for line in digest.split("\n") if line.startswith("- 202")), "a row was cut in half")

    def test_a_long_list_of_bets_leaves_room_for_the_other_live_sections(self):
        digest = self.fit("## ACTIVE FIVE\n" + ("\n### Bet\n" + STEP * 12) * 5 + "\n## WAITING ON\n- WAIT-MARK\n\n## BLOCKERS\n- BLOCK-MARK\n\n" + DATES)
        for kept in ("WAIT-MARK", "BLOCK-MARK", "HARDDATE-MARK", "### Bet"):
            self.assertIn(kept, digest)

    def test_a_sub_heading_of_a_left_out_closed_section_is_left_out_with_it(self):
        dates = DATES + "- 2027-01-15 a quarterly review\n" * 88
        digest = self.fit(dates + "\n## RECENTLY CLOSED\n" + CLOSED * 12 + "\n### Old blockers\n- ORPHAN-MARK\n")
        self.assertIn("HARDDATE-MARK", digest)
        self.assertNotIn("ORPHAN-MARK", digest)
        self.assertIn("omitted for space: RECENTLY CLOSED", digest)

    def test_any_mix_of_sections_keeps_the_dates(self):
        rng, tried = random.Random(2194), 0
        names = ["ACTIVE FIVE", "FUSES", "WAITING ON", "BLOCKERS", "NOTES", "WAITING ON the bank", "Old ideas"]
        subs = ["Was waiting on others", "Old blockers", "December", "FUSES", "Active five", "Closed in week 3"]
        for _ in range(3000):
            blocks = []
            for name in rng.sample(names, rng.randint(1, 6)):
                blocks.append("## " + name + "\n" + STEP * rng.randint(0, 40) + "".join(
                    "\n### " + rng.choice(subs) + "\n" + STEP * rng.randint(1, 15) for _ in range(rng.randint(0, 5))))
            blocks.append(DATES + STEP * rng.choice([0, 3, 40]))
            blocks.append("## RECENTLY CLOSED\n" + CLOSED * rng.randint(0, 30) + "".join(
                "\n### " + rng.choice(subs) + "\n" + CLOSED * rng.randint(1, 15) for _ in range(rng.randint(0, 3))))
            rng.shuffle(blocks)
            text = "# STATE\n\n" + "\n".join(blocks)
            if len(text) <= self.hook.MAX_STATE_CHARS:
                continue
            tried += 1
            digest = self.fit(text)
            self.assertIn("HARDDATE-MARK", digest, text)
            self.closed_under_heading(digest, "## RECENTLY CLOSED")
            self.assertLessEqual(len(digest.split("\n\n_(omitted for space")[0]), self.hook.MAX_STATE_CHARS)
        self.assertGreater(tried, 2000)


if __name__ == "__main__":
    unittest.main()
