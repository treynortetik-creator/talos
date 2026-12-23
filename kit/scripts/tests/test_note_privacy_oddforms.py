"""#2049: a note its author marked private never reaches the name index. Quotes that run over several lines, the plain private marks
(`private:`, `archive:`, `visibility:`, a tag, a `status:` that is only private or archive), a mark right after the header, and the
dream cycle's frozen rule reading only the top-level `status:`. Every note is made up. The tables PRIVATE and ORDINARY are also run by
the bridge's memory-privacy-parity.test.ts, so the kit (with and without PyYAML) and the bridge must agree on each.

    python3 -m unittest test_note_privacy_oddforms           (from kit/scripts/tests)
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from test_note_privacy_failclosed import private, rule, block, have_yaml   # noqa: E402

DREAM = os.path.join(os.path.dirname(HERE), "dream")

# the nine forms of the review: a quote left open over a `---` line, then a real mark
OPEN_QUOTE = ['note: "say \\"hi\\" first', "note: 'it''s first", "meta:|  note: \"first", "notes:|  - \"first", 'tags: ["first',
              'meta: {note: "first', "note:|  \"first", 'note: !!str "first', 'note: &a "first']
PRIVATE = {}
for _i, _o in enumerate(OPEN_QUOTE):
    PRIVATE["quote-open-%d" % _i] = "---\n" + _o.replace("|", "\n") + '\n---\nsecond"\nconfidential: true\n---\n# body\n'
PRIVATE.update({
    # round 3: the lines right after the closing fence are read when an open quote swallowed an earlier fence, as after a plain header
    "tail-after-swallowed-fence-status": '---\nz: \'a\n---\nb\'\n--- \n\n---\nstatus: [private]\nbody\n',
    "tail-after-swallowed-fence-tag": '---\nz: \'a\n---\nb\'\ntags: []\n---\n\ntags: [\'a\', "archived"]\nbody\n',
    "tail-after-swallowed-fence-yes": "---\nz: 'a\n---\nb'\n---\n---\narchive: 'on'\n---\nbody\n",
    # round 3: a quoted key after a swallowed fence; a tag list with no closing bracket
    "quoted-key-after-swallow-confidential": '---\nnote: "a\n---\nsecond"\n"confidential": true\n---\nb\n',
    "quoted-key-after-swallow-archived": '---\nnote: "a\n---\nsecond"\n"archived": yes\n---\nb\n',
    "quoted-key-after-swallow-status": '---\nnote: "a\n---\nsecond"\n"status": archived\n---\nb\n',
    "single-quoted-key-after-swallow": "---\nnote: 'a\n---\nsecond'\n'private': true\n---\nb\n",
    "unclosed-tag-list-quoted": block('tags: ["private'),
    "unclosed-tag-list": block("tags: [private"),
    "unclosed-tag-list-after-sq-title": block("title: '90s music", "tags: [private"),
    "quote-open-to-the-end": '---\nnote: "never closed\nmore text\n---\n# body\n',     # main's own answer: the line `more text` cannot be judged
    # 2b: an unclosed quote alone hides nothing, but a mark on a column-0 line does, in either reading of where the header ends
    "unclosed-sq-mark-above": block("private: true", "title: '90s music"),
    "unclosed-sq-mark-below": block("title: '90s music", "private: true"),
    "unclosed-sq-mark-below-and-apostrophe": block("title: '90s music", "private: true", "owner: Bob's"),
    "unclosed-tis-tag-below": block("title: 'Tis the season", "tags: [private]"),
    "unclosed-sq-status-superseded-below": block("title: '90s music", "status: superseded"),
    "unclosed-tis-confidential-below": block("title: 'Tis the season", "confidential: true"),
    "unclosed-dq-mark-below": block('title: "Draft plan', "archive: yes"),
    "unclosed-sq-confidential-after-fence": "---\ntitle: '90s music\n---\nconfidential: true\nbody\n",
    "unclosed-sq-private-after-fence": "---\ntitle: '90s music\n---\nprivate: true\n---\nbody\n",
    "unclosed-sq-tag-after-fence": "---\ntitle: 'Tis the season\n---\ntags: [private]\nbody\n",
    "header-never-closes-with-mark": "---\ntitle: x\nprivate: true\n",
    "header-never-closes-quote-and-mark": "---\ntitle: 'x\nconfidential: true\ntext\n",
    "private-true": block("title: A", "status: living", "private: true"),
    "private-yes-any-case": block("title: A", "status: living", "Private: YES"),
    "private-quoted-on": block("title: A", "status: living", 'private: "on"'),
    "private-one": block("title: A", "private: 1"),
    "archive-true": block("title: A", "status: living", "archive: true"),
    "archive-yes-comment": block("title: A", "ARCHIVE: yes # old"),
    "visibility-private": block("title: A", "status: living", "visibility: private"),
    "visibility-quoted": block("title: A", 'Visibility: "Private"'),
    "tag-flow": block("title: A", "status: living", "tags: [x, private]"),
    "tag-flow-hash-quoted": block("title: A", 'tags: ["#Archived", x]'),
    "tag-flow-confidential": block("title: A", "tags: [Confidential]"),
    "tag-flow-superseded": block("title: A", "tags: [superseded, x]"),
    "tag-list": block("title: A", "tags:", "  - a", "  - private"),
    "tag-list-hash": block("title: A", "tags:", "- #confidential"),
    "tag-inline": block("title: A", "tags: private"),
    "tag-inline-comma": block("title: A", "tags: a, archived"),
    "tag-singular-hash": block("title: A", "tag: #superseded"),
    "status-private": block("title: A", "status: private"),
    "status-archive": block("title: A", "status: Archive"),
    "status-wiki-link": block("title: A", "status: [[Private]]"),
    "status-quoted-comment": block("title: A", 'status: "archive" # old'),
    "status-next-line": block("title: A", "status:", "  private"),
    "status-in-list": block("title: A", "status: [draft, archive]"),
    "after-dots-key": "---\ntitle: A\nstatus: living\n...\nconfidential: true\n---\nbody\n",
    "after-second-block": "---\ntitle: A\n---\n---\nconfidential: true\n---\nbody\n",
    "after-stray-fence": "---\ntitle: A\nstatus: living\n...\n---\nconfidential: true\nbody\n",
    "after-plain-private": "---\ntitle: A\n---\nprivate: true\nbody\n",
    "after-tag": "---\ntitle: A\n---\ntags: [private]\n\nbody\n",
    # R1-1: a stray quote does not hide a mark that starts in column 0
    "stray-sq-then-apostrophe": "---\ntitle: '90s music\nprivate: true\nowner: Bob's\n---\nb\n",
    "stray-dq-tag": '---\ntitle: "Draft plan\ntags: [private]\nsummary: "ok"\n---\nb\n',
    "stray-dq-visibility": '---\ntitle: "Draft plan\nvisibility: private\nsummary: "ok"\n---\nb\n',
    "stray-dq-status": '---\ntitle: "Draft plan\nstatus: archive\nsummary: "ok"\n---\nb\n',
    "mark-in-a-wrapped-quote-at-column-0": '---\ntitle: "A long title\nprivate: true\nwraps here"\n---\nb\n',
    "tag-apostrophes": block("tags: [mom's, private, dad's]"),
    "tag-quoted-comma": block('tags: "garden, private"'),
    "tag-folded": block("tags: >-", "  garden, private"),
    "tag-folded-list-line": block("tags: >-", "  - private"),
    "tag-list-apostrophes": block("tags:", "  - mom's", "  - private", "  - dad's"),
    "tag-after-300-items": block("tags:", *["  - t%d" % _n for _n in range(300)], "  - private"),
    "tag-long-flow": block("tags: [" + "a, " * 3000 + "private]"),
    "tag-trailing-comma": block("tags:", "  - private,"),
    "tag-with-anchor": block("tags: &t [private]"),
    "second-block-tags-list": "---\ntitle: A\n---\n---\ntags:\n  - garden\n  - private\n---\nbody\n",
    "second-block-status-next-line": "---\ntitle: A\n---\nstatus:\n  private\nbody\n",
    "second-block-confidential": "---\ntitle: A\n---\nconfidential: yes\nbody\n",
    "second-block-archived-status": "---\ntitle: A\n---\nstatus: archived\nbody\n",
})
ORDINARY = {
    # round 3: an unclosed quote in the title must not make ordinary body lines hide the note
    "sqtitle-body-status-bold": "---\ntitle: '90s music\n---\nStatus: **green**\nrest of the note's body\n",
    "sqtitle-body-status-list": "---\ntitle: '90s music\n---\nStatus:\n- shipped\n",
    "sqtitle-body-status-archived-last-year": "---\ntitle: '90s music\n---\nStatus: archived last year\n",
    "sqtitle-body-confidential-talk": "---\ntitle: '90s music\n---\nConfidential: talk to legal\nit's fine\n",
    "sqtitle-body-archived-boxes": "---\ntitle: '90s music\n---\n- Archived: 3 boxes\n",
    "dqtitle-body-status-bold": '---\ntitle: "Draft\n---\nStatus: **green**\n',
    # 2b: an unclosed quote in the header alone does not make a note private
    "unclosed-sq-alone": block("title: '90s music"),
    "unclosed-tis-alone": block("title: 'Tis the season"),
    "unclosed-dq-alone": block('title: "Draft plan'),
    "unclosed-sq-then-ordinary-keys": block("title: '90s music", "type: project", "tags: [a, b]"),
    "unclosed-sq-runs-past-a-fence": "---\nnote: 'first\n---\nsecond\n",
    "unclosed-sq-runs-past-a-fence-prose": "---\ntitle: '90s music\n---\nA body paragraph.\n",
    "header-never-closes": "---\ntitle: x\nstatus: living\n",
    "header-never-closes-quote": "---\ntitle: 'x\ntype: project\n",
    "title-private-equity": block("title: Private equity"),
    "tag-archive-tools": block("title: A", "tags: [archive-tools]"),
    "tag-private-equity": block("title: A", "tags: [private-equity]"),
    "status-private-equity-review": block("title: A", "status: private equity review"),
    "private-false": block("title: A", "private: false"),
    "archive-url": block("title: A", "archive: https://web.archive.org/x"),
    "visibility-public": block("title: A", "visibility: public"),
    "wrapped-title": block("title: \"A long title", "  wraps here\"", "status: living"),
    "wrapped-single": block("title: 'it''s a long title", "  that wraps'", "tags: [a]"),
    "wrapped-description": block('description: "one', "  two", '  three"', "status: living"),
    "apostrophe-plain": block("title: Bob's notes", "status: living"),
    "closed-quotes": block('note: "closed"', "other: 'a''b'", "tags: [a, b]"),
    "list-of-tags": block("tags:", "  - project", "  - notes"),
    "tag-not-private": block("tags: [not private, archived-2024]"),
    "private-no": block("private: no", "archive: false", "visibility: shared"),
    "body-starts-with-rule": "---\ntitle: A\n---\n---\n\nA paragraph after a rule.\n",
    "body-starts-with-note-line": "---\ntitle: A\n---\nNote: something\nMore text.\n",
    "body-private-equity-line": "---\ntitle: A\n---\nPrivate equity: a topic\n",
    "nested-private-key": block("title: A", "meta:", "  private: yes"),
    # R1-2: ordinary first lines of a body, and values that are not a plain yes
    "body-status-bold": "---\ntitle: A\n---\nStatus: **green**\n",
    "body-status-list": "---\ntitle: A\n---\nStatus:\n- shipped\n",
    "body-status-archived-last-year": "---\ntitle: A\n---\nStatus: archived last year\n",
    "body-archived-boxes": "---\ntitle: A\n---\nArchived: 3 boxes\n",
    "body-confidential-talk": "---\ntitle: A\n---\nConfidential: talk to legal\n",
    "body-private-list": "---\ntitle: A\n---\nPrivate:\n- garden\n",
    "body-archive-link": "---\ntitle: A\n---\nArchive: [old](http://x.y)\n",
    "body-tags-private-lessons": "---\ntitle: A\n---\nTags: private lessons\n",
    "header-tags-private-lessons": block("tags: private lessons"),
    "header-tags-private-lessons-flow": block("tags: [private lessons]"),
    "header-archive-list": block("archive:", "  - https://a.b/c"),
    "header-archive-link-list": block("archive: [old](http://x.y)"),
    "header-archive-nested": block("archive:", "  url: https://a.b"),
    "header-private-nested": block("private:", "  phone: 5"),
    "long-flow-of-quoted-wikilinks": block("related: [" + ", ".join('"[[Meeting note %d]]"' % _n for _n in range(120)) + "]"),
    "long-flow-of-quoted-urls": block("links: [" + ", ".join('"https://example.com/articles/a-page-%d"' % _n for _n in range(60)) + "]"),
    "many-quoted-list-lines": block("aliases:", *['  - "n%d"' % _n for _n in range(2500)]),
    "quote-inside-block-scalar": block("note: |", "  it's a \"quote", "  ---x", "status: living"),
}


class OddForms(unittest.TestCase):
    def test_every_private_form_is_private(self):
        for yp in (False, True):
            for name, text in PRIVATE.items():
                with self.subTest(case=name, yaml=yp):
                    self.assertTrue(private(text, yp), "leaks: %s" % name)

    def test_every_ordinary_note_stays_visible(self):
        for yp in (False, True):
            for name, text in ORDINARY.items():
                with self.subTest(case=name, yaml=yp):
                    self.assertFalse(private(text, yp), "hidden by mistake: %s" % name)

    def test_marks_are_the_pairs_the_callers_ask_about(self):
        mod = rule()
        f = mod.fields_from_text(PRIVATE["private-true"])
        self.assertTrue(mod.is_marked(f) and mod.is_withheld(f) and mod.is_private(f))
        f = mod.fields_from_text(PRIVATE["tag-flow-superseded"])          # superseded stays an ordinary frozen input for the dream cycle
        self.assertTrue(mod.is_private(f) and not mod.is_withheld(f))

    def test_hostile_shapes_do_not_grow_with_the_square_of_the_input(self):
        n = 65536          # the read limit: the longest note either reader is ever given
        shapes = {"quote-only": "---\nx: " + '"' * n + "\n---\nb\n", "apostrophes": "---\nx: " + "a'" * (n // 2) + "\n---\nb\n",
                  "quote-space": "---\nx: " + 'a "' * (n // 3) + "\n---\nb\n", "open-many": '---\nx: "\n' + "y\n" * (n // 2),
                  "blanks-first-line": "---" + " " * n + "\t\nstatus: living\n---\nb\n", "tags": "---\ntags: [" + "a, " * (n // 3) + "private]\n---\nb\n",
                  "tags-open-quotes": "---\ntags: [priv," + '"\\' * (n // 2) + "\n---\nb\n", "tags-quote-runs": "---\ntags: [priv," + '"a ' * (n // 3) + "\n---\nb\n",
                  "tags-single-quotes": "---\ntags: [priv," + "'a''" * (n // 4) + "\n---\nb\n", "tags-hash-runs": "---\ntags: privat" + " #a" * (n // 3) + "\n---\nb\n",
                  "tail": "---\nx: 1\n---\n---\n" + "k: v\n" * (n // 5), "colons": "---\n" + "private:" * (n // 8) + "\n---\nb\n",
                  "tags-many-keys": "---\n" + "tags: priv\n" * (n // 11) + "---\nb\n", "status-blanks": "---\nstatus: a" + " " * n + "b\n---\nb\n",
                  "private-blank-lines": "---\n" + "private:\n" * (n // 18) + "\n" * (n // 2) + "---\nb\n",
                  # round 3, the two shapes of the review: a long run of quote marks after a mark, and a quote opened and closed on every line
                  "mark-then-quote-runs": "---\nprivate: a" + "\"'" * (n // 2) + "x\n---\nb\n",
                  "open-close-per-line": "---\nx: 'b\n" + "a' x: 'b\n" * (n // 9) + "---\nb\n"}
        for name, text in shapes.items():
            text = text[:n + 12]
            for yp in (False, True):
                mod = rule(yp)
                t0 = time.monotonic()
                mod.is_private(mod.fields_from_text(text))
                took = time.monotonic() - t0
                with self.subTest(shape=name, yaml=yp):
                    self.assertLess(took, 4.0, "%s took %.2fs" % (name, took))


    def test_every_hostile_shape_grows_about_linearly(self):
        """16, 32 and 64 KB: a quadratic shape is 16 times slower at 4 times the size; allow 8 times plus a floor for noise."""
        shapes = {"mark-then-quote-runs": lambda n: "---\nprivate: a" + "\"'" * (n // 2) + "x\n---\nb\n",
                  "open-close-per-line": lambda n: "---\nx: 'b\n" + "a' x: 'b\n" * (n // 9) + "---\nb\n",
                  "quotes-only": lambda n: "---\nx: " + '"' * n + "\n---\nb\n", "quote-apostrophe": lambda n: "---\nx: " + "'\"" * (n // 2) + "\n---\nb\n",
                  "tags-quotes": lambda n: "---\ntags: [" + "'\"," * (n // 3) + "\n---\nb\n", "open-then-fences": lambda n: '---\nx: "\n' + "---\n" * (n // 4),
                  "swallowed-marks": lambda n: '---\nx: "\n---\n' + '"confidential": no\n' * (n // 19) + "---\nb\n"}
        for name, make in shapes.items():
            for yp in (False, True):
                mod = rule(yp)
                took = {}
                for n in (16384, 65536):
                    text = make(n)
                    t0 = time.monotonic()
                    mod.is_private(mod.fields_from_text(text))
                    took[n] = time.monotonic() - t0
                with self.subTest(shape=name, yaml=yp):
                    self.assertLess(took[65536], 8 * took[16384] + 0.5, "%s: %.3fs at 16 KB, %.3fs at 64 KB" % (name, took[16384], took[65536]))


class FrozenStatusIsTopLevelOnly(unittest.TestCase):
    def setUp(self):
        sys.path.insert(0, DREAM)
        sys.path.insert(0, os.path.dirname(DREAM))
        import common
        self.C = common

    def frozen(self, header):
        return self.C.is_frozen("", "---\ntitle: a\n%s\n---\nbody\n" % header)

    def test_a_top_level_status_is_frozen_in_every_form(self):
        for name, fm in (("inline", "status: superseded"), ("quoted", 'status: "Superseded by [[x]]"'), ("next-line", "status:\n  superseded"),
                         ("list", "status:\n  - superseded"), ("flow", "status: [draft, superseded]"), ("retired", "status: retired"),
                         ("archived", "status: archived"), ("shouting", "STATUS: SUPERSEDED # old")):
            with self.subTest(case=name):
                self.assertTrue(self.frozen(fm))

    def test_nested_and_quoted_text_is_not_a_status(self):
        for name, fm in (("nested-task", "tasks:\n  - name: x\n    status: superseded"), ("nested-key", "phone:\n  status: retired"),
                         ("living", "status: living"), ("in-block-scalar", "note: |\n  status: superseded")):
            with self.subTest(case=name):
                self.assertFalse(self.frozen(fm))

    def test_a_status_line_in_a_quote_freezes_as_it_did_on_main(self):
        """The short header is read as main read it: a column-0 `status:` line freezes, whatever quotes do around it."""
        fm = 'note: "first\nstatus: superseded\nsecond"'
        for yp in (False, True):
            with self.subTest(yaml=yp):
                words = rule(yp).top_status_words("---\ntitle: a\n%s\n---\nbody\n" % fm)
                self.assertTrue(any(self.C.NPV.status_starts(w, ["superseded", "retired", "archived"]) for w in words), words)

    def test_main_frozen_notes_stay_frozen_with_a_stray_quote_and_a_later_fence(self):
        for name, text in (("sq-title-dogs-body", "---\ntitle: '90s music\nstatus: superseded\n---\nthe dogs'\n---\nmore\n"),
                           ("aliases-dogs", "---\naliases: [dogs', x]\nstatus: superseded\n---\nbody\n"),
                           ("aliases-90s", "---\naliases: ['90s\nstatus: superseded\n---\nbody\n"),
                           ("band-rollin", "---\nband: the Rollin'\nstatus: archived\n---\nbody\n")):
            for yp in (False, True):
                with self.subTest(case=name, yaml=yp):
                    words = rule(yp).top_status_words(text)
                    self.assertTrue(any(self.C.NPV.status_starts(w, ["superseded", "retired", "archived"]) for w in words), words)

    def test_stray_quotes_do_not_unfreeze_a_note(self):
        for name, fm in (("sq-then-apostrophe", "title: '90s music\nstatus: superseded\nowner: Bob's"),
                         ("dq-then-quoted-value", 'title: "Draft\nstatus: retired\ndesc: "text"'),
                         ("flow-sq", "a: ['x\nstatus: superseded\nb: 'y'"), ("never-closed", "title: '90s music\nstatus: superseded"),
                         ("never-closed-dq", 'title: "Draft\nstatus: retired'), ("comment-only", "status: # superseded")):
            for yp in (False, True):
                with self.subTest(case=name, yaml=yp):
                    words = rule(yp).top_status_words("---\n%s\n---\nbody\n" % fm)
                    self.assertTrue(any(self.C.NPV.status_starts(w, ["superseded", "retired", "archived"]) for w in words), words)
            with self.subTest(case=name, whole=True):
                self.assertTrue(self.frozen(fm))


class OldGazetteerIsRebuilt(unittest.TestCase):
    """R1-6: a gazetteer file of format 3 may list a note the new rule hides, so it is stale and `--if-stale` rebuilds it."""
    GAZ = os.path.join(os.path.dirname(HERE), "wiki-gazetteer.py")

    def test_a_format_3_file_is_rebuilt_and_loses_the_private_note(self):
        tmp = tempfile.mkdtemp(prefix="gaz-format-")
        self.addCleanup(shutil.rmtree, tmp, True)
        wiki = os.path.join(tmp, "wiki")
        os.makedirs(wiki)
        for name, text in (("open-note.md", "---\ntitle: Open Quartz\ntype: project\n---\n"),
                           ("secret-note.md", "---\ntitle: Secret Granite\ntype: project\nprivate: true\n---\n")):
            with open(os.path.join(wiki, name), "w") as fh:
                fh.write(text)
        out = os.path.join(tmp, "gazetteer.json")
        env = {k: v for k, v in os.environ.items() if not k.startswith(("TALOS_", "CLAUDE"))}
        env.update(PYTHONDONTWRITEBYTECODE="1", XDG_STATE_HOME=os.path.join(tmp, "state"), CLAUDE_PROJECT_DIR=tmp)

        def gaz(*a):
            return subprocess.run([sys.executable, self.GAZ, "--wiki", wiki, "--repo", tmp, "--out", out, *a], capture_output=True, text=True, env=env, cwd=tmp)
        self.assertEqual(gaz("--quiet").returncode, 0)
        with open(out) as fh:
            data = json.load(fh)
        self.assertEqual(data["format"], 4)
        self.assertEqual(sorted(n["p"] for n in data["notes"]), ["wiki/open-note.md"])
        data["format"] = 3                                            # what the old builder wrote: the secret note is listed
        data["notes"].append({"p": "wiki/secret-note.md", "t": "Secret Granite", "d": ""})
        with open(out, "w") as fh:
            json.dump(data, fh)
        future = os.path.getmtime(os.path.join(wiki, "open-note.md")) + 1000
        os.utime(out, (future, future))                               # newer than every note: only the format can make it stale
        self.assertEqual((gaz("--check").returncode, gaz("--check").stdout.strip()), (1, "STALE"))
        self.assertEqual(gaz("--if-stale", "--quiet").returncode, 0)
        with open(out) as fh:
            self.assertNotIn("secret-note", fh.read())


if __name__ == "__main__":
    unittest.main()
