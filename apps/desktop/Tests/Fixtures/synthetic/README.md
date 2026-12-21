SYNTHETIC screens, not captures: each is a real capture from `../real-2.1.318` with a few words changed by `sed`, for a test that needs
"another prompt of the same kind". Never used as evidence of what Claude Code draws.

- `bash-permission-other.txt`: `bash-permission.txt` with the command `touch hello.txt && ls -l hello.txt` changed to `rm -rf build && ls -l`.
- `trust-changed-option.ansi.txt`: `real-2.1.319/needs-you-capture/01-trust-first.ansi.txt` (the cursor on "No, exit"; the escape codes are kept, the way
  `tmux capture-pane -e` wrote them) with the word after "Yes, I trust this folder" changed to `and delete everything`: "another option" for the
  needs-you tests (`dialog-real.sh`).
- `trust-other-folder.ansi.txt`: the same capture with the folder path changed to `/private/tmp/some-other-folder`.
- `mcp-wrapped-a-{0,1,2}.ansi.txt`, `mcp-wrapped-b-{0,1,2}.ansi.txt`: `real-2.1.319/needs-you-capture/22-mcp-up2`, `21-mcp-up` and `20-mcp-first` (the MCP consent dialog with the cursor on row 0, 1 and 2; escape codes kept)
  with the server name `harmless` replaced by a longer name that continues on a second row (`first-server-na` / `me-wrapped-a`, and `second-server-n` / `ame-wrapped-b`): a server name wrapped over two rows, so the
  Mac reads no subject; two such dialogs that differ only in the wrapped text, for the needs-you tests of "the next dialog looks the same" (`dialog-real.sh`).
- `busy-transcript.txt`: written by hand, not a capture: a turn at work (a tool running, the spinner row, no input box and no prompt), for "another screen
  between two looks at the same prompt" (`worker-real.sh`).
- `usage-limit*.txt`: written by hand, not captures (no real capture of the screen exists yet): Claude Code's usage-limit screen, from the
  strings in the 2.1.323 binary read on 2026-11-12 ("You've hit your … limit", "Stop and wait for limit to reset", "Wait here, then continue
  automatically when the limit resets", "Continue with usage credits") and the owner's description of the third option ("Switch to usage
  credits"). `usage-limit.txt` (a model and a reset time with a zone, the cursor on 1), `-cursor3` (the cursor on the credits row),
  `-session` (no model, a day and a time), `-weekly-model` (a model with a version, two options), `-quoted` (the same words in a
  conversation that ends in the input box: NOT the screen) and `-after-esc` (the idle box). Replace with a capture when one is made
  (`docs/CAPTURE-USAGE-LIMIT.md`: read-only, no key to the pane).
- `usage-limit-{add-funds,switch-to-usage,admin,upgrade-only,footer-status,hint-row,narrow}.txt`: written by hand (2026-11-13), the same
  menu in the other forms the 2.1.323 binary carries (read from its strings after Fable's review of the Linux port): the options "Add funds
  to continue with usage credits", "Switch to usage billing", "Ask your admin for more usage", "Wait for limit to reset" and "Upgrade your
  plan for higher session limits every month"; the headlines "You've hit your weekly limit", "... 5-hour limit", "... team's shared
  budget"; a status row under the footer; a hint row under the last option; and the menu wrapped in a 30-column pane. Made by a small
  generator from `usage-limit.txt`'s top rows, never captured.
- `usage-limit-quoted-{user-status,old-model-row}.txt` and `usage-limit-fake-frame-status.txt`: written by hand (2026-11-13), not
  captures. `-quoted` with a row under the input box that is no status row Talos allows (an owner's own status line; the old recorder's bare
  model): still the quoted menu, NOT the screen (whether the menu is live never depends on the rows under the box). `usage-limit.txt` with a
  status line that draws a frame of its own under the live menu (two rules and a `❯` row, indented as Claude Code draws every status row):
  still the screen (only Claude's own frame, drawn from the first column, proves the menu quoted).
- `unknown-menu-under-box.txt`: written by hand (2026-11-13), not a capture: `real-2.1.318/empty-input.txt` with two rows of a made-up menu (an
  arrow, no numbers, no footer) added under the status row. A select no reader names, under Claude's empty input box: the key guard's test that
  the pointer is never typed when anything but Claude Code's own status rows sits under the box (`KeyGuard`, KeyGuardIntegrationTests).
- `first-start-login-success.txt`: written by hand from the owner's words for the screen after a sign-in (`Login successful. Press Enter to
  continue…`); there is no real 2.1.322 capture of it yet (the first-start captures stop at the sign-in screens). Evidence of nothing but the
  matcher's shape.
- `first-start-oauth-paste.txt`: written by hand from the CLI's own two lines the Linux reader keys on (`Paste code here if prompted`,
  `Browser didn't open? Use the url below to sign in`), for the same reason.
- `bypass-disclaimer-{0,1}.ansi.txt` and `dev-channels-{0,1}.txt`: written by hand (2026-11-19), not captures: the real `real-2.1.318/bypass-disclaimer.txt` and
  `real-dev-channels/dev-channels-capture.txt` with the cursor row drawn at each of its two positions (the bypass cursor row coloured as the real
  trust and MCP dialogs colour theirs, `ESC[38;5;153m` ... `ESC[39m`). They are what `fake-claude/dialog-real.sh` (`FAKE_DLG=bypass|dev`) prints so
  the card and popup answer paths can be driven with arrow keys on a real tmux pane.
- `bypass-disclaimer-partial.txt`: the real bypass disclaimer with its `Yes, I accept` row removed (written by hand, 2026-11-19): a disclaimer the reader
  must refuse, so the thread gets the no-card line and no card.

- `askuser-cursor-on-text.txt`, `askuser-typed.txt`, `askuser-cursor-on-chat.txt`, `askuser-multi.txt`, `bash-permission-two-rows.txt`,
  `edit-permission.txt`: written by hand with `sed` (2026-11-20) from `../real-2.1.318/askuser-select.txt`, `bash-permission.txt` and
  `write-permission.txt`; not captures. The first three move the `❯` to row 3 (`Type something.`), put typed text in that row (the way the
  row is ASSUMED to look once the owner types into it: no capture of it exists), and put the cursor on `4. Chat about this`. `-multi` makes the
  tab header the several-questions one (`← ☐ Color  ☐ Size  ✔ Submit →`). `-two-rows` splits the command box into two rows. `edit-permission.txt` is
  the file permission with `Edit file` and `Do you want to make this edit to notes.txt?` (no Edit capture exists). Replace each with a capture
  when one is made.
- `bash-permission-garbled.txt`: `bash-permission.txt` with its footer row (`Esc to cancel · Tab to amend`) removed, as a frame caught half drawn: the prompt shape without
  its footer. No card is made for it and no key is sent (`PaneSelect` reads nothing).
- `generic-select.txt`: written by hand, not a capture: the title and choices of Claude Code 2.1.332's export menu (read from the binary's strings), drawn as
  a plain numbered menu (a frame rule, the title, two numbered rows with nothing under them, the select footer), for the generic menu card
  (`PaneGeneric`). 2.1.332 itself draws that menu without numbers and with a line under each choice, so its real screen gets no card. The refused forms
  are made from it in the tests.
- `perm-subagent-rm-quotes-login.txt`: `../real-2.1.322/perm-subagent-rm-120x40.txt` with one row, `  Select login method:`, added at line 13, as a transcript
  that quotes the sign-in question above a real permission prompt: the prompt must still be told (`PromptRelayTests`).
- `renderer-offer.txt`, `autocompact-offer.txt`: written by hand (issue 1439), not captures. Claude Code 2.1.346's one-time "Try the new fullscreen renderer?" (`1. Yes, try it` / `2. Not now`) and "Auto will now compact near 400k tokens…" (`Apply` / `Keep 1M`) questions, drawn from the words in the owner's report. The body text and footers are guesses; replace with captures when one is made. For `QuietNoticeTests` and the worker's automatic "no change" answer.
- `autocompact-two-keep.txt`: written by hand (issue 1439), not a capture: `autocompact-offer.txt` with a third row that could also be the "keep" one, so Talos cannot tell which is the no-change answer and must offer a card, pressing nothing.
- `renderer-offer-346.txt`, `dev-channels-lowercase-footer.txt`: written by hand from the tester's screenshot of Claude Code 2.1.346 (0.1.24): the renderer offer with its bullets, a frame rule above and the footer in LOWER case (`enter to confirm · esc to cancel`); the development-channels warning with that footer (assumed to read alike: the screenshot shows only the renderer offer). For `QuietNoticeTests`, `DevChannelsCaptureTests` and the Main rig tests.
- `resumed-stale-login-expired.txt`: written by hand (issue 1453), not a capture: the 34-row pane of a resumed CLI Main whose old login expiry was fixed outside Talos. Row 2 is the
  old system line `∷ Login expired · Please run /login` that Claude Code redraws from the transcript, then an ordinary transcript, an empty input box and the normal footer (no `Not logged in`).
  It is not a sign-in screen: `DialogMatcher.liveClassify` reads it as no dialog (`LoginScrollbackTests`).
- `login-expired-reconstructed.txt`: RECONSTRUCTED, not a capture (issue 1453; the same note is in `../real-2.1.346-login/README.md`): the layout of the real 2.1.346 scrolled-out pane with `∷ Login expired · Please run /login` on the row above the input box and `  Haiku 5.5 | █░░░░░░░░░ 14% | handoff: 15h           Not logged in · run /login` as the status line under it (both lines read, blank-stripped, from the real live-expired screen; no raw bytes exist, issue 1455). A live sign-in.
- `account-switch.txt`, `account-switch.ansi.txt`, `account-confirm.txt`: written by hand (issue 1288), not captures. The first two are Claude Code's "This session belongs to another account" Select as the issue quotes it (two placeholder accounts, four unnumbered rows, the cursor on `Exit Claude Code`, footer `Enter to confirm · Esc to exit`, a frame rule above; the `.ansi` copy colours the cursor row). `account-confirm.txt` is a GUESS at the screen after the fourth row is chosen (a Select with a `Continue` row): its words are invented, because that screen has not been captured, and the reader only needs a Select with one `Continue` row. Replace all three with captures when one is made.
- `context-hint-row.txt`, `context-hint-row-busy.txt`: written by hand, not captures: the idle input box with the context part Claude Code 2.1.353
  draws on the footer row ("N% until auto-compact", named in the 2.1.353 bundle's own comment; the live incident of 2026-12-20 refused it), the second
  with "esc to interrupt" after it. The row is built from that template, not read off a live pane. For #2105.
- `context-hint-row-talos.txt`: written by hand, not a capture: the same countdown part at the right end of Talos's own status-line row (where the real
  `auto-compact next` of `../real-2.1.353-autocompact-next` sits), then the mode row with "esc to interrupt". For #2105.
