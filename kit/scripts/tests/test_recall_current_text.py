"""#2192: memory search must never print a note's old text. The index keeps the text a note had at the last index run; until the
next run the note may be corrected, deleted, or moved somewhere that is not searched. A hit whose file is gone or no longer
searchable is dropped; a hit whose stored text is no longer in the note shows a line of the note as it is now. The index file is a
real one; only the embedding model (nearest neighbour) is stood in for. Every name and number is made up.

    python3 -m unittest discover -s scripts/tests          (from the kit folder)
"""
import contextlib
import importlib.util
import io
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import types
import unittest

KIT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
OLD = "Dana's door code is 4417 and she lives on Elm Street."
NEW = "Dana's door code is 9820 and she lives on Oak Street."
HEAD = "---\ntitle: Dana\ntype: person\n---\n"
REL = "wiki/people/dana.md"


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = os.path.realpath(tempfile.mkdtemp(prefix="recall-current-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.agent = os.path.join(self.tmp, "agent")
        for d in ("hooks", "scripts", "templates"):
            shutil.copytree(os.path.join(KIT, d), os.path.join(self.agent, d))
        self.put(".talos-version", "version=1\n")
        self.put("wiki/me.md", "---\ntitle: Alex Rivera\ntype: person\n---\n# Alex Rivera\nOwner.\n")
        os.makedirs(os.path.join(self.tmp, "home"))
        self.env = {"PATH": os.environ["PATH"], "HOME": self.tmp + "/home", "XDG_DATA_HOME": self.tmp + "/data",
                    "XDG_STATE_HOME": self.tmp + "/state", "XDG_CONFIG_HOME": self.tmp + "/config", "LANG": "en_US.UTF-8",
                    "PYTHONDONTWRITEBYTECODE": "1", "CLAUDE_PROJECT_DIR": self.agent}

    def put(self, rel, text):
        p = os.path.join(self.agent, rel)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, "w", encoding="utf-8") as fh:
            fh.write(text)
        return p

    def index(self, *rows):
        """rows: (path, heading, stored text), best hit first."""
        self.db = os.path.join(self.agent, ".index", "memory.db")
        os.makedirs(os.path.dirname(self.db), exist_ok=True)
        con = sqlite3.connect(self.db)
        con.execute("CREATE TABLE chunks(id INTEGER PRIMARY KEY, path TEXT, heading TEXT, text TEXT, chunk_hash TEXT)")
        con.executemany("INSERT INTO chunks(path,heading,text) VALUES(?,?,?)", rows)
        con.commit()
        con.close()
        self.put(".index/.last-index-ok", "")
        venv = os.path.join(self.tmp, "data", "talos", "venv")
        os.makedirs(venv + "/bin")
        with open(venv + "/.talos-memory-ok", "w"):
            pass
        with open(venv + "/bin/python", "w") as fh:
            fh.write("#!%s\nimport json,sys,sqlite3\nqs=json.loads(sys.stdin.read())\n"
                     "r=[{'path':p,'heading':h,'score':.8,'distance':.6,'snippet':t[:300]} for p,h,t in "
                     "sqlite3.connect(%r).execute('SELECT path,heading,text FROM chunks ORDER BY id')]\n"
                     "print(json.dumps({'model':'m','batch':{q:r for q in qs}}))\n" % (sys.executable, self.db))
        os.chmod(venv + "/bin/python", 0o755)

    def recall(self, *args):
        r = subprocess.run([sys.executable, "scripts/recall.py", *args], cwd=self.agent, env=self.env, capture_output=True,
                           text=True, timeout=60)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotIn("UNAVAILABLE", r.stdout)
        return r.stdout

    def everywhere(self, query="Dana door code"):
        """Every output form of one search, joined."""
        return "\n".join(self.recall(*a) for a in ((query,), (query, "--json"), (query, "--expand"), ("--batch", query)))

    def row(self, query, rel=REL):
        return next((r for r in json.loads(self.recall(query, "--json"))["results"] if r["file"] == rel), None)


class Recall(Base):
    def test_corrected_note(self):
        self.index((REL, "Dana", OLD))
        self.put(REL, HEAD + "# Dana\n" + NEW + "\n")
        out = self.everywhere()
        self.assertNotIn("4417", out)
        self.assertIn("9820", out)
        self.assertIn("semantic", self.row("Dana door code")["via"])

    def test_corrected_note_that_shares_no_word_with_the_query_shows_a_current_line(self):
        self.index((REL, "Dana", OLD))
        self.put(REL, HEAD + "# Dana\n" + NEW + "\n")
        out = self.everywhere("entry number")
        self.assertNotIn("4417", out)
        self.assertIn("> " + NEW, out)

    def test_deleted_note(self):
        self.index((REL, "Dana", OLD))
        out = self.everywhere()
        self.assertNotIn("4417", out)
        self.assertNotIn(REL, out)

    def test_emptied_note(self):
        self.index((REL, "Dana", OLD))
        self.put(REL, "\n")
        self.assertNotIn(REL, self.everywhere())

    def test_moved_to_personal(self):
        self.index((REL, "Dana", OLD))
        self.put("wiki/personal/dana.md", "# Dana\n" + OLD + "\n")
        out = self.everywhere()
        self.assertNotIn("4417", out)
        self.assertNotIn("dana.md", out)

    def test_indexed_path_that_may_not_be_searched_now(self):
        paths = ["wiki/Personal/d.md", "wiki/examples/d.md", "memory/briefs/d.md", "wiki/d.local.md", "notes/d.md",
                 "wiki/../wiki/personal/d.md"]
        self.index(*[(p, "Dana", OLD) for p in paths])
        for p in paths:
            self.put(p, "# Dana\n" + OLD + "\n")
        self.assertNotIn("4417", self.everywhere())

    def test_note_replaced_by_a_link(self):
        outside = os.path.join(self.tmp, "outside.md")
        with open(outside, "w") as fh:
            fh.write("# Dana\n" + OLD + "\n")
        self.index((REL, "Dana", OLD), ("wiki/linked/dana.md", "Dana", OLD))
        os.makedirs(os.path.join(self.agent, "wiki/people"))
        os.symlink(outside, os.path.join(self.agent, REL))
        self.put("wiki/personal/dana.md", "# Dana\n" + OLD + "\n")
        os.symlink("personal", os.path.join(self.agent, "wiki/linked"))
        self.assertNotIn("4417", self.everywhere())

    def test_old_heading_is_not_shown(self):
        self.index((REL, "Dana was let go", OLD))
        self.put(REL, HEAD + "# Dana\n" + OLD + "\n")
        self.assertNotIn("let go", self.everywhere())

    def test_text_cut_short_or_extended_in_place_is_old_text(self):
        self.index((REL, "Dana", "We will sign the lease"))
        self.put(REL, HEAD + "# Dana\nWe will sign the lease only if the roof is fixed.\n")
        self.assertIn("only if the roof is fixed", self.recall("lease"))
        self.assertEqual(self.row("lease")["chunk"], "")

    def test_unchanged_text_is_still_shown_with_its_heading_and_line(self):
        self.index((REL, "Dana", OLD))
        self.put(REL, HEAD + "# Dana\n\n  " + OLD + "\nA line added later today.\n\n## Other\nMore.\n")
        r = self.row("entry number")
        self.assertEqual((r["chunk"], r["heading"], r["line"]), (OLD, "Dana", 7))

    def test_a_current_section_wins_over_an_old_one_of_the_same_note(self):
        self.index((REL, "Dana", OLD), (REL, "Work", "Runs the front desk on weekdays."))
        self.put(REL, HEAD + "# Dana\n" + NEW + "\n## Work\nRuns the front desk on weekdays.\n")
        r = self.row("entry number")
        self.assertEqual((r["chunk"], r["heading"]), ("Runs the front desk on weekdays.", "Work"))

    def test_pieces_of_one_very_long_line_are_still_shown(self):
        line = " ".join("word%04d" % i for i in range(400))
        self.index((REL, "Dana", line[1200:2400]))
        self.put(REL, HEAD + "# Dana\n" + line + "\n")
        self.assertEqual(self.row("entry number")["chunk"], line[1200:1500].strip())
        self.put(REL, HEAD + "# Dana\n" + line.replace("word0140", "changed!") + "\n")
        self.assertEqual(self.row("entry number")["chunk"], "")


class MemSearch(Base):
    """mem_search.py prints JSON of its own (recall's "Diagnose:" line tells the agent to run it), so it keeps the same rule."""

    def run_search(self, *rows):
        self.index(*rows)
        folder = os.path.join(self.agent, "scripts", "memory")
        saved = dict(sys.modules), list(sys.path), sys.argv, dict(os.environ)
        try:
            os.environ["CLAUDE_PROJECT_DIR"] = self.agent
            sys.path.insert(0, folder)
            for m in ("corpus", "mem_common", "_agent_root", "_talos_layout"):
                sys.modules.pop(m, None)
            sys.argv = ["mem_search.py", "door code"]
            spec = importlib.util.spec_from_file_location("mem_search_2192", os.path.join(folder, "mem_search.py"))
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            db = self.db

            class Conn:            # the vector table needs an extension: every stored chunk is a neighbour here
                def execute(self, sql, args=()):
                    con = sqlite3.connect(db)
                    try:
                        return con.execute("SELECT path, heading, text, 0.6 FROM chunks ORDER BY id").fetchall()
                    finally:
                        con.close()

                def close(self):
                    pass
            mod.M = types.SimpleNamespace(DB_PATH=db, connect=Conn, get_meta=lambda *a: "m", embed_query=lambda *a: [0.0],
                                          serialize=lambda v: b"")
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                self.assertEqual(mod.main(), 0)
            return out.getvalue()
        finally:
            sys.modules.clear()
            sys.modules.update(saved[0])
            sys.path[:] = saved[1]
            sys.argv = saved[2]
            os.environ.clear()
            os.environ.update(saved[3])

    def test_only_current_text_is_printed(self):
        self.put(REL, HEAD + "# Dana\n" + NEW + "\n")
        self.put("wiki/personal/moved.md", "# Dana\n" + OLD + "\n")
        self.put("wiki/kept.md", "# Kept\nThe spare key is with Alex.\n")
        out = self.run_search((REL, "Dana was let go", OLD), ("wiki/gone.md", "Dana", OLD), ("wiki/personal/moved.md", "Dana", OLD),
                              ("wiki/kept.md", "Kept", "The spare key is with Alex."))
        self.assertNotIn("4417", out)
        self.assertNotIn("let go", out)
        got = {r["path"]: r["snippet"] for r in json.loads(out)["results"]}
        self.assertEqual(got, {REL: "", "wiki/kept.md": "The spare key is with Alex."})

    def test_a_change_past_the_printed_part_counts(self):
        tail = "The first line of this note is long enough to fill what is printed. " * 6
        self.put("wiki/kept.md", "# Kept\n" + tail.strip() + "\nThe key is with Sam.\n")
        out = self.run_search(("wiki/kept.md", "Kept", tail.strip() + "\nThe key is with Alex."))
        self.assertEqual(json.loads(out)["results"][0]["snippet"], "")


if __name__ == "__main__":
    unittest.main()
