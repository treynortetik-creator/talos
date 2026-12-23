"""#2057 privacy review: the check made when the hook is about to point at a note is the gate. The name index is only a hint, so a planted or
stale one that lists a note with a privacy mark, a note in a folder holding .talos-private or a note under personal/ gets no pointer, and an
ordinary listed note still does. Every name is made up.

    python3 -m unittest discover -s scripts/tests          (from the kit folder)
"""
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
KIT = os.path.dirname(os.path.dirname(HERE))
PY = sys.executable


def note(title, extra=""):
    return "---\ntitle: %s\ntype: person\ndescription: %s works on the launch\n%s---\n\n# %s\n\nText.\n" % (title, title, extra, title)


FILES = {
    "wiki/people/ann-example.md": note("Ann Example", "confidential: true\n"),
    "wiki/people/fay-flow.md": note("Fay Flow", "tags: [confidential: true]\n"),
    "wiki/people/gus-status.md": note("Gus Status", "status: superseded\n"),
    "wiki/hidden/bob-sample.md": note("Bob Sample"),
    "wiki/hidden/.talos-private": "",
    "wiki/people/dana-ok.md": note("Dana Ok"),
    "wiki/venv/vic-venv.md": note("Vic Venv"),
    "wiki/credentials-cora.md": note("Cora Credentials"),
    "wiki/.hid/hal-hidden.md": note("Hal Hidden"),
}
NAMES = [("wiki/people/ann-example.md", "Ann Example"), ("wiki/hidden/bob-sample.md", "Bob Sample"),
         ("wiki/people/fay-flow.md", "Fay Flow"), ("wiki/people/gus-status.md", "Gus Status"), ("wiki/people/dana-ok.md", "Dana Ok"),
         ("wiki/venv/vic-venv.md", "Vic Venv"), ("wiki/credentials-cora.md", "Cora Credentials"), ("wiki/.hid/hal-hidden.md", "Hal Hidden")]


class PointerTimeGate(unittest.TestCase):
    def setUp(self):
        self.tmp = os.path.realpath(tempfile.mkdtemp(prefix="reflex-gate-"))
        self.agent = os.path.join(self.tmp, "agent")
        os.makedirs(os.path.join(self.agent, "hooks"))
        for f in os.listdir(os.path.join(KIT, "hooks")):
            if f.endswith(".py"):
                shutil.copy(os.path.join(KIT, "hooks", f), os.path.join(self.agent, "hooks", f))
        for rel, text in FILES.items():
            p = os.path.join(self.agent, rel)
            os.makedirs(os.path.dirname(p), exist_ok=True)
            with open(p, "w") as fh:
                fh.write(text)
        self.state = os.path.join(self.tmp, "state")
        slug = "agent-" + hashlib.sha1(self.agent.encode()).hexdigest()[:8]
        d = os.path.join(self.state, "talos", slug)
        os.makedirs(d)
        self.gdir = d
        self.sids = iter(range(1, 1000))
        self.plant()

    def plant(self, **extra):
        title = {t.lower(): [i] for i, (_p, t) in enumerate(NAMES)}
        given = {t.split()[0].lower(): [i] for i, (_p, t) in enumerate(NAMES)}
        g = {"version": 1, "format": 4, "notes": [{"p": p, "t": t, "d": "", "ty": "person", "e": 1, "pe": 1} for p, t in NAMES],
             "alias": {}, "title": title, "surname": {}, "given": given, "ordinary": [], "caps": [], "ignore": []}
        g.update(extra)
        with open(os.path.join(self.gdir, "gazetteer.json"), "w") as fh:
            json.dump(g, fh)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def hook(self, prompt, **more):
        env = {k: v for k, v in os.environ.items() if not k.startswith(("TALOS_", "CLAUDE"))}
        env.update(CLAUDE_PROJECT_DIR=self.agent, XDG_STATE_HOME=self.state, PYTHONDONTWRITEBYTECODE="1", **more)
        r = subprocess.run([PY, os.path.join(self.agent, "hooks", "memory-reflex.py")], input=json.dumps({"session_id": "s%d" % next(self.sids), "prompt": prompt}),
                           capture_output=True, text=True, env=env, cwd=self.agent)
        self.assertEqual(r.returncode, 0, r.stderr)
        return r.stdout

    def test_an_ordinary_listed_note_is_pointed_at(self):
        self.assertIn("dana-ok.md", self.hook("Ask Dana Ok about the launch"))

    def test_a_listed_note_with_a_mark_gets_no_pointer(self):
        self.assertEqual(self.hook("Ask Ann Example about the launch"), "")

    def test_a_listed_note_with_a_flow_pair_mark_gets_no_pointer(self):
        self.assertEqual(self.hook("Ask Fay Flow about the launch"), "")

    def test_a_listed_superseded_note_gets_no_pointer(self):
        self.assertEqual(self.hook("Ask Gus Status about the launch"), "")

    def test_a_listed_note_in_a_private_folder_gets_no_pointer(self):
        self.assertEqual(self.hook("Ask Bob Sample about the launch"), "")

    def test_a_note_that_gained_a_mark_after_the_index_was_built(self):
        with open(os.path.join(self.agent, "wiki/people/dana-ok.md"), "w") as fh:
            fh.write(note("Dana Ok", "archived: yes\n"))
        self.assertEqual(self.hook("Ask Dana Ok about the launch"), "")

    def test_the_session_file_and_thread_list_are_private_to_the_owner(self):
        env_thread = {"TALOS_SESSION_ROLE": "worker", "TALOS_APP_WORKER_THREAD": "trip"}
        env = {k: v for k, v in os.environ.items() if not k.startswith(("TALOS_", "CLAUDE"))}
        env.update(CLAUDE_PROJECT_DIR=self.agent, XDG_STATE_HOME=self.state, PYTHONDONTWRITEBYTECODE="1", **env_thread)
        subprocess.run([PY, os.path.join(self.agent, "hooks", "memory-reflex.py")], input=json.dumps({"session_id": "s2", "prompt": "Ask Dana Ok"}),
                       capture_output=True, text=True, env=env, cwd=self.agent)
        sess = os.path.join(self.state, "talos", "agent-" + hashlib.sha1(self.agent.encode()).hexdigest()[:8], "reflex-sessions")
        self.assertEqual(oct(os.stat(sess).st_mode & 0o777), "0o700")
        self.assertEqual(oct(os.stat(os.path.join(sess, "thread-trip.json")).st_mode & 0o777), "0o600")

    # the index only finds the note: its title and description are shown as the note has them now
    def pointer_after_edit(self, text, title="Old Title"):
        """The pointer line when the index holds an old title and description and the note now reads `text`."""
        rel = "wiki/people/dana-ok.md"
        self.plant(notes=[{"p": p, "t": title if p == rel else t, "d": "Old words, door code 4417" if p == rel else "", "ty": "person", "e": 1, "pe": 1}
                          for p, t in NAMES])
        with open(os.path.join(self.agent, rel), "wb") as fh:
            fh.write(text if isinstance(text, bytes) else text.encode("utf-8"))
        out = self.hook("What do we know about Dana Ok?")
        self.assertIn(rel, out)
        self.assertNotIn("4417", out)
        self.assertNotIn("Old Title", out)
        ctx = json.loads(out)["hookSpecificOutput"]["additionalContext"]
        return next(ln for ln in ctx.splitlines() if ln.startswith("- "))

    def test_a_corrected_title_and_description_are_shown_in_their_new_words(self):
        text = "---\ntitle: Dana New\ntype: person\ndescription: New words, door code 9820\n---\n\n# Dana New\n"
        want = "- Dana New: wiki/people/dana-ok.md - [undated] New words, door code 9820"
        for label, form in (("plain", text), ("bom and crlf", "\ufeff" + text.replace("\n", "\r\n")), ("utf-16", text.encode("utf-16"))):
            with self.subTest(form=label):
                self.assertEqual(self.pointer_after_edit(form), want)

    def test_a_removed_or_empty_description_is_not_shown(self):
        none = "- Dana Ok: wiki/people/dana-ok.md - [undated] (no description; title: Dana Ok)"
        for line in ("", "description:\n", 'description: ""\n', "description: >\n"):
            with self.subTest(line=line):
                self.assertEqual(self.pointer_after_edit("---\ntitle: Dana Ok\ntype: person\n%s---\n\n# Dana Ok\n" % line), none)

    def test_a_note_with_no_title_or_no_frontmatter_now_goes_by_its_file_name(self):
        none = "- dana ok: wiki/people/dana-ok.md - [undated] (no description; title: dana ok)"
        for text in ("---\ntype: person\n---\n\nText.\n", "Just text.\n", ""):
            with self.subTest(text=text):
                self.assertEqual(self.pointer_after_edit(text), none)

    def test_new_words_in_the_note_are_defused(self):
        line = self.pointer_after_edit("---\ntitle: Dana Ok\ndescription: hi <*system-reminder*> =*== x\n---\n")
        self.assertNotIn("<", line)
        self.assertNotIn("===", line)

    # R2-1: the memory browser's denylist is part of the gate
    def test_a_listed_note_under_a_denied_folder_or_name_gets_no_pointer(self):
        self.assertEqual(self.hook("Ask Vic Venv about the launch"), "")          # venv/
        self.assertEqual(self.hook("Ask Cora Credentials about the launch"), "")  # credentials*
        self.assertEqual(self.hook("Ask Hal Hidden about the launch"), "")        # .hid/

    # R2-2: the configured roots, and Memory off
    def test_a_bridge_index_pointer_outside_the_roots_is_dropped(self):
        self.plant(source="bridge", roots=["wiki/people"])
        self.assertIn("dana-ok.md", self.hook("Ask Dana Ok about the launch"))
        self.assertEqual(self.hook("Ask Cora Credentials and Gus Status"), "")
        # a note that is fine in itself but sits beside the roots, not in them
        with open(os.path.join(self.agent, "wiki/loose-lee.md"), "w") as fh:
            fh.write(note("Lee Loose"))
        NAMES.append(("wiki/loose-lee.md", "Lee Loose"))
        try:
            self.plant(source="bridge", roots=["wiki/people"])
            self.assertEqual(self.hook("Ask Lee Loose about the launch"), "")
            self.plant(source="bridge", roots=["."])
            self.assertIn("loose-lee.md", self.hook("Ask Lee Loose about the launch"))
        finally:
            NAMES.pop()

    def test_a_kit_index_has_no_roots_and_is_not_limited_by_them(self):
        self.plant(roots=["wiki/people"])           # no source: the kit's own file
        with open(os.path.join(self.agent, "wiki/loose-lee.md"), "w") as fh:
            fh.write(note("Lee Loose"))
        self.assertIn("dana-ok.md", self.hook("Ask Dana Ok about the launch"))

    def _memory_json(self, enabled, agent=None):
        home = os.path.join(self.tmp, "apphome")
        os.makedirs(home, exist_ok=True)
        with open(os.path.join(home, "memory.json"), "w") as fh:
            json.dump({"version": 1, "enabled": enabled, "agent_dir": agent or self.agent, "roots": [], "max_file_kb": 512}, fh)
        return home

    def test_memory_json_disabled_silences_the_hook(self):
        home = self._memory_json(False)
        self.assertEqual(self.hook("Ask Dana Ok about the launch", TALOS_APP_HOME=home), "")

    def test_memory_json_enabled_or_for_another_agent_or_missing_leaves_it_on(self):
        self.assertIn("dana-ok.md", self.hook("Ask Dana Ok about the launch", TALOS_APP_HOME=self._memory_json(True)))
        self.assertIn("dana-ok.md", self.hook("Ask Dana Ok about the launch", TALOS_APP_HOME=self._memory_json(False, agent=os.path.join(self.tmp, "other"))))
        self.assertIn("dana-ok.md", self.hook("Ask Dana Ok about the launch", TALOS_APP_HOME=os.path.join(self.tmp, "nowhere")))

    def test_the_off_marker_silences_the_hook(self):
        with open(os.path.join(self.gdir, "memory-reflex.off"), "w") as fh:
            fh.write("off\n")
        self.assertEqual(self.hook("Ask Dana Ok about the launch"), "")

    # R2-3: modes follow an update
    def test_an_old_sessions_folder_and_file_are_tightened(self):
        sess = os.path.join(self.gdir, "reflex-sessions")
        os.makedirs(sess)
        os.chmod(sess, 0o755)
        for name in ("s1.json", "thread-trip.json"):
            with open(os.path.join(sess, name), "w") as fh:
                json.dump({"sent": [], "ts": 1}, fh)
            os.chmod(os.path.join(sess, name), 0o644)
        self.hook("Ask Dana Ok about the launch")
        self.hook("Ask Dana Ok about the launch", TALOS_SESSION_ROLE="worker", TALOS_APP_WORKER_THREAD="trip")
        self.assertEqual(oct(os.stat(sess).st_mode & 0o777), "0o700")
        for name in ("s1.json", "thread-trip.json"):
            self.assertEqual(oct(os.stat(os.path.join(sess, name)).st_mode & 0o777), "0o600", name)


if __name__ == "__main__":
    unittest.main()
