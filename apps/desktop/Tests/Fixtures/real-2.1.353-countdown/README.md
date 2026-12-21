The row Cyclops reported live on 2026-12-20 (Talos 0.1.40, Claude Code 2.1.353): Talos's own status line with `5% until auto-compact` right-aligned
at the end of the same row, then the mode row. This is the row that refused every key (supervisor: key_refused row_under_box, status_part_refused
shape=21:aNsp). Values seen live: 15, 11, 9, 5, 4, 3, 2, then `auto-compact next`. `bottom.rows` is the reported row with the box and the
conversation line written by hand around it; `bottom-two-digits.rows` is the same built with `15%` (the hint is right-aligned, so its column moves one
to the left: shape 22:aNsp). Not `.txt` on purpose (see `../real-2.1.353-autocompact-next/README.md`). For #2105. Do not edit.
