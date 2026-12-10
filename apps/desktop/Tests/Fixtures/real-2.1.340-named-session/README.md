The bottom of the Pantheon session's pane under Claude Code **2.1.340** on the Mac, captured 2026-12-09: the input box and the rows under it, nothing
else of the screen. `bottom.txt` is the plain text, `bottom.ansi.txt` the same with the escapes (`capture-pane -e`); the tests read the escaped
copy first, as the live guard does.

What it shows: the session had been renamed through Remote Control, and Claude Code draws that title in the box's top rule, after a long run of rule
characters and before one closing rule character (`──── Talos: new message in this thread. Call read_inbound. (Branch) ─`). Only 62% of that row
is box drawing, so the 80% test did not call it a rule, no input box was found, and the guard refused every key (`no_input_box`). A short title
(`talos-delphi`) stays above 80%, which is why only long titles broke.

The dim suggestion text that was in the box when it was captured was replaced by neutral text of the same width. Nothing else was changed.
