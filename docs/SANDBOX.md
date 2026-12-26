# Sandbox: a throwaway Talos to break

`pnpm sandbox` starts a complete, separate Talos on this machine and lets a script or an agent act as its owner: send
messages, answer cards, change settings, pull the network, kill processes, damage files, and read what happened. It
exists so that an agent can try to break Talos without going near the Talos you use.

Every command prints one JSON object on stdout. Exit code 0 means it worked, 1 means it did not (`"ok": false` or an
`"error"`), 2 means the command line could not be read. Progress lines go to stderr.

## What a sandbox is

| Part           | In a sandbox                                                                                                              |
| -------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Relay          | The real relay (the built bundle) on `127.0.0.1`, a free port, its own database and keys. Never the one on the internet.  |
| Talos home     | `<root>/home`, made by `talos-app init`. Never `~/.config/talos` or the Mac app's folder.                                 |
| Supervisor     | The real `talos-app supervise` on its own tmux server, `tmux -L talos-sandbox-<id>`. Never `tmux -L talos`.               |
| Main           | `claude` in that tmux server, in `<root>/agent`: a scripted fake by default, the real one with `--real-claude`.           |
| Bridge         | The real bridge, started by Main as its MCP server, with `<root>/userhome` as its home folder and `<root>/inbox`.         |
| Phone          | A device key enrolled through `talos-app enroll` and the setup-code sign-in (no passkey), confirmed at the Mac's prompt.  |
| Off on purpose | Telegram and iMessage plugins, claude.ai connectors, the browser tools, the scheduler, speech, the owner's user settings. |

`<root>` is `/tmp/talos-sandbox-<id>` (`TALOS_SANDBOX_BASE` changes the folder it sits in). Nothing outside it is written,
with one exception: with `--real-claude`, Claude Code saves the session's transcript under `~/.claude/projects/` in a
folder named after the sandbox's agent path, and records in `~/.claude.json` that the folder was trusted. `down` removes
the transcript folder; the one entry in `~/.claude.json` stays.

It is safe to run from inside a Talos session: nothing of that session's identity reaches a sandbox.

## Start, look, stop

```bash
pnpm sandbox up                       # fake claude; about ten seconds; prints the id and the status
pnpm sandbox up --real-claude         # the real claude with --model haiku (your Claude sign-in, your plan's usage)
pnpm sandbox up --real-claude --model sonnet
pnpm sandbox status <id>
pnpm sandbox list
pnpm sandbox down <id>                # or: pnpm sandbox down --all
```

`up` builds the relay bundle first (`--no-build` reuses the one in `apps/relay/dist`). If any step fails it takes down
what it started and exits 1; `--keep-on-fail` leaves the pieces in place for a look.

`status` reports each part: the relay (`alive`, `healthy`), the supervisor (its own status file: `phase`, `panePid`,
`restarts`, `needsYou`, `bridgeLive`), Main (`ready` is true when the supervisor says running, this start's bridge is
live and it holds its relay socket), the bridge, and the tmux command that shows Main's terminal read-only.

`down` stops only what `up` started and removes the root. `leftovers` lists anything it could not stop; an empty list and exit 0 mean
nothing is left. Always run it when you are done.

### The fake claude

No model is called. It answers every owner message with `ack: <text>` through the bridge's `reply` tool, and answers an
approved card with `card_result ok`. A message that starts with one of these words does something else:

| Message             | What the fake does                                                       |
| ------------------- | ------------------------------------------------------------------------ |
| `!card <title>`     | raises a low-risk decision card in that thread, then replies with its id |
| `!slow <ms> <text>` | replies after a delay                                                    |
| `!burst <n>`        | sends n replies in a row                                                 |
| `!silent`           | does not reply                                                           |
| `!hang`             | stops answering from then on, while staying alive                        |
| `!exit <code>`      | exits with that code: 0 is a clean exit, anything else a crash           |

It writes what it was told and what it did to `<root>/fake-claude.log` (`drive <id> log --which claude`).

### The real claude

`--real-claude` runs the `claude` on your PATH with your sign-in. It is started with only the sandbox's bridge as an MCP
server (`--strict-mcp-config`), without your user settings (`--setting-sources project`), with both channel plugins, the
connectors and all hooks off, and without your `CLAUDE.md` or memory files. A real session costs real usage; `haiku` is
the default for that reason.

A real `claude` stops at the development-channels warning every time it starts. `up` answers it once; a Main the
supervisor restarts later waits at it until someone does. `up --real-claude --auto-dev-channels` answers it on every
`drive` command and while `kill-main` waits for the restart too. It is off unless you ask for it: the product itself
never answers that warning on its own.

Three things differ from a real install, on purpose:

- **The bridge is called `talos-sandbox`, not `talos-app`.** The Mac app will not start your own Main while another Claude session runs with the channel `server:talos-app`. The agent's tools are therefore `mcp__talos-sandbox__reply` and so on.
- **One line is added to the system prompt**: answer through the `reply` tool, because nobody reads the terminal.
- **`up` answers two start-up dialogs**: "trust this folder" (it moves the cursor to the trusting answer first; for a
  folder under `/tmp` the cursor starts on "No, exit") and the development-channels warning, only when the highlighted
  row is the local-development one. Any other dialog is left alone: look with `drive <id> screen` and answer with
  `drive <id> keys`.

## Did new agent text change what the agent does?

`node --experimental-transform-types scripts/agent-text-check.ts --old <sha> --new <sha>` sends ten test messages to a real
Claude in sandboxes, with each commit's text, and prints how often each was handled right; it sends nothing until you add
`--go`. Run it by hand when the agent text has changed (it costs real usage, and is not part of the tests, the gate or CI).

## Drive it

```bash
pnpm sandbox drive help                                   # every action, with its options
pnpm sandbox drive <id> <action> [--name value …]
pnpm sandbox drive <id> <action> --json '{"name":"value"}'
echo '{"thread":"general","text":"…"}' | pnpm sandbox drive <id> send --stdin
```

Options can be given as `--name value`, or all at once as a JSON object with `--json` or on stdin with `--stdin` (the way
to send text with quotes, newlines or unusual characters).

`drive help` lists every action. The ones that play the owner (`send`, `card-answer`, `config`, `raw` and the like) open the phone's socket, do
one thing and close it, with frames signed by the phone's device key, as the app signs them. The others touch only what the sandbox started or
wrote: `offline` and `freeze-bridge` play a lost network and a sleeping Mac, `kill-main` and its kind kill a process, `corrupt` damages one named
file and keeps a copy for `restore`, `log` and `screen` show what happened.

The answer of `send` has `reply`, `receipts`, `system_rows` (notices the Mac or relay added), `errors`, and `socket_closed` with the close code when
the relay hung up. `--wait false` returns once the relay has the message.

## How to try to break it

Work one idea at a time. Before each, note `status`. After each, check four things: did the owner get an honest answer
(a reply, or an error that says what happened), is anything shown as done that is not, did Main and the bridge come back
(`status`, `main.ready`), and does a plain `send` still get its reply. Read the logs when an answer surprises you. A
finding is a command sequence someone else can run, plus what you expected and what you saw.

Use a fresh sandbox when a test leaves things in a state you cannot explain, and `down` every sandbox you start.

## What it cannot do yet

- **Thread sessions run with the fake claude.** `thread-dedicated` routes the thread to its own session, which starts the real bridge in worker mode.
  `scripts/sandbox-workers.test.ts` (`TALOS_SANDBOX_E2E=1`, Linux only) proves it, and `supervise restart-thread`. With `--real-claude`
  the supervisor has no login shell (Main's environment stays only what `up` builds), so a thread session's start is held.
- **The app itself.** The driver speaks the protocol; it does not render the web app. Screen bugs need a live look in a
  browser (no browser tests are kept).
- **Push, speech, attachments.** No push service is configured, speech is off, and `send` carries text only.
- **The Mac menu-bar app.** Not started; its supervisor is the Swift one, which this does not exercise.
- **The fake's session is never saved**, so a restarted fake Main starts with the same session id rather than resuming;
  resume behaviour needs `--real-claude`.

## Where the code is

`e2e/sandbox.ts` (the command), `e2e/sandbox/up.ts` (up, down, status), `e2e/sandbox/drive.ts` (the actions),
`e2e/sandbox/phone.ts` (enrolment and the socket), `e2e/sandbox/fake-claude.ts`, `e2e/sandbox/relay-main.ts`,
`e2e/sandbox/state.ts`. The tests are in `scripts/sandbox.test.ts`: the quick ones (arguments, whose processes `down` may
signal, which rows count as a reply) run with `pnpm test`; the whole-sandbox run (up, drive, kill, restart, down) takes about
half a minute and runs with `pnpm test:sandbox`.
