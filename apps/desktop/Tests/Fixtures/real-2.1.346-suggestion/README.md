# Claude Code 2.1.346 idle Main showing its suggested prompt (issue 1462)

- `idle-suggestion.ansi.txt`: the last 5 non-blank rows of a real `tmux capture-pane -p -e` of an idle 2.1.346 Main (escape codes kept). The input row is `❯`, a no-break space, then the grey suggestion as ONE dim run (`ESC[2m` ... `ESC[0m`), with no reverse-video cursor cell. It is not the owner's draft. Rows: rule, input row, rule, then the two status rows.
