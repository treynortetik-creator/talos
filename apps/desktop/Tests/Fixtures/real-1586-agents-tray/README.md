The bottom of a real thread session's pane on a work Mac, captured 2026-12-15 while the thread was deaf (issue 1586): a titled input box, then Talos's
own status row with Claude Code's `✔ Update installed · Restart to update` notice at its right edge, the footer (`⏵⏵ bypass permissions on (shift+tab to
cycle) · ↓ to manage`), and the background-agents panel (`⏺ main`, two `◯` agent rows each ending `<time> · ↓ <n>k tokens`). Pane width 210.
`bottom.txt` is the plain text, `bottom.ansi.txt` the same with the escapes (`capture-pane -e`); the tests read the escaped copy first, as the live guard does. The guard refused every key (`row_under_box`) because the update notice was no known part of a status row.

Only the box, status, footer and panel rows were kept. The session's name in the box title and the two agents' task words were replaced by neutral
text of the same length. Nothing else was changed.
