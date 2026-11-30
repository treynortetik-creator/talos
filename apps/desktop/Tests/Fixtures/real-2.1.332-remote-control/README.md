The bottom of a live thread pane under Claude Code **2.1.332** on the Mac, copied by the coordinator on 2026-11-29 from a session connected through
Remote Control: the input box and the rows under it, nothing else of the screen. `bottom.txt` is the plain text, `bottom.ansi.txt` the same with
the escapes (`capture-pane -e`); the table lists `bottom.txt`, and the tests read the escaped copy first, as the live guard does.

What it shows: Talos's own status row (`Talos: Opus 5.5 | 7d: 66%`), then many spaces, then `/rc` at the right edge of the pane, then the mode row.
`/rc` is Claude Code's Remote Control marker, drawn as a terminal hyperlink (an OSC 8 sequence: the address is in the escapes and is never drawn).
Reading the escapes as text put the address on the row, which the guard did not know, so it refused every key (`row_under_box`).

The session address inside the hyperlink was replaced by a placeholder of the same width. Nothing else was changed.
