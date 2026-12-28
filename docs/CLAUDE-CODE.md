# Talos app: Claude Code integration addendum (rev 2.1)

> Built; the code decides. Code comments quote the section numbers (`C1`...), so those stay as they are. SPEC is the original build
> spec, which is no longer in the repo.

## C1. What Claude Code does

### C1.6 Permission modes (the bypass question)

- "Claude Code doesn't auto-approve the following in any mode, including `bypassPermissions`": tools matched by an
  **explicit ask rule**, connector tools an org set to `ask`, `AskUserQuestion` and MCP tools marked
  `requiresUserInteraction`, critical-path `rm`, cross-session safeguards
  ([permission-modes](https://code.claude.com/docs/en/permission-modes.md), "Actions no mode auto-approves").
- "Allow rules have no effect in `bypassPermissions`"; deny rules block in every mode (same page).
- Ask rules match nested subcommands ("`cd /tmp && git clean -f`" still prompts for `Bash(git clean *)`) and match past
  leading variable assignments ([permissions](https://code.claude.com/docs/en/permissions.md)).
- A PreToolUse hook "allow" doesn't skip a matching ask rule (permissions, hooks section).

## C2. Session visibility

Everything here comes from the Talos mod (C2.3). An agent's own report, transcript parsing and `claude mcp list` / `get` are never a source.

### C2.2 Models (`packages/protocol/src/session.ts`)

Inbound engine data is parsed leniently (every field optional, `.passthrough()`); outbound frames stay strict.

MCP health is honest: a server with tools in `$.tool.list()` is `connected`; anything else is `unknown`.

### C2.3 The Talos mod (`plugins/talos-app-mod/`, plain files, not a pnpm workspace)

- Loaded with `--plugin-dir <TALOS_APP_DIR>/plugins/talos-app-mod` on the launch line.
- **Capability check, not version check.** At `session.start` the mod tests `typeof` for every method it uses and
  reports `capabilities[]`; the app shows a control only if its capability is present.
- **Bridge link.**
  - Server name: the mod finds the bridge in `$.tool.list()` by its `talos_mod_hello` tool, not by a hard-coded name.
  - `talos_mod_hello` takes a proof made with `mod.key` (0600, in the Talos home); the key itself never travels ([the mod's README](../plugins/talos-app-mod/README.md), "The key"). Allowed whenever the bridge has no live mod (no sync for 30 s).
  - `talos_mod_sync {mod_key, state?, inventory?, events?, results?}` → `{controls}`. Runs from a timer every 2 s, never inside an event hook.
  - **Guard, fail closed.** `on('tool.check', …)` matches `mcp__*__talos_mod_*` for every caller, main or subagent
    (`e.agentId` set or not), returns `{decision:'deny'}`, wrapped in `.catch(() => ({ decision: 'deny' }))`.
  - **What the key is.** Hygiene, not a boundary: in bypass mode the model can already run anything the mod can. The
    boundary is the bridge: it verifies `osig` on every `session.control` and applies C4.2 **before** queuing it. No
    security decision ever rests on mod-reported data; at most it marks a card "may already be answered".

### C2.3a When Claude Code passes the mod's hooks by (Team and Enterprise organizations)

On a machine with managed settings, and for every Team and Enterprise Claude organization (Talos's own market), the bundled
`cc-plugin-sec-default@builtin` seats itself outermost. It can send an event on past user plugins: the mod's hook for it then
never runs, and Claude Code says `talos-app-mod: its <event> hook was skipped. "cc-plugin-sec-default" runs first and sent the
event on past it.` A mod loaded with `--plugin-dir` cannot move. A settings.json hook is not a plugin and runs whatever the order, so **nothing Talos needs
may depend on a mod hook running**. Two things would be lost and are covered by the kit's settings hooks (`kit/hooks/mod-fallback.py`): a background shell's end (written at each turn end to `state/agents-stop/<session>.json`) and the model switch past Claude Code's confirmation (C4.4).

### C2.5 Frames

| type                     | direction        | durable                                                     | fields                                                                                                                                                                                                 |
| ------------------------ | ---------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `session.state`          | bridge→relay→app | no; relay keeps the last, sends it in `ready.session_state` | `state`                                                                                                                                                                                                |
| `session.inventory`      | bridge→relay→app | no; last one in `ready.session_inventory`                   | `inventory`                                                                                                                                                                                            |
| `session.control` 🔏     | app→relay→bridge | yes                                                         | `control_id` (ULID), `thread_id`, `action` (`stop`\|`compact`\|`command`\|`clear`), `turn_id?` (required for `stop`), `command?` (builtin name), `args?` (≤500), `stepup?` (C3.6), `device_id`, `osig` |
| `session.control.result` | bridge→relay→app | yes                                                         | `control_id`, `ok`, `text` (≤4000, plain), `at`                                                                                                                                                        |
| `session.list`           | bridge→relay→app | no; last one cached                                         | `sessions` (C4.6)                                                                                                                                                                                      |
| `session.spawn` 🔏       | app→relay→bridge | yes                                                         | `spawn_id`, `thread_id`, `kind` (`subagent`\|`background`\|`cloud`), `prompt` (≤4000), `device_id`, `osig`                                                                                             |
- Controls and spawns join `CONSUMABLE_FRAME_TYPES`. For them **"consumed" = the result was recorded** (in
  `history.sqlite`), not "pushed as a notification", so a relay replay after a bridge restart finds the id in the
  persisted seen-ids and re-sends the stored result instead of running twice. A history kept aside (docs/bridge.md) has no stored results, so a control the owner signed before
  the reset time (plus 2 min of phone clock) is refused with `control_stale` and run by nothing.
- Stale guard: a control older than 2 min is refused (`card_expired`-style code `control_stale`). Stop also carries the
  `turn_id` the phone showed; the mod passes it to `$.turn.abort`, which refuses a mismatch itself.

---

## C3. Permission prompts on the phone (replaces SPEC 4.9 and the v1.1 row)

### C3.1 Making prompts exist in bypass mode

- The switch, its default and what an existing install keeps: [bridge.md](bridge.md), "Permission prompts on the phone". A worker (`server.ts`) never declares the permission capability and relays nothing over MCP; its prompts, and Claude Code's own built-in ones, reach the phone through the PermissionRequest hook (C3.9).

- `talos-app install-ask-rules --agent-dir <dir> [--dry-run]`: shows a diff of the agent folder's
  `.claude/settings.json`, asks y/N, adds a short `permissions.ask` list. Generic default (edit before saving):
  `Bash(git push *)`, `Bash(rm -rf *)`, `Bash(rm -fr *)`, `Bash(rm -r *)`, `Bash(gh pr merge *)`,
  `Bash(gh release create *)`, `Bash(npm publish *)`, `Bash(* deploy *)`, `Bash(sh *)`, `Bash(bash *)`, and a set of rules for `rollback` and `restore-last-good` such as `Bash(*talos-app rollback*)`, `Bash(*cli.ts rollback*)`, `Bash(*cli rollback*)`. A rule matches the command text, so an agent can get past one: they are a speed bump, not a boundary.
  An ask rule has nobody to ask in a headless run (a scheduled job), so there the call is refused. Ask rules apply
  per subcommand (permissions, "compound commands"), so a pipe-to-shell is caught by the `sh`/`bash` rules, not by a
  `curl … | sh` pattern.

### C3.2 The card

- **Kind** `'permission'` (the `card` tool's "destination required" rule exempts it;
  the agent's `card` tool **refuses** `kind:'permission'`: only the bridge mints them).
- **Binding** = `{request_id, tool_name, description, input_preview}` exactly as received, inside `payload`, so
  `payload_hash` covers all four.
- **Rendering**, plain text only (`body_format:'plain'`), no markdown anywhere:
  1. Title `Allow <tool_name>?`
  2. `input_preview` in a monospace field, **first**, never truncated by the app (scrolls)
  3. "Claude's summary:" + `description`, after it
  4. `primary_label: "Allow"`, `kill_label: "Deny"`, `allow_edit:false`, `allow_revise:false`, `origin:'background'`
- **Hidden parts.** If any field contains the elision marker (`⋯ … code points elided ⋯`) or `(value unserializable)`,
  the card keeps Allow, with the note "Not all of this call is shown: …" (C3.6).
- **Risk.** `low` for every tool (C3.6).
- **Lifetime.** As long as the request: `expires_in_s` = 7 days. Claude Code ignores a verdict for a closed id, so a
  long-lived card is harmless.

### C3.3 Verdict path

- The bridge keeps the set of **open request ids** it received. A signed `card.resolve` passes the SPEC 4.5 ledger
  checks, then: PRIMARY → `permission{request_id, behavior:'allow'}` only if the id is still in the set; KILL → `deny`.
  The id leaves the set after one verdict.

### C3.4 Closing a card answered elsewhere

- Never supersede because a later request arrived (parallel prompts from subagents are normal).

### C3.5 Threat model

Every channel that declares the relay can answer, and the first answer wins: [bridge.md](bridge.md), "Permission prompts on the phone". "The prompt is over" stands in C3.9.

### C3.6 Step-up for approvals

- **No step-up on a permission card, whatever the tool (owner, 2026-11-13).** `permissionRisk()` is always `low`, so the relay
  asks for no token, the app no Face ID, and the iPhone notification offers Approve (when its text is the whole call). A card
  that does not show all of its call (`⋯`, a cut `…`, `[REDACTED]`, too long, a Claude Code older than 2.1.234) keeps Allow with
  a note saying what is not shown. A repeated request id is the one refusal.
- `permission_relay` needs no step-up (owner, 2026-11-14): the app changes it with a signed `config.patch`; the agent cannot.

### C3.9b The end of a turn in a terminal thread: a message that waits

The Mac app types one line into a thread's terminal for a new message, and does not type when it cannot read the screen for certain. So it also registers
`permission-relay.py` on `Stop` in that session's settings (`WorkerSpec.swift`; not for Main, not for a thread on the SDK). The hook sends the hub
`{t:"turn_end", id, thread_id, pid, nonce}`, proven as `perm` is, and gets `{t:"turn_end_result", id, waiting}` (`hub/turn-end.ts`). Only on `waiting: true`
it blocks the stop with the same fixed line the app types; the message itself comes through `read_inbound`.

- **Never both**: the hub says yes only while `workers.json` shows the line as owed and not typed in a session that is not being ended, for a message at least 15 seconds old. It writes that
  line's deadline to `workers/<id>/handed`, and the app drops exactly that line. A newer message has a later deadline and is typed as always.
- **Never a loop**: one yes for each message. **Never lost**: still unread after a minute, the hub writes a fresh wake and the app types the line.
  A bridge that restarts within that minute forgets this; the message is then offered to the owner at its own deadline, as any unread one.
- **Never in the way**: the hook gives up after three seconds, and every doubt lets the turn end.

### C3.10 "Waiting on you" gaps with no card: the Notification hook

An MCP elicitation dialog has no card. Claude Code runs `Notification` hooks for it (`notification_type: elicitation_dialog`; a permission prompt is
`permission_prompt`, the permission hook's job; `idle_prompt` is NOT used, see below). The kit's `hooks/notification-relay.py` sends the hub ONE line,
`{t:"notify", id, kind:"ask", pid, cwd?, session_id?, thread_id?, nonce?}` (protocol `hub-notify.ts`), proven exactly as `perm` is (a thread session
names its thread, pid and nonce; the main session names none). It never sends the notification's `message`: the bridge writes the sentence itself
(`permission/needs-you-words.ts`), so nothing a session sends is ever shown as text.

- **The notice** (`permission/needs-you-notice.ts`): one system row in the session's thread (Main: the default thread) with an `open_terminal` action
  (Main's is `main`, a thread's is its own id). The app shows the action where it can open a terminal. The notice says
  "The main agent asked you something at its terminal." for Main or "<thread> asked you something at its terminal." for a thread.
  It is a normal (pushed) notice, at most one per thread
  per ten minutes (kv `needs_notice:ask:<thread>`, set before the post). The hub always answers `notify_result`, and the answer decides nothing. One
  `notify` per connection; a notify line on a connection that is already a worker's link or an open permission request is ignored, never answered or ended.
- **The hook** exits 0 and prints nothing whatever happens, waits at most four seconds IN ALL (one monotonic deadline for the connect and the reads), does
  nothing in an unattended (`claude -p`) run, in the agent folder's copy inside a thread session, or with no live bridge (the bridge.pid proof as for the
  permission hook), and honors `TALOS_TEST_SANDBOX` (the kit's hub fence, `test-hub-fence.sh`). Its own off switches: `notification-relay.off` and
  `TALOS_NOTIFICATION_RELAY_OFF=1` (`TALOS_NOTIFICATION_HOOK_WAIT_S` only shortens the wait).
- **Trust**: any process of the same user that can reach the hub socket can post Main's notice (fixed words, one per ten minutes): the same trust as a
  main-session `perm` line, which shows no nonce either.

### C3.7a Questions at the terminal: the PermissionRequest hook answers them (item 6)

`AskUserQuestion` is interactive-only (a `claude -p` run does not offer it). Claude Code runs BOTH hooks for it with no channel involved: PreToolUse
and **PermissionRequest** (`tool_name: "AskUserQuestion"`, `tool_input: {questions:[{question, header, multiSelect, options:[{label, description}]}]}`).
A PermissionRequest hook that answers `allow` with `updatedInput = {...tool_input, answers:{"<question text>":"<label or typed words>"}}` completes the
tool WITHOUT the pane: Claude Code shows `User answered Claude's questions` and `Allowed by PermissionRequest hook`, and the model gets "Your questions
have been answered: ...".

- **The mirror** (`apps/bridge/src/permission/question.ts`): in `runHook`, an AskUserQuestion whose input has the shape (1 to 4 questions, 2 to 4 options each)
  is not a permission card. At once, ONE `dialog` card per question (kind `agent_question`) goes to the agent's thread (Main: the default thread): the question,
  its options as buttons, and an "Other" button that takes the owner's words. Answered by the owner's signed `card.resolve` (the existing ledger and signature
  checks; `precheck` accepts only a primary tap on one of its buttons, words only on "Other"); first answer wins; a multi-select is offered as one choice.
  "Other" also takes photos and files (`permission/question-files.ts`).
- **The answer**: when every question has one, the hub sends `perm_result` `decision: "answer"` with `answers` keyed by the question's POSITION (`"0"`, `"1"`),
  plus `choices` (position to option index) for each tapped option. The hook puts its own question text and label back in.
- **A bridge restart mid-wait**: the hook sees the connection close, waits a second and asks again (an AskUserQuestion only, at most 60 tries and never past its
  own wait), so the new bridge makes new cards and a new timer.
- **The unblock**: after ten minutes (`questionUnblockMs`) the unanswered questions get EXACTLY "(No answer from the owner. This is Talos, not the
  owner.) No answer yet; carry on with other work and ask again later." (`permission/question-words.ts`), the answered ones keep their answers, the
  cards expire (`unblocked`), once.
- **Answered at the terminal**: Claude Code ends the hook; the cards close, the timer is canceled, nothing is sent.
- Permission prompts are untouched and never fail closed. The Mac's pane reader makes no second `agent_question` dialog card for a thread while one of
  these is pending, or was answered in the last 8 seconds (`DialogCards.mintNew`). Off with `permission_relay` (the question then stays at the terminal as before).

### C3.8 Not covered

Workspace trust, MCP consent, the dev-channel warning, the bypass disclaimer, login: startup dialogs, not tool prompts.


### C3.9 Prompts the relay cannot carry: the PermissionRequest hook

Two kinds of prompt never reach the channel relay: Claude Code's own built-in ones (the "Dangerous rm operation on critical
path" prompt shows even in bypass mode and is blocked by Claude Code itself after about 2 minutes), and every prompt of a thread's
own session (a thread session is not a channel). Claude Code does run `PermissionRequest` hooks for both.

**Deny with a note.** On a hook card the owner can tap "Deny and tell your agent why" and add a few words. They travel in the signed `note` of the `kill` `card.resolve` (at most 300 code points) and reach the agent in the hook's deny `message`. They are cleaned by the bridge and again by the hook, and never written to a log. A channel-relay card takes no note: the verdict has no room for words.

- **The hook** is `kit/hooks/permission-relay.py`, registered on `PermissionRequest` (every tool, `timeout: 3600`) by the kit's
  settings template, so `settings-merge.py` adds it to an older agent folder. A thread session gets the same hook in its own
  `--settings` file (`WorkerSpec.withPermissionHook`, marked `TALOS_APP_PERM_HOOK_SOURCE=worker`). Its source is never a path guessed inside the agent folder, whose layout
  varies (an older one keeps its hooks in `scripts/claude-code/hooks/`), and never the checkout: a thread working in the checkout
  under acceptEdits edits its files without a prompt, so a hook read from there could be made to answer its own prompts (R1-1).
  - **The TypeScript supervisor** (worker-hook.ts) takes it from the active sealed kit release, never the checkout, and refuses the start when there is none or it fails its checks.
  - **Mac** (WorkerHook.swift, WorkerHookSource.swift): the app bundle's own sealed copy and nothing else
    (`Contents/Resources/talos-hooks/permission-relay.py` and the helper beside it, put there read-only by `build-app.sh` before
    the bundle is signed). Before every start the hook must really be inside the app bundle, a plain file (no link), with no
    write bit, owned by this account or root, in an app that is not inside the starting thread's folder or the agent folder; the
    bundle's code signature must hold and the bundle on disk must be the app that is running (by its code directory hash, so a
    bundle edited and then signed again does not pass). An app without the hook, or one that fails, refuses the start with that reason. `build-app.sh` takes the two files from the checked-out
    commit (`git cat-file blob HEAD:kit/hooks/...`), never the working tree, and fails when the working tree's copy differs: an
    edit a thread session left in `kit/hooks` is not sealed into the app.
  - **Mac only, the command and the interpreter**. A thread
    folder's `.claude/settings*.json` can set any variable for the session's hooks (`env`), and Apple's `/usr/bin/python3` is not
    an interpreter but the `xcrun` launcher, which runs whatever `DEVELOPER_DIR` names. So:
    - the command runs the interpreter under `/usr/bin/env -i` with only: `HOME`, the Talos home and the thread id (all three
      written into the command as text at the start, not read from the session), `PATH=/usr/bin:/bin`, `LANG`, the marker, and
      eight values passed through from the session because the hook reads them (the thread's nonce, the kill switch and its
      wait, `CLAUDE_PID`, `CLAUDE_CODE_SESSION_ATTENDED`, `CLAUDE_PROJECT_DIR`, `XDG_STATE_HOME`, `CHRONOS_CONFIG`). No
      `DEVELOPER_DIR`, `DYLD_*` or `PYTHON*` reaches it. The interpreter runs `-I -S` (the hook is standard library only);
    - python3 is never `/usr/bin/python3` or a copy of that launcher. The real one is named by its own path; with none the start is refused.
    - python3 is never inside ANY thread's folder, never inside the owner's home (but the app's own copy, `BundledPython.swift`), and a program that not every account can write. Looked at again at every start.
    - Claude Code runs the command with `/bin/sh` in the session's environment, so that shell imports the session's functions
      and options before `env -i` runs. It therefore does nothing but assign the copy's path and call `exec` (a special builtin,
      found before any function): the test that the copy is there and the run itself are made by a second `/bin/sh` that
      `env -i` starts clean.
    - What a command line cannot cover is not loaded at all. A thread session outside the agent folder starts with
      `--setting-sources user`: the folder's `.claude/settings.json` and `.claude/settings.local.json`, its git roots', and its project skills, commands,
      subagents and CLAUDE.md files are not read. Only the owner's own settings (`~/.claude`), the session's `--settings` and managed settings load. A session in
      the agent folder loads the kit's files there, as main does. Never wider than main: when main's own `--setting-sources`
      leaves out `user`, a thread-folder start is refused, and an agent-folder one gets main's sources.
      The instruction files it no longer loads (CLAUDE.md, .claude/rules, AGENTS.md and their local forms, from the home folder down to the thread folder) are handed over as text after the thread's preamble (WorkerInstructions.swift, `src/worker/instruction-files.ts`): regular files only, never through a link, 64 KB a file and 256 KB in all, `@path` imports not followed, what was left out named in the start's warning line. The folder chain's own `permissions.deny` and `ask` rules are carried into the session's `--settings`. Every thread session starts with `--system-prompt-snapshot=off`: with the default, an edited AGENTS.md would never arrive at a `--resume`.
    - The ALLOW-lists stay as defense in depth: in `env`, only Claude Code's own tunables and `TALOS_RECALL_RERANK` (`WorkerHook.allowedEnv`),
      each a plain value; outside the agent folder, only `$schema`, `env`, `permissions`, `model`, `includeCoAuthoredBy`,
      `alwaysThinkingEnabled`, `outputStyle`, `claudeMdExcludes` and `skillOverrides`, with `permissions` holding only `deny`, `ask` and `defaultMode`. Outside the agent folder a file with more
      is a WARNING: the start goes ahead (the file is ignored) and the thread gets one line naming the file and the key when it
      is a plain name; the audit has `worker_folder_settings_ignored`. The agent folder's files carry the kit's hooks and status
      line by design, so only their `env` is held to the list, and there a breach still refuses the start.
    - In the agent folder these refuse the start (the thread's line names the file; at most one new reason a minute; the audit has
      every one); in a thread folder, where none of it loads, each is a warning in the same line as the settings (Hestia's F2), in the
      folder, every folder above it up to its git root, and each git root: `.claude`, anything under it (`.claude/worktrees`
      is not walked), `.mcp.json` or `.env` that is a link (everything is opened from the folder down with O_NOFOLLOW, one level
      at a time); a subagent (`.claude/agents/**/*.md`), skill (`.claude/skills/**/SKILL.md`) or command
      (`.claude/commands/**/*.md`) whose frontmatter has `hooks`, `allowed-tools` (or `allowedTools`), `mcpServers` or
      `permissionMode`, or that cannot be read for certain;
      a `.git` that is a link, or a git pointer Claude Code would follow elsewhere.
    - Every session's settings deny Edit, Write, MultiEdit and NotebookEdit of `<f>/.claude`, `<f>/.claude/**`, `<f>/.mcp.json`
      and `<f>/.env*` for its own folder, each folder above it up to its git root, its git roots, the agent folder and every
      other thread's folder; and of the settings, `agents/**`, `skills/**` and `commands/**` of `~/.claude` and
      `CLAUDE_CONFIG_DIR`, their `.claude.json`, CLAUDE.md, `plugins/**`, `hooks/**`, `rules/**` and `output-styles/**`, and
      `~/.claude.json` (the owner's user-scope MCP servers); every `.claude` at any depth under the agent folder (a nested one
      loads when the session reads a file beside it); and the scripts the agent folder's and the owner's settings run and the agent folder's `hooks/**` and `kit/hooks/**`: a PreToolUse hook
      can answer "allow", so a thread that edits one could approve its own calls and main's. Every thread session's settings also carry
      `disableAutoMode: "disable"`, `disableSkillShellExecution: true` and deny `EnterWorktree`.
    - SHELLOPTS, BASHOPTS, PS4, ENV, BASH_ENV, GCONV_PATH, CLAUDE_CODE_SHELL_PREFIX and every `BASH_FUNC_*`, `LD_*` and `DYLD_*`
      are stripped from every session's environment, main's
      included, and `desktop.json` cannot set them (`ClaudeEnvScrub.shellStartup`).
      For an agent-folder session the hook runs the same checks again at every prompt (a hooked subagent added mid-session is
      seen) and a hit keeps the prompt at the terminal; for a thread folder each finding is one stderr warning and the prompt
      goes on.
      This stops only an
      honest hook: if the session's shell was already steered, the check never runs, so the start-time refusal and the deny
      rules are what hold.

  At every start the hook and its helper are copied into `$TALOS_APP_HOME/workers/_hook/` (0600: the fenced, owner-only home;
  `workers/` and `_hook` each made one level at a time and refused when either is a link, so nothing is made through one, R1-9),
  and the command runs that copy with the python3 the session's PATH names outside the thread's folder and the agent folder. A hook that cannot run, or no python3, refuses the start before it takes a slot (`worker_hook_missing`
  in the audit, and a line in the thread), never a silent fallback to the terminal.In a thread session the agent folder's copy stays silent, so one prompt
  raises one card.

  Verified against Claude Code 2.1.318 (hooks reference, and real runs): stdin carries `session_id`, `cwd`, `permission_mode`,
  `tool_name`, `tool_input` and `permission_suggestions`, with no `tool_use_id`; stdout is `{"hookSpecificOutput":
  {"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}` (or `deny` with a `message`); an exit-2 or a failing hook
  leaves the prompt as it is. Interactive sessions set `CLAUDE_CODE_SESSION_ATTENDED=1`, `claude -p` sets `0` and the hook stays
  silent there, so an unattended ask is still refused (C3.1).

  **"Allow for this session" (Wave 1, 1.10).** The hook also reads `permission_suggestions`. It keeps a suggestion only if it is an
  `addRules` with `behavior: "allow"`, every rule is for the call's own tool and has a `ruleContent` with at least one literal character (not a blank, `*`, `?`, `:` or `/`)
  before its first wildcard (`*`, `:*`, `domain:*` and `//**` are whole-tool allows and are never offered), nothing is longer than
  64 (tool) or 160 (content) characters, there are at most 3 rules, and no text has a hidden character. One thing off and the
  whole offer is dropped, never cut. A whole-tool rule (no `ruleContent`), `setMode`, `addDirectories` and deny or ask rules are
  never offered. The kept rules go to the bridge only as words to show (`suggest` on the `perm` line); the bridge puts them on the
  card as `session_allow`, outside the card's binding. The owner's signed `card.resolve` (primary, `session: true`, and `session_hash`, the
  sha256 of the canonical {tool, content} list the button showed) makes the hub answer `allow` with `session` and `session_hash`. The
  bridge drops the session part (a plain allow) when the hash is not that of the rules it holds (a relay rewrote the button), when
  there is no hash (an older app), or when the explainer called the call a mismatch; the hook checks the hash against its own rules
  too. The hook then prints its OWN stored copy of Claude Code's offer, with `destination`
  forced to `"session"`: `{"behavior":"allow","updatedPermissions":[{"type":"addRules","rules":[{"toolName":"Bash",
  "ruleContent":"python3 -c *"}],"behavior":"allow","destination":"session"}]}`. The bridge never names a rule, and nothing is
  written to a settings file. The channel relay road has no field for it.

- **The road** is the hub socket (`$TALOS_APP_HOME/run/hub.sock`, 0600 in its own 0700 folder in the 0700 data folder): one `perm` line (`HubPerm`: tool name,
  the exact tool input, the Claude Code pid and cwd, and for a thread session its id and nonce), one `perm_result` line back
  (`allow`, `deny` or `none`). Before it sends anything the hook checks that the socket's peer is the live bridge (peer pid from
  `LOCAL_PEERPID`/`SO_PEERCRED` equals the pid in `bridge.pid`), so a stand-in listener never sees the call and cannot hand back an
  `allow`. Only the bridge mints the card, through the same `composePermissionCard` and ledger as the relay: title `Allow <tool>?`,
  risk `low` for every tool (C3.6; no Face ID before Allow).
- **What the card shows: the owner's rule is "if he can see what the approval is for, he can approve it from his phone".** Every hidden, invisible or direction-changing character is drawn as a marker, and the card STAYS Allow-able. A part that cannot be shown at all is a note on the card (C3.6). A card has no Allow when Claude Code repeated a request id, or when the card is not exactly what the bridge composed. A card for a request with no proof says who asked (`[asked by pid N in <cwd>]`).
- **One tap, plain words, and the code behind Details** (owner, 2026-12-23: "Yes, build it like this"). The card is the same on a
  computer and a phone. Its face has a plain title that names the action where Talos knows it ("Delete a folder?", else "Do something on your Mac?", never calmer than the warnings
  under it), one sentence, every warning, then Deny and
  Details, then Always Allow (only when Claude Code offered a rule and the bridge can keep it: `always_scope`) and Allow. The face
  never shows code (below). The words are drawn by the app (`packages/protocol/src/plain-call.ts`) and are never stored: the card's own
  title stays `Allow <tool_name>?`, because the app and the bridge compare it, and what a tap signs does not depend on the words.
  - **The sentence** is, in this order: fixed words filled only from the call, used only when the call reads one way and every part of
    it is known, whole and ordinary text (an unknown field, a hidden or look-alike character, a quote mark, a path with `..`, a web address with a
    query: no fixed words); the plain explanation (C3.10), only for a call Talos recognizes as one that just shows or looks up something; else
    "Talos can't check this one.", with Deny as the main button and Allow as "Allow anyway", and under it what the agent wrote about the command: "Your agent says: “…”" (`Card.seen.says`; not where the explanation contradicts it). The agent's own words are never the title or the sentence.
    A command whose every step is known to read and nothing else, but has no words for each of them, says "Only reads files."; with a pattern such as `*` only when the Mac looked at the names it can bring (`Card.seen.plain_names`), and never beside a finding.
  - **Warnings stand on the face, never only in Details:** deletes, an email that can't be taken back, installs, sends over the
    internet, a change to a start-up, sign-in or agent file (`packages/protocol/src/permission-seen.ts`; the bridge also follows links for a file
    tool, not for a command), every finding of the floor (`Card.seen`, below), an explanation that finds more than the fixed words say,
    a part of a connector's call the sentence does not cover, a web address that can carry something out, a call to read carefully (`default_no`), and `card.warning`
    (what is not shown of the call). A tool's name can only add a warning, never take one away. A connector is named in quotes, by
    what it calls itself; any other tool is quoted by its whole name. A folder is "your" folder only under the home the bridge names, and a name with odd characters is called unusual.
  - **No code on the face, ever** (owner, 2026-12-24: "we don't show code in this app"). No command, field name, JSON or whole path: those stand
    in Details, complete. So the danger has to be said in words. Everyday commands and well-known connector look-ups have a sentence of Talos's own (`packages/protocol/src/permission-words.ts`, `permission-ordinary.ts`, `lookup-words.ts`). Everything else, and every call with a hidden part, a link, or no `Card.seen` (an older Mac), says that Talos can't
    check it. A finding that Talos can't read a part is one sentence: "Talos can't see everything this does." A call that names a password or a key says so.
    Of a connector's fields only those that mean something to a person stand there (To, Title, Message, Amount, Looks for).
  - **A file change is shown only for texts people write** (`fileChange.ts`: txt, md, rtf, csv): what is replaced and with what, or the new
    text, the first lines of each, how many more there are and how it ends. For a program or a settings file only the sentence and a warning.
  - **Always Allow says in words what it covers**, wide enough to be true of the rule; the exact rule stands in Details. On a card where Talos
    can't tell, the button comes only with Details open.
  - **An explanation that can't be relied on.** On a mismatch (Talos couldn't read all of the call, or Talos, the explanation and the agent's words
    contradict each other) the model's sentence always stands on the face, whole, behind the same words: "An AI's reading, not confirmed by Talos: …". Nobody
    judges what it says. All that Talos saw itself stands above it with the warning mark, in elements only `Card.seen` and the call can make.
  - **Details** opens in place, above the Allow row: the exact command or call, whole, in a box that scrolls, with "Ends with:" under it when
    it does; the tool's name; what the agent says about it, in quotes; the tag, the time limit, "Allow this until your agent restarts"
    with what it covers (C3.1 "Allow for this session": the rule lives as long as that Claude Code process), "Deny and tell your agent why" and the expiry.
    Allow is one tap on the card's face and nothing is gated on scrolling, zoom or opening anything. Allow
    exists only when the card is exactly what the bridge composed (`permissionCardAllowsPrimary`, re-checked by the bridge), and the
    bridge sends `allow` only for an owner-signed answer to this exact card.
    A notification Approve for a permission card needs the same rule and a call of at most 150 characters on one line
    (`PERMISSION_NOTICE_MAX_CHARS`); anything longer shows Open, which goes to the card.
- **Identity.** A thread session proves itself exactly as `hello` does (the supervisor's nonce, a pid inside the recorded pane's
  process group, a dedicated thread, a fresh supervisor) and its card goes to that thread only. A request with no thread goes to the
  default thread; one that carries a nonce without a thread is refused. Nothing in the request can name a thread it has not proven.
  For the main session the only gate is the socket (0600 in the 0700 data folder, plus the peer check above): a process of yours can
  raise a card in the default thread, which shows the call it names and releases an answer only to its own connection. At most 16
  hook requests are open at once.
- **No double card.** Only the session this bridge is the channel of can have a relay twin: its hook names its Claude Code pid, which must be one of the
  bridge's ancestors (the bridge runs under `bun run start` and a shell, so Claude Code is an ancestor, not the parent). The
  bridge keeps the relay cards it has made in the last 15 s; a hook request from that session waits up to 1.5 s for a card with the
  same tool and exactly the same whole input. A twin means the relay card answers and the hook answers nothing.
  Anything else, including a preview Claude Code cut or reshaped, is not a match: the hook raises its own card and says "Another card
  for this call can also approve this." A duplicate is a nuisance; a missing card leaves a prompt at the Mac and nothing on the phone.
  Every hook request gets its own card; one Allow releases exactly one hook.
  **One exception: a session offer (Wave 1, 1.10).** When a Main-session hook carries a rule offer that can be shown
  (`validSessionOffer`: a plain rule with content, for the call's own tool), the HOOK's card wins, because the channel's verdict has no
  field for a session rule.
  If the hook then ends with NO answer (it died, Claude Code ended it, it timed out, or its
  card could not be sent) the prompt may still be open, so the channel card it replaced, or the channel request it claimed, is raised
  again from the request the bridge kept (same request id, not a repeat). Only a channel request young enough to be a twin (15 s) is
  claimed.
  **The prompt is over: the exact call's result (PreToolUse record, 2026-11).** A card must not come back for a prompt the owner already answered at the terminal, and neither the hook's end nor the PermissionRequest input says which call it was. So **`kit/hooks/permission-pre.sh`** is a PreToolUse hook, a few lines of POSIX sh (about 10 ms a call, against about 45 ms
  for python), that never blocks, never prints and always exits 0 (an exit code 2 from a PreToolUse hook BLOCKS the tool call, so stderr is closed,
  every failure is `|| exit 0`, and the one write is done by a regular builtin: `:` is a special builtin and a failed redirect would end the script
  with 2). For every tool call it leaves one EMPTY file in `<app home>/run/pretool` (a folder 0700 that we own and that is not a link, else it
  does nothing; files 0600; every id at most 100 characters and the whole name at most 250), named `<key>.<session>.<agent or ->.<tool_use id>.<epoch>`, where `<key>` is the POSIX `cksum` of the tool name and
  the RAW `tool_input` text exactly as Claude Code wrote it (nothing is canonicalized, so the sh script and the python hook have nothing to
  disagree about; no tool input is ever stored). `session_id` and `agent_id` are read from anywhere outside `tool_input`, as the python hook reads
  them (a key inside the input is not the call's). The permission
  hook computes the same key from its own stdin (`_talos_common.pre_key`) and takes the id of its call only when exactly ONE record of its own
  session and subagent, younger than two minutes and not yet finished (no `tool_result` in the transcript or the subagent's file), has that
  key. No id (none, or several identical calls): everything is as before. **The bridge** then watches that card (`permission/transcript-watch.ts`) for a `tool_result` for exactly that id. Then the card expires as
  `prompt_over`, the hook is released with none, and nothing is raised again (a replaced or claimed channel card stays as it is).
  Registered in Main's `kit/templates/dot-claude/settings.json` (every tool, timeout 5) and, for a thread session, as its own
  command with the script embedded (`supervisor/pretool-hook.ts`, kept equal to the kit file by a test). Slow by design: a terminal Yes on a long Bash closes its card when the Bash ends, and identical parallel calls keep their cards.
- **Time.** The hook waits until it is answered or the prompt is over. Claude Code ends the hook at once when the prompt is
  answered at the Mac, but NOT when its own countdown blocks the call. So the hook also watches the session transcript for the `tool_result` of
  this very call;
  if the transcript never shows the call, only Claude Code ending the hook closes the card. It also ends within a second when the
  process that started it is gone, and runs as `exec python3` so Claude Code's signal reaches it. The hook's socket closing closes
  the card (`hook_gone`). The registered 3600 s timeout and the bridge's one-hour card ceiling are backstops. Switching
  `permission_relay` off, a stopping bridge and a failed card send close the card too.
- **Ask again (an SDK ask that ran out).** Only for a tool call of the thread's own agent (`ask_again` on the `perm` line; not an MCP
  form, not a sub-agent's call). The bridge's ceiling closes the card (`timeout_ask_again`), the call is refused, and the refusal names the
  card and tells the agent how to ask again. The app shows "Ask again" on that card: one ordinary message to its thread, without the card's id (the bridge tells the agent which card is meant, `ask-again.ts`), never an answer to
  the card. The agent makes the call again and Claude Code asks afresh, so a new card shows that call, whatever it is, and only its own answer
  allows it. Nothing holds the agent to the same call; the owner sees the real one. A CLI hook that gives up (`hook_gone`) shows no button:
  its prompt is still open on the Mac.
- **Fail closed.** The hook prints a decision only for the exact words `allow` or `deny` with its own request id, which the bridge
  sends only after an owner-signed `card.resolve` passed the ledger checks and `permissionVerdictFor` (the same function the relay
  path uses). No bridge, no socket, a stand-in listener, a refusal, a garbled or newer answer, an input over 250 KB, an error: no
  output, exit 0, and Claude Code's own prompt and default stay. Kill switch: `permission-relay.off` or `TALOS_PERMISSION_RELAY_OFF=1`.
- **Tests.** `apps/bridge/test/permission-hook*.test.ts`, `permission-pre-hook.test.ts`, `permission-result-watch.test.ts`, `kit/scripts/test-permission-relay.sh`, `apps/web/test/cards/card-phone-permission.test.tsx`, `WorkerCoreTests`. The hub socket path must stay under about 104 bytes: run them with a short `TMPDIR`.

---

### C3.10 Plain explanation of a permission card

Every permission card (the channel relay and the PermissionRequest hook alike) gets one plain explanation from an independent model, so a
non-technical owner can decide without reading the command. **It is advice beside the card, never part of it.**

- **What it sees.** Only the command (or the tool's input as JSON) and Claude's own description of it. No tools, no conversation, no
  repository, no files, no MCP servers, no connectors, no hooks, no plugins, no CLAUDE.md, no project settings.
- **What it makes.** One or two plain sentences, one tag (`Reads files`, `Changes files`, `Deletes`, `Sends over the internet`,
  `Installs`) and a mismatch flag for "Claude's description does not cover what the command does". On a mismatch the
  sentence stands behind "An AI's reading, not confirmed by Talos:", Deny becomes the main button and Allow reads "Allow anyway". The tag is in Details.
- **Never blocks.** The card goes out at once with `explain: {status:'pending'}`; the explanation follows as a `card.update` 1 to 3
  seconds later. Allow and Deny work before it arrives; an explanation that arrives after the card was answered or closed is dropped.
  If the explainer fails, times out (8 s) or answers anything but the exact format, the card says "Talos can't check
  this one.", unless the floor (below) has something to say about the command: then the card shows the floor's tag with a sentence made from the floor alone ("Talos could not get a plain explanation, but it
  sees that this deletes files."). A pending explanation older than 15 s on the phone reads the same way.
- **Runs on your own Claude CLI** (your plan; no API key, no bill; an `ANTHROPIC_API_KEY` in the environment is removed for this run).
  Found the way the live launch finds it: `claude` on the bridge's PATH. None found: no explainer, cards exactly as before.
  **Switch it off** with `TALOS_EXPLAINER=off` (also `0`, `false`, `no`) in the bridge's environment or `bridge.env`; restart the bridge.
- **The exact command** (`apps/bridge/src/permission/explainer.ts`, `explainArgv()`), headless, with the call piped on stdin. Flags are as
  documented in the Claude Code CLI reference unless marked:

  | Flag or variable                                                           | Why                                                                                                                                                  |
  | -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `-p "<fixed line>"`                                                        | print (headless) mode; stdin carries the data                                                                                                        |
  | `--model haiku`                                                            | the fast, cheap class (alias per the CLI reference)                                                                                                  |
  | `--output-format json`                                                     | one JSON envelope; the answer is its `result` string                                                                                                 |
  | `--max-turns 1`                                                            | one model turn                                                                                                                                       |
  | `--tools ""`                                                               | no built-in tools (an empty list disables all)                                                                                                       |
  | `--strict-mcp-config --mcp-config '{"mcpServers":{}}'`                     | only the (empty) config: no user, project or plugin MCP servers                                                                                      |
  | `--safe-mode`                                                              | all customizations off: CLAUDE.md, skills, plugins, hooks, MCP servers, output styles, auto memory. Login and model selection work (unlike `--bare`) |
  | `--no-chrome`                                                              | no browser integration                                                                                                                               |
  | `--disable-slash-commands`                                                 | no skills or commands                                                                                                                                |
  | `--no-session-persistence`                                                 | nothing saved to disk                                                                                                                                |
  | `--setting-sources project`                                                | reads only the empty temp folder's own `.claude/settings.json` (there is none): no user-scope `apiKeyHelper`, `env` or `enabledPlugins`              |
  | `--settings '{"disableAllHooks":true,"disableClaudeAiConnectors":true,…}'` | hooks, status line and claude.ai connectors off; `--settings` outranks the files                                                                     |
  | `--system-prompt <fixed text>`                                             | replaces the default prompt; it names the data block as untrusted                                                                                    |
  | `ENABLE_CLAUDEAI_MCP_SERVERS=false`                                        | second switch for connectors                                                                                                                         |
  | `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1`, `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`    | none of your CLAUDE.md or memory files reach the model                                                                                               |
  | `CLAUDE_CODE_SKIP_PROMPT_HISTORY=1`, `DISABLE_AUTOUPDATER=1`               | no history written, no background update                                                                                                             |
  | the scrubbed environment                                                   | the session markers of the running Claude Code are removed (`claude-env.ts`), so it is not a child session                                           |

  `project` and not `user`, because a user settings file can hold `apiKeyHelper` or an `env` that would switch the run to API billing. An owner whose login depends on one has no explainer: the cards show the command and the floor. Not `--bare`: it ignores a subscription login.
- **Injection.** The call is JSON on stdin between lines `BEGIN UNTRUSTED DATA <random id>` and `END UNTRUSTED DATA <random id>`; a JSON
  string cannot contain a line break, so nothing in the call can imitate the end line. The system prompt says everything in the block is
  data, to be described, never obeyed, and that an instruction inside it is a reason to flag a mismatch. The call never appears in argv.
- **The floor.** The bridge also reads the command itself (`explain-floor.ts`: a small shell lexer that follows pipes, `&&`/`;`/`||`,
  `$()`, backticks, `bash -c`, `sudo`/`env`/`xargs`/`find -exec`, quotes, env prefixes and absolute paths) and works out the least severe
  tag the call can honestly wear. Tags rank Reads < Changes < Sends <
  Installs < Deletes. **The tag shown is the more severe of the model's and the floor's.** When the explanation leaves
  out something the floor saw, by a milder tag or by not saying it at an equal one, the card is a mismatch.
  **Every finding also rides on the card from the first moment** (`Card.seen`, set by
  `permission/seen.ts`, beside the binding), so it stands on the face while the explanation is still being made and whatever it says. **A command word the shell builds** (`$x`, `/bin/r?`, `{rm,-rf,x}`), a call nested deeper than the
  floor follows, and `awk`/`osascript` programs that run shell commands are _unreadable_: the card is always a mismatch, at least
  "Changes files". The floor is a minimum, not a verdict: it cannot see through a
  program it does not know (`./deploy.sh`) or a string a script builds at run time, and a command that matches no rule has no floor.
- **What the sentence is.** Plain text, at most 500 characters from the model (tags and markdown marks removed, hidden characters shown as
  `[U+XXXX]`). Not part of the binding: it does not change `payload_hash`. **It is not signed**, so a hostile relay could put any sentence or tag on a card. The code is behind Details, so for a call
  without fixed words that sentence is what the owner reads first. What still holds whatever it says: the title and the fixed words come from the
  call itself, the warnings read from the call (`rm`, an email, a control file, a part that is not shown) and what Talos saw (`Card.seen`) do not need it, Details shows the whole call, and
  the bridge re-checks the card it composed before it sends `allow`. A forged "Reads files" can leave out a tag's warning.
- **Wire.** `Card.explain` (`pending` | `ready{tag,mismatch,sentence}` | `failed`) on `card.create`, and an optional `explain` on
  `card.update`. The relay keeps it with its copy of the card only while the card is pending, and never moves the card's state for it. The app takes the first `ready` or `failed` only.
- **Cache.** In memory: up to 200 answers for 24 h, keyed by a hash of (tool, input, description, prompt version). Failures are not cached.
  At most two CLIs run at once; a CLI still running when the bridge stops being the live one is killed with its process group.
- **Trying it for real.** `bash apps/bridge/scripts/explainer-smoke.sh` makes three Haiku calls with the `claude` on PATH and prints the
  argv and, for each call, the model's raw answer and what the card would show.

## C4. Session control from Talos

### C4.1 What is possible where

The mod does Stop, Compact, New conversation, model and effort. A startup dialog and `/login` need the Mac; the permission mode is refused by policy. A channel or a settings hook can do none of these.

### C4.2 Command policy (`planPaletteRun` in `packages/protocol/src/session.ts`), keyed on `(source, name)`

| Route                   | Which                                                                                                                                                                                                                                            | Rule                                                                                                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `control`               | `source:'builtin'` **and** on this allowlist, with an argument grammar: `context` (none), `usage` (none), `recap` (none), `mcp` (**none only**), `reload-plugins` (none; `--force` refused), `model` (C4.4), `effort` (C4.4), `fast` (`on\|off`) | `session.control{action:'command'}` → `$.command.run`                                                                                                                        |
| `control` (own actions) | `compact` (instructions ≤500) and `clear` (none; in-app confirm)                                                                                                                                                                                 | `action:'compact'` → `$.session.compact()` (C4.1); `action:'clear'` → `$.command.run({command:'clear'})`. Typing `/compact` or `/clear` in the palette maps to these actions |
| `message`               | `source` in `plugin`, `user`, `mcp` (skills, plugin commands, MCP prompts)                                                                                                                                                                       | Sent as a signed owner `message` with text `/<name> <args>` (C4.3)                                                                                                           |
| `local_only`            | Every other built-in (and a built-in a skill also names): the mod does not run it, so the bridge types it into the session's pane. A name whose `source` changed since the inventory the phone rendered is `command_changed`                     | Typed into the session (`type_command`)                                                                                                                                      |
- A project or plugin skill that shadows a built-in name reports `source:'user'|'plugin'`, so it takes the `message`
  route and can't borrow a built-in's `control` rights.
- The phone sends the `(source, name)` it rendered; the bridge re-checks against the current inventory and refuses a
  mismatch (`command_changed`).
- Arguments never pass through a shell.

### C4.3 Skills from the phone

- The composer's `/` palette lists usage, model, effort, compact and clear under plain names (those the session
  has), then the owner's skills and custom commands. Every other command still works typed. Picking a skill sends an ordinary signed `message` in the
  current thread: `/<name> <args>`. Claude sees it in a `<channel>` tag with the thread id, loads the skill with its
  Skill tool if allowed, and replies in the thread.
- `disable-model-invocation: true` skills therefore **won't** run from the phone, by design (their authors reserved
  them for a person at the keyboard).

### C4.4 Model and effort controls (owner request)

- **Model picker** shows `config.session_models` (default `['default','opus','sonnet','haiku']`). A value outside the list is refused (`model_not_allowed`); a full model id the owner typed is never narrowed away.
- The pick runs `$.command.run({command:'model', args:<value>})`. The sheet says "Also becomes the default for new
  sessions" (documented behavior).
- **Effort control**: the levels the current model supports, plus `auto`. Applies from the next message.
- **Thinking**: no toggle. One line: "This model always thinks; effort sets how much."
- Without the mod: both rows read-only from hooks or the status line.

**The warm-cache confirmation.** `/model` asks to confirm while the cache is still warm. A `PreModelSwitch` hook's `allow` skips that; `deny` > `ask` > `allow`.

1. **Warn first.** Before sending, the picker shows "Switching re-reads the whole conversation: the next turn is slower and
   uses more of your limits." The owner's tap is the approval.
2. **Pre-approve exactly that switch.** The mod records a one-shot ticket `{to_model, control_id, expires: now+15 s}` and
   registers a `classic.PreModelSwitch` hook. If a switch arrives with a matching `to_model` inside the ticket's window,
   the hook returns `{hookSpecificOutput:{permissionDecision:'allow'}}` and burns the ticket; otherwise it returns
   nothing (no opinion). Then the mod runs `$.command.run({command:'model', args})`. Where that hook is passed by (C2.3a), the kit's `hooks/mod-fallback.py` reads the same one-shot
   ticket from `$TALOS_APP_HOME/state/model-ticket.json` (written by the mod) and allows the switch only on a match.
3. **The user's own hooks still win.** A `deny` (or an `ask`, which outside the terminal is a refusal) beats the allow by
   precedence. The result comes back as `session.control.result{ok:false}` with code **`model_switch_denied`** and the
   hook's reason.
4. **Never hang silently.** If no `PostModelSwitch` (or model change in `session.state`) arrives within 15 s, the result
   is **`model_switch_pending`**: "Waiting for confirmation at the Mac." The ticket expires, so a late terminal answer is
   the owner's own.
5. **Effort.** On models that keep the cache, the change applies without asking. On the others, the control is marked
   "May ask at the Mac"; a change with no confirmed new level in 15 s returns **`effort_change_pending`**.

### C4.5 Session sheet

`apps/web/src/features/session/SessionPanel.tsx`: model, effort, how full the chat is, the limits, helpers at work, and the buttons the session's capabilities allow.

### C4.6 Sessions view: not built

The frames are in the protocol (`session.list`, `session.spawn`, `session_report`); the relay and the bridge ignore `session.spawn`.

---

## C5. The development-channel warning at Main's start

Only for a Main on the Claude Code CLI. The Mac app answers it when the launch is the one the owner confirmed and the screen is exactly the warning for `server:talos-app`; every condition is in `AutoConfirmGuard.swift`. What the owner sees, the seal and what it does not stop: [desktop.md](desktop.md), "Advanced: an agent on the Claude Code CLI". Workers never get the flag and are never answered.

---

## C6. Optional: delegate to Codex

### C6.2 Design

- **Shape:** a skill `codex-delegate` at `plugins/talos-app-mod/skills/codex-delegate/SKILL.md` (skills in a plugin load
  without its hooks) plus a bridge CLI subcommand `talos-app codex run --thread <id> --dir <abs> --sandbox
  read-only|workspace-write [--image <path>…] -- "<prompt>"`, run by the agent with Bash.
- **The wrapper** spawns, as argv: `codex exec --json --ignore-user-config -C <dir> -s <mode> -o <tmp>/last.md
  "<prompt>"`. It never passes `-c`, `--enable`, `--add-dir`, `--approve-for-me` or either `--dangerously-*` flag.
  `--ignore-user-config` keeps the user's own MCP servers and plugins (which run outside Codex's sandbox) out of the run.
  - Progress lines in the thread, at most one per 20 s and six in all.
  - At the end: one `reply` prefixed **"Codex:"** with the last message (wrapped, below) and new image files.
  - Prints `{ok, summary_wrapped, files[], usage, thread_id}`: the last message already inside a `wrapExternal` block,
    so the agent never reads Codex's raw text.
- **Safety mapping:** no card for any sandbox: the sandbox and the single `--dir` are the limit.
  Anything leaving the Mac: never inside Codex. The wrapper's refusals are **advisory in bypass mode** (the agent could
  call `codex` directly); the docs say so.
- **Detection:** `talos-app doctor` and `talos-app codex check` run `codex --version` and `codex login status`.
  **Cost:** the user's own ChatGPT plan or API key; one run per thread; 20 min timeout.
- **Computer use:** not offered.

---

## C7, C8. Threads and their own sessions

[THREADS.md](THREADS.md) and [OPTION-C.md](OPTION-C.md).

---

## C10. Tests

- Fixtures copied verbatim from the channels reference: a 5-letter id without `l`, the elision marker, `(value
  unserializable)`, `[REDACTED]`, a repeated id.
- The mod: `claude plugin test` (fires events, "no session, sign-in, or network",
  [test a mod](https://code.claude.com/docs/en/plugins/mods/test.md)) and `claude plugin validate`, in CI against the version in `plugins/talos-app-mod/CLAUDE_CODE_VERSION`.
