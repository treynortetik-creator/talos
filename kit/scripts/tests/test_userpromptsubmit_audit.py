"""#2057 step 4: every hook the kit registers on UserPromptSubmit, and what it does on the SDK, where the prompt Claude gets is only a
fixed pointer line and the owner's words arrive through the `read_inbound` tool. A new UserPromptSubmit hook fails this test until it is
listed here with an answer, so nobody adds one that silently sees nothing on the SDK. A row is either covered (and what covers it is
checked to exist) or NOT covered with the number of the issue that tracks it.

    python3 -m unittest discover -s scripts/tests          (from the kit folder)
"""
import json
import os
import re
import unittest

KIT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
REPO = os.path.dirname(KIT)
TEMPLATE = os.path.join(KIT, "templates", "dot-claude", "settings.json")

# script -> (how the SDK is served, what it says)
#   "covered":      the SDK gets the same thing another way; `proof` names the bridge file and the word that must be in it
#   "no-owner-text": the hook never reads the owner's words, so there is nothing to lose on the SDK
#   "not-covered":  a gap on the SDK; the answer must carry the issue number
AUDIT = {
    "memory-reflex.py": ("covered", "the SDK prompt is a pointer line, which the hook skips on purpose; the bridge makes the same lookup in read_inbound, "
                                    "for Main and for threads, from an index it builds itself",
                         ("apps/bridge/src/tools/read-inbound.ts", "pointersFor")),
    "channel-debt.py": ("covered", "the SDK prompt is a pointer line with no <channel> tag, so the hook never arms there; the bridge keeps its own record of the owner messages read "
                                    "and not answered and, at a real turn end, gives the session one more pass, then posts one row (#2058)",
                        ("apps/bridge/src/reply-debt-turn.ts", "debtAtTurnEnd")),
    "claim-gate.py": ("no-owner-text", "hands a queued notice about the agent's own earlier claim to the next turn; it reads no owner text", None),
}


class UserPromptSubmitAudit(unittest.TestCase):
    def registered(self):
        with open(TEMPLATE, encoding="utf-8") as fh:
            d = json.load(fh)
        out = set()
        for entry in d["hooks"]["UserPromptSubmit"]:
            for h in entry["hooks"]:
                out.update(re.findall(r"hooks/([\w-]+\.py)", h["command"]))
        return out

    def test_every_registered_hook_is_audited(self):
        self.assertEqual(self.registered(), set(AUDIT), "a UserPromptSubmit hook was added or removed: list what it does on the SDK in AUDIT")

    def test_every_row_has_a_known_kind(self):
        for name, (kind, answer, _proof) in AUDIT.items():
            self.assertIn(kind, ("covered", "no-owner-text", "not-covered"), name)
            self.assertTrue(answer.strip(), name)

    def test_a_row_that_is_not_covered_names_its_issue(self):
        for name, (kind, answer, _proof) in AUDIT.items():
            if kind == "not-covered":
                self.assertRegex(answer, r"#\d+", name + ": a gap on the SDK must carry the number of the issue that tracks it")
                self.assertNotIn("covered by", answer.lower().replace("not covered by", ""), name)

    def test_a_covered_row_is_backed_by_code_that_exists(self):
        for name, (kind, _answer, proof) in AUDIT.items():
            if kind != "covered":
                continue
            path, word = proof
            full = os.path.join(REPO, path)
            if not os.path.isfile(full):
                self.skipTest("the repository's apps/ folder is not beside this kit (a shipped kit): nothing to check %s against" % path)
            with open(full, encoding="utf-8") as fh:
                self.assertIn(word, fh.read(), "%s says %s covers it, but %s no longer mentions %s" % (name, path, path, word))


if __name__ == "__main__":
    unittest.main()
