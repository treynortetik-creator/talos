"""#2021: every path that pushes a note into a conversation, a brief, a report or a notification on its own leaves out a confidential or
archived note, and a note that is only ordinary is still there. One case per path: a `confidential: true` note, an `archived: true`
note (and some odder spellings of the same), an ordinary control note. Direct questions (recall.py, wiki-search) are NOT changed and
are not tested here. Also the BOM readers (#2017 R1-3). Every name is made up.

    python3 -m unittest discover -s scripts/tests          (from the kit folder)
"""
import contextlib
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

SCRIPTS = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
KIT = os.path.dirname(SCRIPTS)
HOOKS = os.path.join(KIT, "hooks")
PY = sys.executable


def clean_env(**extra):
    env = {k: v for k, v in os.environ.items() if not k.startswith(("TALOS_", "CLAUDE")) and k != "PYTHONPATH"}
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    env.update(extra)
    return env


def put(base, rel, text, raw=None):
    p = os.path.join(base, rel)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "wb") as fh:
        fh.write(raw if raw is not None else text.encode("utf-8"))
    return p


RULE_LINE = "talos: note-privacy rule missing (hooks/_talos_noteprivacy.py); private-note filtering failed closed; reinstall the kit"


def lone_copy(base, *names):
    """Scripts copied with the privacy helper but WITHOUT hooks/_talos_noteprivacy.py: the rule cannot be loaded."""
    d = os.path.join(base, "lone", "scripts")
    os.makedirs(d, exist_ok=True)
    for n in ("_notepriv.py",) + names:
        shutil.copy(os.path.join(SCRIPTS, n), d)
    return d


def fm(title, typ="project", extra=""):
    return "---\ntitle: %s\ntype: %s\nstatus: living\n%s---\n" % (title, typ, extra)


# the private spellings every path must catch, and the one ordinary note that must survive
PRIVATE = {
    "fenna-orchard": fm("Fenna Orchard", extra="confidential: true\n"),
    "harbor-lantern": fm("Harbor Lantern", extra="archived: true\n"),
    "tern-quarry": fm("Tern Quarry", extra='confidential: "yes"\n'),          # a quoted yes still means yes
}
CONTROL = "quartz-loom"


class Wiki:
    """A throwaway wiki: a control project, private projects, and ordinary notes that link to all of them."""

    def __init__(self, extra_private=None):
        self.tmp = tempfile.mkdtemp(prefix="privpaths-")
        self.wiki = os.path.join(self.tmp, "wiki")
        names = [CONTROL] + sorted(PRIVATE)
        put(self.wiki, CONTROL + ".md", fm("Quartz Loom") + "# Quartz Loom\nA small weaving project.\n")
        for n, text in sorted((extra_private or PRIVATE).items()):
            put(self.wiki, n + ".md", text + "# %s\nA short private note.\n" % n)
        for i in range(4):         # four referrers each, so a thin note is a hole the slate would pick
            body = " ".join("[[%s]]" % n for n in names + list((extra_private or {}).keys()))
            put(self.wiki, "ref-%d.md" % i, fm("Ref %d" % i, "concept") + "# Ref %d\nSee %s and [[ref-%d]].\n" % (i, body, (i + 1) % 4))

    def close(self):
        shutil.rmtree(self.tmp, ignore_errors=True)


def run(args, cwd=None, env=None, stdin=None):
    return subprocess.run(args, capture_output=True, text=True, cwd=cwd, env=env or clean_env(), input=stdin, timeout=120)


class DeepDiveSlate(unittest.TestCase):
    """Path 1: scripts/deep-dive-select.py (and the weekly wiki check that prints it)."""

    def setUp(self):
        self.w = Wiki()
        put(self.w.wiki, "solo-ember.md", fm("Solo Ember") + "# Solo Ember\nOnly a private note links here.\n")
        put(self.w.wiki, "fenna-orchard.md", PRIVATE["fenna-orchard"] + "# Fenna Orchard\nSee [[solo-ember]].\n")
        put(self.w.wiki, "personal/diary-page.md", fm("Diary Page") + "# Diary Page\nSee [[quartz-loom]].\n")
        self.addCleanup(self.w.close)

    def rows(self):
        r = run([PY, os.path.join(SCRIPTS, "deep-dive-select.py"), self.w.wiki, "--json", "--n", "20"])
        self.assertEqual(r.returncode, 0, r.stderr)
        d = json.loads(r.stdout)
        return [x["slug"] for x in d["picked"] + d["shortlist"]], r.stdout

    def test_private_notes_are_not_offered_and_the_control_is(self):
        slugs, raw = self.rows()
        self.assertIn(CONTROL, slugs)
        for n in list(PRIVATE) + ["solo-ember", "diary-page"]:
            self.assertNotIn(n, slugs, n)
            self.assertNotIn(n.replace("-", " "), raw.lower(), n)       # nor as a dangling target or a title

    def test_the_text_slate_names_none_either(self):
        r = run([PY, os.path.join(SCRIPTS, "deep-dive-select.py"), self.w.wiki])
        self.assertIn("Quartz Loom", r.stdout)
        for n in ("Fenna Orchard", "Harbor Lantern", "Tern Quarry", "Solo Ember", "Diary Page"):
            self.assertNotIn(n, r.stdout)

    def test_a_note_after_a_byte_order_mark_still_has_its_type(self):
        # a decision note is not something a crawl can deepen; after a BOM it used to read as typeless and get offered
        put(self.w.wiki, "bom-decision.md", "", raw=b"\xef\xbb\xbf---\ntitle: Bom Decision\ntype: decision\n---\n# Bom Decision\nshort\n")
        put(self.w.wiki, "crlf-decision.md", "", raw=b"---\r\ntitle: Crlf Decision\r\ntype: decision\r\n---\r\n# Crlf Decision\r\nshort\r\n")
        put(self.w.wiki, "ref-9.md", fm("Ref 9", "concept") + "See [[bom-decision]] [[crlf-decision]] [[bom-decision]].\n")
        slugs, _ = self.rows()
        self.assertNotIn("bom-decision", slugs)
        self.assertNotIn("crlf-decision", slugs)


class WeeklyCheckReport(unittest.TestCase):
    """Path 1, the notification: scripts/weekly-wiki-check.sh prints the lint report and the top of the slate to the owner unasked."""

    def test_the_report_names_no_private_note(self):
        w = Wiki()
        self.addCleanup(w.close)
        agent = w.tmp
        os.symlink(SCRIPTS, os.path.join(agent, "scripts"))
        os.symlink(HOOKS, os.path.join(agent, "hooks"))
        put(agent, ".talos-version", "0\n")
        put(w.wiki, "_index.md", "# Index\n" + "".join("- [[%s]]\n" % n for n in [CONTROL] + sorted(PRIVATE)))
        put(w.wiki, "orphan-private.md", fm("Orphan Private", "concept", "confidential: true\n") + "# Orphan Private\nNothing links here.\n")
        put(w.wiki, "orphan-control.md", fm("Orphan Control", "concept") + "# Orphan Control\nNothing links here either.\n")
        r = run(["bash", os.path.join(agent, "scripts", "weekly-wiki-check.sh")], cwd=agent, env=clean_env(HOME=agent))
        out = r.stdout + r.stderr
        self.assertEqual(r.returncode, 0, out)
        self.assertIn("Quartz Loom", out)                         # the slate still shows the ordinary project
        self.assertIn("orphan-control", out)                      # and the lint still names an ordinary orphan
        for n in list(PRIVATE) + ["orphan-private"]:
            self.assertNotIn(n, out, n)
            self.assertNotIn(n.replace("-", " ").title(), out, n)


class BriefNoteList(unittest.TestCase):
    """Path 3: scripts/brief-notes.py is the morning brief's list of readable notes."""

    def setUp(self):
        self.w = Wiki(dict(PRIVATE, **{
            "status-gone": fm("Status Gone").replace("status: living", "status: superseded"),
            "unclosed-lantern": "---\ntitle: Unclosed Lantern\nconfidential: true\n\n# Unclosed Lantern\nnever closed\n",
        }))
        put(self.w.wiki, "personal/diary-page.md", fm("Diary Page") + "# Diary\n")
        put(self.w.wiki, "people/dana-ruiz.md", fm("Dana Ruiz", "person", "aliases: [Dee Ruiz]\n") + "# Dana\n")
        self.addCleanup(self.w.close)

    def test_private_notes_are_not_listed_or_hinted_at(self):
        r = run([PY, os.path.join(SCRIPTS, "brief-notes.py"), "--wiki", self.w.wiki])
        self.assertEqual(r.returncode, 0, r.stderr)
        out = r.stdout
        self.assertIn("wiki/quartz-loom.md", out)
        self.assertIn("wiki/people/dana-ruiz.md | Dana Ruiz | person | Dee Ruiz", out)
        for n in list(PRIVATE) + ["status-gone", "unclosed-lantern", "diary-page"]:
            self.assertNotIn(n, out, n)
        self.assertNotRegex(out.lower(), r"confidential|archived|private|left out|hidden")

    def test_a_broken_install_lists_nothing_and_says_so(self):
        # with no privacy rule beside the script nothing can be judged, so nothing is listed, loudly
        lone = os.path.join(self.w.tmp, "lone", "scripts")
        os.makedirs(lone)
        shutil.copy(os.path.join(SCRIPTS, "brief-notes.py"), lone)
        shutil.copy(os.path.join(SCRIPTS, "_notepriv.py"), lone)
        for args in ([], ["--name", "quartz"]):
            r = run([PY, os.path.join(lone, "brief-notes.py"), "--wiki", self.w.wiki] + args)
            self.assertNotIn("quartz-loom", r.stdout)
            self.assertEqual(r.returncode, 3)
            self.assertTrue(r.stdout.startswith(RULE_LINE), r.stdout)          # the brief and the owner see it
            self.assertIn(RULE_LINE, r.stderr)

    def test_the_list_has_no_cap_a_real_wiki_would_hit(self):
        for i in range(450):
            put(self.w.wiki, "bulk/note-%03d.md" % i, fm("Bulk %03d" % i, "concept") + "# b\n")
        r = run([PY, os.path.join(SCRIPTS, "brief-notes.py"), "--wiki", self.w.wiki])
        self.assertEqual(r.stdout.count("wiki/bulk/note-"), 450)
        self.assertNotIn("not listed here", r.stdout)

    def test_name_lookup_finds_readable_notes_and_hints_at_no_private_one(self):
        def ask(name):
            r = run([PY, os.path.join(SCRIPTS, "brief-notes.py"), "--wiki", self.w.wiki, "--name", name])
            self.assertEqual(r.returncode, 0, r.stderr)
            return r.stdout
        self.assertIn("wiki/quartz-loom.md", ask("Quartz Loom"))               # title, spaces for dashes
        self.assertIn("wiki/people/dana-ruiz.md", ask("dana-ruiz"))            # file name
        self.assertIn("wiki/people/dana-ruiz.md", ask("DEE RUIZ"))             # alias, any case
        nothing = ask("no such thing at all")
        self.assertEqual(nothing, "No readable note matches that name.\n")
        for name in ("Fenna Orchard", "fenna-orchard", "Harbor Lantern", "Tern Quarry", "status gone", "unclosed lantern", "Diary Page"):
            self.assertEqual(ask(name), nothing, name)                          # a private note answers like one that does not exist

    def test_the_job_uses_the_list_and_carries_the_rule(self):
        job = os.path.join(KIT, "jobs", "talos-morning-brief")
        prompt = open(os.path.join(job, "prompt.md"), encoding="utf-8").read()
        guard = open(os.path.join(job, "guard.md"), encoding="utf-8").read()
        cmd = "bash {{TALOS_HOME}}/scripts/talos-py.sh {{TALOS_HOME}}/scripts/brief-notes.py"
        self.assertIn("`%s`" % cmd, prompt)
        self.assertIn("REPLACES `wiki/_index.md`", prompt)
        self.assertNotIn("Read for context: `wiki/_index.md`", prompt)
        self.assertRegex(guard, r"(?i)never bring up a private note")
        self.assertRegex(guard, r"`confidential` or `archived`")
        tools = [j for j in json.load(open(os.path.join(KIT, "jobs", "jobs.json"))) if j["id"] == "talos-morning-brief"][0]["allowed_tools"]
        self.assertIn("Bash(%s)" % cmd, tools)


class RuleMissingIsLoud(unittest.TestCase):
    """Without the rule's module every push path still fails closed, but each entry point says so (stderr; non-zero where it can)."""

    def setUp(self):
        self.w = Wiki()
        self.addCleanup(self.w.close)

    def test_deep_dive_says_so_instead_of_nothing_qualifies(self):
        d = lone_copy(self.w.tmp, "deep-dive-select.py")
        r = run([PY, os.path.join(d, "deep-dive-select.py"), self.w.wiki])
        self.assertEqual(r.returncode, 3)
        self.assertIn(RULE_LINE, r.stderr)
        self.assertNotIn("Nothing qualifies", r.stdout)

    def test_lint_hide_private_says_so_and_hides_everything(self):
        d = lone_copy(self.w.tmp, "wiki-lint.py")
        r = run([PY, os.path.join(d, "wiki-lint.py"), self.w.wiki, "--hide-private"])
        self.assertIn(RULE_LINE, r.stderr)
        self.assertEqual(r.stdout.splitlines()[0], RULE_LINE)
        self.assertNotIn("quartz-loom", r.stdout)

    def test_weekly_check_shows_the_line_in_its_report(self):
        agent = self.w.tmp
        os.makedirs(os.path.join(agent, "scripts"))
        for f in ("weekly-wiki-check.sh", "wiki-lint.py", "deep-dive-select.py", "_agent_root.py", "_notepriv.py"):
            shutil.copy(os.path.join(SCRIPTS, f), os.path.join(agent, "scripts", f))
        put(agent, ".talos-version", "0\n")
        r = run(["bash", os.path.join(agent, "scripts", "weekly-wiki-check.sh")], cwd=agent, env=clean_env(HOME=agent))
        self.assertIn("== worth filling in next", r.stdout)
        self.assertIn(RULE_LINE, r.stdout)


class LintHidePrivate(unittest.TestCase):
    """Path 4, the linter side: --hide-private leaves out rows about private notes, keeps the counts and the exit status."""

    def setUp(self):
        self.w = Wiki()
        for n, extra in (("orphan-control", ""), ("orphan-secret", "confidential: true\n"), ("orphan-shelved", "archived: true\n")):
            put(self.w.wiki, n + ".md", fm(n, "concept", extra) + "# %s\nNothing links here, and [[missing-%s]] does not exist.\n" % (n, n))
        self.addCleanup(self.w.close)

    def lint(self, *flags):
        return run([PY, os.path.join(SCRIPTS, "wiki-lint.py"), self.w.wiki] + list(flags))

    def test_plain_lint_still_names_everything(self):
        out = self.lint().stdout
        for n in ("orphan-control", "orphan-secret", "orphan-shelved"):
            self.assertIn(n, out)

    def test_hidden_rows_are_counted_not_named(self):
        plain, hidden = self.lint(), self.lint("--hide-private")
        self.assertEqual(plain.returncode, hidden.returncode)
        self.assertEqual(plain.stdout.strip().splitlines()[-1], hidden.stdout.strip().splitlines()[-1])    # same verdict line
        out = hidden.stdout
        self.assertIn("orphan-control", out)
        for n in ("orphan-secret", "orphan-shelved", "missing-orphan-secret", "missing-orphan-shelved", "fenna-orchard", "harbor-lantern", "tern-quarry"):
            self.assertNotIn(n, out, n)
        self.assertIn("about confidential or archived notes, not listed", out)


class SessionStartBlock(unittest.TestCase):
    """Path 4, the injected block: hooks/session-start.py wiki_maintenance."""

    def test_the_block_names_no_private_note_and_still_names_a_control(self):
        w = Wiki()
        self.addCleanup(w.close)
        agent = w.tmp
        os.makedirs(os.path.join(agent, "hooks"))
        os.makedirs(os.path.join(agent, "scripts"))
        os.makedirs(os.path.join(agent, ".claude"))
        for f in os.listdir(HOOKS):
            if f.endswith(".py"):
                shutil.copy(os.path.join(HOOKS, f), os.path.join(agent, "hooks", f))
        for f in ("wiki-lint.py", "_notepriv.py", "_agent_root.py", "_talos_layout.py", "_talos_git.py"):
            shutil.copy(os.path.join(SCRIPTS, f), os.path.join(agent, "scripts", f))
        put(agent, ".talos-version", "0\n")
        for n, extra in (("orphan-control", ""), ("orphan-secret", "confidential: true\n"), ("orphan-shelved", "archived: true\n")):
            put(w.wiki, n + ".md", fm(n, "concept", extra) + "# %s\nNothing links here.\n" % n)
        # five or more notes are on disk already (the lint stays quiet while a wiki is young)
        r = run([PY, "hooks/session-start.py"], cwd=agent, env=clean_env(CLAUDE_PROJECT_DIR=agent, HOME=agent, XDG_STATE_HOME=os.path.join(agent, ".state")),
                stdin='{"source":"startup"}')
        self.assertEqual(r.returncode, 0, r.stderr)
        ctx = json.loads(r.stdout)["hookSpecificOutput"]["additionalContext"]
        self.assertIn("WIKI MAINTENANCE", ctx)
        self.assertIn("orphan-control", ctx)
        for n in ("orphan-secret", "orphan-shelved", "missing-", "fenna-orchard", "harbor-lantern", "tern-quarry"):
            self.assertNotIn(n, ctx, n)
        self.assertIn("not listed", ctx)

    def test_personal_notes_are_not_counted_toward_a_lint_due(self):
        # a wiki whose only notes sit in personal/ is still "young": nothing is linted and nothing is injected
        tmp = tempfile.mkdtemp(prefix="privpaths-")
        self.addCleanup(shutil.rmtree, tmp, True)
        os.makedirs(os.path.join(tmp, "hooks"))
        os.makedirs(os.path.join(tmp, "scripts"))
        os.makedirs(os.path.join(tmp, ".claude"))
        for f in os.listdir(HOOKS):
            if f.endswith(".py"):
                shutil.copy(os.path.join(HOOKS, f), os.path.join(tmp, "hooks", f))
        for f in ("wiki-lint.py", "_notepriv.py"):
            shutil.copy(os.path.join(SCRIPTS, f), os.path.join(tmp, "scripts", f))
        put(tmp, ".talos-version", "0\n")
        for i in range(6):
            put(tmp, "wiki/personal/p%d.md" % i, fm("P%d" % i, "concept") + "# P\n")
        r = run([PY, "hooks/session-start.py"], cwd=tmp, env=clean_env(CLAUDE_PROJECT_DIR=tmp, HOME=tmp, XDG_STATE_HOME=os.path.join(tmp, ".state")),
                stdin='{"source":"startup"}')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotIn("WIKI MAINTENANCE", r.stdout)


class BomReaders(unittest.TestCase):
    """#2017 R1-3: the frontmatter readers that missed a byte-order mark."""

    def test_the_shared_splitter(self):
        sys.path.insert(0, HOOKS)
        try:
            import _talos_noteprivacy as NP
        finally:
            sys.path.remove(HOOKS)
        cases = [
            ("﻿---\ntitle: A\n---\nbody", ("title: A", "body")),
            ("---  \r\ntitle: A\r\n---\t\r\nbody\r\n", ("title: A", "body\r\n")),
            ("\n\n---\ntitle: A\n...\nbody", ("title: A", "body")),
            ("no fence\n---\ntitle: A\n---\n", ("", "no fence\n---\ntitle: A\n---\n")),
            ("---\ntitle: never closed\n", ("", "---\ntitle: never closed\n")),
        ]
        for text, want in cases:
            self.assertEqual(NP.split_frontmatter(text), want, repr(text))

    def test_recall_marks_a_superseded_note_that_starts_with_a_bom(self):
        tmp = tempfile.mkdtemp(prefix="privpaths-")
        self.addCleanup(shutil.rmtree, tmp, True)
        p = put(tmp, "old.md", "", raw="﻿---\ntitle: Old\ntype: concept\nstatus: superseded\nsuperseded_by: [[new-note]]\n---\nbody\n".encode("utf-8"))
        q = put(tmp, "crlf.md", "", raw=b"---\r\ntitle: Old\r\nstatus: superseded\r\n---\r\nbody\r\n")
        sys.path.insert(0, SCRIPTS)
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                import recall
            self.assertEqual(recall.superseded_info(p), {"by": "new-note"})
            self.assertEqual(recall.superseded_info(q), {"by": ""})
            self.assertEqual(recall.note_card(p)[0], "concept")
        finally:
            sys.path.remove(SCRIPTS)

    def test_recall_rank_dates_a_note_that_starts_with_a_bom(self):
        tmp = tempfile.mkdtemp(prefix="privpaths-")
        self.addCleanup(shutil.rmtree, tmp, True)
        text = "﻿---\ntitle: A\nupdated: 2026-03-04\n---\nbody"
        p = put(tmp, "plain-name.md", "", raw=text.encode("utf-8"))
        sys.path.insert(0, os.path.join(SCRIPTS, "memory"))
        try:
            import recall_rank
            import datetime
            self.assertEqual(recall_rank.event_time(p, text, now=datetime.date(2026, 6, 1)), (datetime.date(2026, 3, 4), "frontmatter"))
        finally:
            sys.path.remove(os.path.join(SCRIPTS, "memory"))


class ReflexFormat(unittest.TestCase):
    """#2021 R2-2: the hook and the builder agree on the current gazetteer format (the bridge tests check the TypeScript reader)."""

    def test_reader_and_builder_name_the_same_format(self):
        import re
        hook = open(os.path.join(HOOKS, "memory-reflex.py"), encoding="utf-8").read()
        build = open(os.path.join(SCRIPTS, "wiki-gazetteer.py"), encoding="utf-8").read()
        a = re.search(r"^GAZ_FORMAT = (\d+)", hook, re.M)
        b = re.search(r"^FORMAT_VERSION = (\d+)", build, re.M)
        self.assertTrue(a and b)
        self.assertEqual(a.group(1), b.group(1))
        ts = open(os.path.join(os.path.dirname(KIT), "apps", "bridge", "src", "memory", "reflex.ts"), encoding="utf-8").read()
        self.assertEqual(re.search(r"export const GAZETTEER_FORMAT = (\d+)", ts).group(1), b.group(1))

    def test_the_hook_ignores_an_old_file_and_reads_a_current_one(self):
        tmp = tempfile.mkdtemp(prefix="privpaths-")
        self.addCleanup(shutil.rmtree, tmp, True)
        agent = os.path.join(tmp, "agent")
        os.makedirs(os.path.join(agent, "hooks"))
        os.makedirs(os.path.join(agent, "scripts"))
        for f in os.listdir(HOOKS):
            if f.endswith(".py"):
                shutil.copy(os.path.join(HOOKS, f), os.path.join(agent, "hooks", f))
        for f in ("wiki-gazetteer.py", "_agent_root.py", "_talos_layout.py"):
            shutil.copy(os.path.join(SCRIPTS, f), os.path.join(agent, "scripts", f))
        put(agent, ".talos-version", "0\n")
        put(agent, "wiki/people/mara-quill.md", fm("Mara Quill", "person", "description: A made-up weaver.\n") + "# Mara Quill\n")
        put(agent, "wiki/people/fenna-orchard.md", fm("Fenna Orchard", "person", "description: A made-up gardener.\n") + "# Fenna Orchard\n")
        env = clean_env(CLAUDE_PROJECT_DIR=agent, HOME=tmp, XDG_STATE_HOME=os.path.join(tmp, "state"), XDG_CONFIG_HOME=os.path.join(tmp, "cfg"))
        b = run([PY, os.path.join(agent, "scripts", "wiki-gazetteer.py")], cwd=agent, env=env)
        self.assertEqual(b.returncode, 0, b.stdout + b.stderr)
        gaz = [os.path.join(dp, f) for dp, _, fs in os.walk(os.path.join(tmp, "state")) for f in fs if f == "gazetteer.json"][0]

        def ask(sid):
            r = run([PY, os.path.join(agent, "hooks", "memory-reflex.py")], cwd=agent, env=env,
                    stdin=json.dumps({"session_id": sid, "prompt": "what did Mara Quill and Fenna Orchard say"}))
            return r.stdout

        good = open(gaz, encoding="utf-8").read()
        self.assertIn("mara-quill.md", ask("s-1"))                      # a current file is read
        g = json.loads(good)
        for i, fmt in enumerate((2, 3, None, "4")):
            g["format"] = fmt
            if fmt is None:
                del g["format"]
            with open(gaz, "w", encoding="utf-8") as fh:
                json.dump(g, fh)
            self.assertEqual(ask("s-old-%d" % i), "", "format %r" % (fmt,))
            g["format"] = 4


if __name__ == "__main__":
    unittest.main()
