`tmux capture-pane -p -J` output of the real Claude Code 2.1.332 at 120x40 (`long-60` and `long-30` at that width), captured 2026-11-29. The CLI ran with
a throwaway config folder against a local fake model API that answered with an `AskUserQuestion` tool call, so the CLI did all the drawing and no
account was used. The folder path in the banner is scrubbed.

MEASURED, with real keys:
- Several questions are tabs: `←  ☐ Color  ☐ Size  ☐ Shape  ✔ Submit  →` (two spaces between parts). The footer is
  `Enter to select · Tab/Arrow keys to navigate · Esc to cancel`, not the one-question footer. The tab on screen is marked by colour only.
- `→`/Tab and `←` move one tab and pick nothing; `←` on the first tab does nothing; after the last question comes the review tab.
- A digit picks that row and moves to the next tab; the header's `☐` becomes `☒`. Revisited, the picked row ends in `✔`.
- The free-text row: its digit only moves the cursor there and the footer gains `ctrl+g to edit in VS Code`; typed words replace the label; Enter picks them
  and moves on. While the cursor is on that row, `←`/`→` edit the text and do not change tabs.
- The review tab lists each question and answer, then `1. Submit answers` / `2. Cancel` with no footer; with questions open it adds
  `⚠ Some questions are unanswered`. `1` submits; the tool result then carried all three answers.
- A checkbox (`multiSelect`) question draws `1. [ ] Cheese` rows and a `Next` row; its digit only ticks.
- A long question is drawn behind `│ ` on each row. At 60 columns the tab names are cut with `…`; at 30 the header takes two rows.

`tab1`, `tab1-cursor2`, `tab2`, `tab3`, `review-unanswered`: walking with the arrows, nothing picked. `tab2-after-pick1` … `review-answered`: picking
2, then free text, then 1. `tab1-answered`, `tab2-answered-typed`: back on answered tabs. `after-submit`: the idle box. `multiselect`, `long-*`: other asks.
