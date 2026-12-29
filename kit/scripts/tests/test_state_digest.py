import importlib.util
import json
import os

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

    def test_a_long_live_section_never_takes_the_dates_room(self):
        for name in ("ACTIVE FIVE", "WAITING ON", "BLOCKERS", "FUSES"):
            self.shows_dates("## " + name + "\n" + STEP * 90 + "\n" + DATES, "# " + name + "\n" + ("\n## Item\n" + STEP * 10) * 6 + "\n# HARD DATES\n" + DATE,
                             "## " + name + "\n" + ("\n### Item\n" + STEP * 10) * 6 + "\n" + DATES,
                             "## " + name + "\n" + ("\n### Item\n" + STEP * 10) * 6 + "\n### HARD DATES\n" + DATE)
        self.shows_dates("".join("## " + n + "\n" + STEP * 30 + "\n" for n in ("FUSES", "ACTIVE FIVE", "WAITING ON", "BLOCKERS")) + DATES)


if __name__ == "__main__":
    unittest.main()
