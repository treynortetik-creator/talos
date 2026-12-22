The bottom of a thread session's pane on a test Mac, Claude Code 2.1.354, captured 2026-12-22 while the thread was deaf (issue 2429): a titled input
box, then Talos's own status row with Claude Code's `✔ Update installed · /restart to apply` notice at its right edge, and the footer
(`⏸ manual mode on`). The words on the pane are neutral test words.
`bottom.txt` is the plain text, `bottom.ansi.txt` the same with the escapes (`capture-pane -p -e`); the tests read the escaped copy first, as the live
guard does. The guard refused every key (`row_under_box`) because `/restart to apply` was no known word of the update notice.

Only the box and the rows under it were kept, cut out of the capture by line. Nothing was changed.
