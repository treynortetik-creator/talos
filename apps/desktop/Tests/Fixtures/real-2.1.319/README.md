Byte-for-byte `tmux capture-pane` output of the real Claude Code **2.1.319** (`claude --version` said 2.1.319, not 2.1.318; tmux 3.8),
captured 2026-11-06 on the owner's Mac by `capture-owed-line.sh` in this folder: what the real input box does with Talos's pointer
line (`PointerTyper.text`, 53 characters) and with the 53 Backspaces that take it out. Used by `OwedLineCaptureTests`. Do not edit
the captures; run the script again the same way when Claude Code changes.

## Method

Logged out (no credentials, so no model request can be made), `env -i` with a temporary `HOME` and `CLAUDE_CONFIG_DIR` (onboarding marked
done and the folder trusted, so the first screen is the input box), a private `-L talos-test-*` tmux server, a throwaway folder.
Pane 120x40 first, then `resize-window` to 40 and to 30 columns (40 rows each). `capture-pane -p -J` for the `.txt` files and
`capture-pane -e -p -J` for the `.ansi.txt` copies (the colours: the draft check tells a dim placeholder from text by them).
**Nothing was submitted: Enter is never sent.** The server is killed and the temp dirs are removed on every exit.

## What they show

- At 120 columns our line is on one row (`❯` + U+00A0 + the text). One `send-keys` with 53 `BSpace` empties the box, the same as 53
  calls with one key each (`03-after-burst-120` and `04-after-split-120`): `TmuxCommands.sendBackspaces` needs no change.
- At 40 columns the line wraps at the space before `Call` (`❯ Talos: new message in this thread.` / `  Call read_inbound.`). At 30
  columns it takes three rows, breaking after `this` and after `Call`. Continuation rows are indented two spaces and carry no `❯`.
  The one burst empties the box at both widths.

The files are in `owed-capture/`, each as `<name>.txt` and `<name>.ansi.txt`; the name says what was typed and the width.
