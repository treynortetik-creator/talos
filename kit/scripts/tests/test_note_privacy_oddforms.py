
import os


import sys


import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from test_note_privacy_failclosed import private, rule, block   # noqa: E402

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


if __name__ == "__main__":
    unittest.main()
