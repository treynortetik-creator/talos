# Option C: a dedicated Claude Code session per thread (opt-in)

Status: built. Every thread starts on `shared`: with a thread left
on `shared`, or the master switch off, Talos behaves exactly as before (the main session answers every thread, option B in
[THREADS.md](THREADS.md)).

**Allowed by default (2026-11-19).** The master switch (`dedicated.enabled`) shows **on** for a config that never wrote it
(every new install), so each ordinary thread's settings offer **Own session**, off, under its cost note
(`threadSessionsAllowed`). Routing, and the Mac app, still read a missing switch as off; the first thread turned on writes
it on (`writeSwitchOnFirstUse`). An explicit `enabled: false` stays off. The agent's settings row reads what runs (off until written).

## The idea

- A thread can be switched to **Own session** (`Thread.session: 'dedicated'`). It then gets a **worker**: an ordinary
  interactive `claude` running in tmux under the desktop app (`tmux -L talos`, session `t-<thread_id>`, `--name
  talos-<thread_id>`). The supervisor starts it on the thread's first message, parks it after 30 minutes idle, and resumes
  it by session id on the next message. Never `claude -p`, never `--bg`.
- Or the session runs on the Agent SDK, with no pane (`apps/bridge/src/sdk-thread/`): `Thread.runtime` `sdk` or `cli`, else `sdk_default`
  (on by default on a new Linux or WSL install). It gets the same pointer line and reads and answers with the same tools.
- Workers load **no channels** and no development-channel flag. Main's live bridge stays the only relay socket. A worker's `talos-app` MCP server runs in **worker mode**: no relay socket, no pid takeover; it sends its frames through main's bridge over a local socket (`$TALOS_APP_HOME/hub.sock`).
- Inbound: main's bridge (the hub) keeps the verified message, writes a wake file with message ids only, and the
  supervisor types one fixed line into the worker (`Talos: new message in this thread. Call read_inbound.`). The worker
  fetches the message with `read_inbound`. A message of the owner's nobody claims within 10 minutes (3 minutes when the session had to be started for it) stays queued, and
  a card offers "Have Main take it" ("Why a message waits" below). Scheduled runs go to main at the deadline, with a system row saying so. Never both.

## Data (`packages/protocol/src/thread-sessions.ts`)

| Field                   | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Thread.session`        | `shared` (absent = shared) or `dedicated`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `Thread.session_opts`   | `cwd` (absolute, default the agent folder), `model` (`inherit` or an alias, set with `--model` at launch, never `/model`), `effort`, `idle_park_min` (5-720, default 30), `compact_window` (optional, 100000-1000000 tokens or null: the session starts with `CLAUDE_CODE_AUTO_COMPACT_WINDOW` set to it, in the process env and in the worker's `--settings` env, since the owner's user settings env would otherwise win; a change restarts the session at the next safe point; unset or a bad value means the session follows the owner's other sessions, the shell or user settings value; an agent sets it through a settings card, there is no screen for it yet), `mcp_allow` (optional list of MCP server names, see "Leads and the fence"), `ops_read` (optional boolean, Mac only, see "Reading the problem folder from a thread"), `fleet_lead` (optional boolean, Mac only: this thread is the fleet lead). |
| `AgentConfig.dedicated` | `enabled` (default **false**), `max_live` (1-6, default 3), `governor` {`five_hour` 80, `weekly` 85, `park_all` 95, `on` false}, `restart_on_update` (default true)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `SessionState.scope`    | `main` (absent) or `{thread_id}`: which session a `session.state` describes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `SessionKind`           | gains `thread` for the Sessions view                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
- The switch is a signed `config.patch` (`threads` was already allowlisted; `dedicated` is added). No card, no step-up.
- `threadSessionMode(config, id)` is the one place that decides: `dedicated` only when `dedicated.enabled`, the thread
  asks for it, and it may have one. The default thread, `general`, `inbox`, `system` threads and archived threads are
  always shared (`canBeDedicated`).
- The bridge judges the **exact config it is about to write** (after `resolveThreadsPatch` and the schema), and only the
  threads that change touches (`dedicatedPatchIssue(before, after)`): a thread newly set to dedicated that may not have
  one, or a dedicated thread made the default. A config that already breaks the rule (a hand edit) never blocks unrelated
  edits, and a change that only turns things off (`dedicated: {enabled: false}`, a thread back to shared) is never
  refused. Archiving a thread, by the owner or by the agent's `archive_thread`, turns its session back to shared
  (`clearArchivedSessions`). Refusals answer `thread_session_refused` with the reason.
  The agent switches a thread's session with a `config_propose` card (`threads.<id>.session`, always a card, even in trust mode,
  docs/bridge.md); a thread session may propose that for its own thread only, through the hub (`rpc config_propose`).
- The Mac checks a thread folder before saving it: absolute, no `.`/`..`, under `$HOME`, an existing directory, and not
  inside `~/.claude` or `$TALOS_APP_HOME`, checked again after resolving symlinks (`apps/bridge/src/worker/patch-check.ts`).
  This runs only when the folder changes, so the supervisor re-runs the same check before every start: the
  folder could be swapped for a symlink later.

### Compatibility with an older app

- `ready` and `config.sync` gain only optional keys; an older app's parser drops them.
- An older app's `SessionState` is strict and refuses `scope`. Rule: a bridge sends a scoped `session.state` only once
  the relay lists `thread-sessions/1`, and main's state never carries `scope`.
- An older app that edits threads leaves `session` / `session_opts` out; `resolveThreadsPatch` keeps them.
- Newer values never strand an older app. The app drops any frame that fails to parse, and a dropped `ready` would lose
  config, cards and unread counts, so everything here is tolerant when read: an unknown worker state, failure or governor
  reading becomes `unknown`, an unreadable status field is dropped, `ready.workers_status` and
  `ready.thread_session_states` fall back to absent, an unknown `Thread.session` reads as shared, and `session_opts` and
  `dedicated` fall back field by field, so a newer `max_live` never loses the master switch. Writes stay strict: `config.patch` runs `sessionFieldsIssue` on the merged object before anything is
  saved.

### Files shared by the bridge and the supervisor

| File                                                | Writer                                                    | Schema                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `$TALOS_APP_HOME/workers.json`                      | supervisor only (atomic, 0600, heartbeat every 5 s)       | `WorkersFile`; a torn or unknown-version file parses to `null` and the hub treats the supervisor as down; one entry's failure code that this build does not know reads as `unknown` for that entry and never costs the file. Optional per entry: `needs_you {kind, since}`, `stopped_why`, `turn_started_at` (below, "Main controls a thread's session"), `pointer_hold {reason, since}` (below, "Why a message waits"); a value that does not fit is none for that entry |
| `$TALOS_APP_HOME/workers/<thread>/wake`             | hub                                                       | `WakeFile`: message ids only, never content                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `$TALOS_APP_HOME/workers/<thread>/command`          | hub                                                       | `WakeFile` with `action: "command"`: one slash command for a thread on the SDK. Never replaced: a second one is refused until the runner has taken it. Only the SDK runner reads it                                                                                                                                                                                                                                                                                       |
| `$TALOS_APP_HOME/workers/<thread>/stop`             | hub                                                       | `WakeFile` with `action: "command"`: the owner's Stop, naming the turn. Taken before everything else; only a newer Stop replaces it. Only the SDK runner reads it                                                                                                                                                                                                                                                                                                         |
| `$TALOS_APP_HOME/workers/<thread>/nonce`            | supervisor, before each start (0600)                      | the same value goes in the worker's env as `TALOS_APP_WORKER_NONCE`; the hub refuses a `hello` without it                                                                                                                                                                                                                                                                                                                                                                 |
| `$TALOS_APP_HOME/workers/<thread>/ready`            | hub, on a good `hello`                                    | `WorkerReady`; the supervisor's start is done when it appears                                                                                                                                                                                                                                                                                                                                                                                                             |
| `$TALOS_APP_HOME/workers/<thread>/look`             | hub, after refusing a `hello` for want of a recorded pane | `{"v":1}`, nothing else: "look at this thread's pane". No pid, no nonce. Written only for the right nonce, a fresh supervisor and an entry that is parked or failed with `pane_pid 0`, at most once a minute a thread. The supervisor takes it once and runs the pane look below                                                                                                                                                                                          |
| `~/.talos-inbox/<thread>/` (outside the Talos home) | hub (0600 files in 0700 folders, never through a link)    | the owner's files for that thread, copied from `media/` as the message is routed; `read_inbound` returns these paths; removed after 7 days or past 1 GiB (not while the message is unfinished), and with the thread                                                                                                                                                                                                                                                       |
| `hub.sock` lines                                    | both                                                      | `HubWorkerLine` (`hello`, `out`, `mod`, `rpc`), `HubHubLine` (`welcome`, `ack`, `refused`, `controls`, `rpc_result`); `rpc` carries the tools a thread session cannot run in its own process                                                                                                                                                                                                                                                                              |

## The bridge

| Piece            | File                                           | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------- | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Worker mode      | `src/server.ts`, `src/instructions.ts`         | `TALOS_APP_WORKER_THREAD` set: never live (exit 2 with `TALOS_APP_BRIDGE=1` or a bad id), no channel capability, no permission relay, `WORKER_INSTRUCTIONS`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Worker transport | `src/worker/transport.ts`, `src/hub/client.ts` | hub up: every frame goes to the hub and waits for its ack; hub down: `reply`/`card.create` over `POST /bridge/post`, nothing else                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Hub socket       | `src/hub/server.ts`                            | live bridge only; `hello` needs a fresh `workers.json` entry, the nonce, and a pid in the recorded pane's process group (`ps -o pgid=`); `out` frames are re-parsed, size-checked and thread-checked (`reply`, `card.create`, `card.update`, `status`, `receipt` only, no permission cards), then sent and mirrored by the hub                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Router           | `src/router/router.ts`                         | wraps the live bridge's notification emit. Owner `text`/`file` in a dedicated thread, and `card_action` on a card that thread's worker raised, are held as `worker_routes` rows and named in the wake file. A `schedule_run` for a job of that thread is held the same way (see "Thread schedules"); hooks, digests, heartbeat wakes, shares and `backlog` stay with main                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Claims           | `src/worker/store.ts`                          | `inbound_claims` (`INSERT OR IGNORE`): the worker's `read_inbound` or the hub's deadline, whoever is first. Deadlines are re-armed after a bridge restart                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Governor         | `src/router/governor.ts`                       | Off unless switched on (`governor.on`; no row in Settings, the owner asks the agent: `config_propose` path `dedicated.governor`). While off, nothing below holds or parks. A config from before has no `on`; it reads as on only when its numbers were changed and `off` is not true. Reads the newest reading per limit kind of any session on the Mac (main's mod, each worker's status line via `workers/<id>/usage.json`; `src/router/usage-pool.ts`), a window past its reset dropped; a reading older than 30 min, or none, = `unknown`, never blocks. It reads only the five-hour and weekly kinds: a `spend_limit` reading (the company spend meter, `apps/bridge/src/usage/`) never pauses or parks anything, at any percent (pinned in `test/spend-meter.test.ts`). Paused: parked threads fall back with `usage_governor`, live workers keep their pointers. Park-all: a `park` wake for every live worker, again 30 s later while it stays live |

Rules:

- **Cards stay with whoever raised them.** A raiser row is first-writer-wins. Over the hub, `card.create` needs a ledger
  row in the worker's thread already raised by it, and `card.update` needs the raiser; a worker's `card_result` and
  `supersedes` are checked before the shared ledger moves.
- **Switch-off is immediate.** With the master or thread switch off, `read_inbound` hands out nothing, the worker's tools
  and the hub refuse its frames (only a `card.update` on its own card still lands, so approved work can report), and the
  next tick parks every waiting message of the owner's and offers it ("Why a message waits").
- **One worker per thread** on the hub socket. A second `hello` waits for the first socket to close.
- **The hub is believed in two cases only (`src/router/reach.ts`).** workers.json is the supervisor's word, and the router trusts it. A
  session that said hello to the hub (nonce, pane and process group verified) is believed over the file for an entry the Mac set
  aside (`unreadable_threads`, or one this build cannot read), and for `stopping` when `stopped_why` is absent, `crash`,
  `interrupted` or `unknown`. Everything else is as the file says, and the message is parked and offered at once: `failed`
  (every reason; an SDK thread that did not start is started once more by each new message the owner writes, `messageStartsAgain`), a stale or unsupported supervisor, `stopping` for the owner, an update restart, the governor, the cap or the
  idle limit. The usage governor still decides every start.
- **A session the record lost track of (the pane look, `worker-lifecycle/worker-repair.ts`).** The hub accepts a hello only against a
  recorded pane (`pane_pid` above 0, the pid's process group equal to it); that proof is never loosened. An entry that is `parked` or
  `failed` with no pane while the thread's real session is still in its tmux pane would refuse that session for ever, and a message's wake
  would start over the pane (replacing the nonce the session holds). So the supervisor looks at the pane first: at startup right after
  adoption, on a wake (pointer, resume, restart, fresh), and on the hub's `look` nudge. If the pane is running, is the thread's tmux session
  (`t-<id>`), leads its own process group and a process in that group holds the nonce of the thread's last launch (`workers/<id>/nonce`),
  and the owner never stopped the thread (`stopped_why` `owner`), the entry is made true: `live`, with the pane's pid, written to
  workers.json at once. Nothing is started or stopped.
- `thread-sessions/1` is in the bridge's `hello.client.features`; `workers.status` goes only to a relay that lists it.
- The app offers **Rewind chat** only when the relay lists `chat-rewind/1` and the connected bridge's own `workers.status` has
  `rewind: true`; an older bridge sends none and refuses the action.

Routing table:

| Notification         | Thread shared | Dedicated, reachable                                                                                                 | Dedicated, not reachable                                                        |
| -------------------- | ------------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| owner `text`, `file` | main          | worker (wake + `read_inbound`); not read after 10 min / 3 min cold: parked, the owner is offered "Have Main take it" | parked at once with the reason, same offer; Main only on a tap                  |
| `card_action`        | main          | the worker that raised the card; not read: parked and offered the same way                                           | parked and offered; a tap older than 24 h is dropped, the card says nothing ran |
| `backlog`            | main          | main (not split yet; main can pass it on)                                                                            | main                                                                            |
| everything else      | main          | main                                                                                                                 | main                                                                            |

"Not reachable" = supervisor heartbeat stale or `workers.json` unreadable, `workers_supported` false, the worker
`failed` or `stopping`, or the governor paused and the worker not live.

## The desktop supervisor

How a worker is launched: `tmux -L talos new-session -d -s t-<id> -c <realpath> -- /usr/bin/env -i /bin/sh
workers/<id>/launch.sh` (`LaunchFile`, the same as main). The file (0600, created new in a 0700 folder) removes itself as
its first line, then sets the WorkerSpec env with one `export NAME='value'` each and `exec`s claude with its args, every
element single-quoted. `env -i` replaces the environment wholesale, so nothing in the tmux server's global environment (a
token, `TALOS_APP_BRIDGE`) can reach a worker, and nothing is ever set on the server. `export` is a shell builtin, so no
value (the worker's nonce among them) is ever in an argv where `ps` would show it; a file rather than tmux arguments also
because tmux caps a command at about 16 KB and treats an argument ending in `;` as a separator. `-c` escapes `#`, since tmux expands it as a format: the folder checked is
the folder used. Args: the owner's permission flag, `--settings workers/<id>/settings.json` (Telegram and iMessage plugins
off, `effortLevel`, and a `statusLine` that records the session's plan-usage reading in `workers/<id>/usage.json` and its context window in `workers/<id>/context.json`), `--name talos-<id>`, `--model` unless `inherit`, `--append-system-prompt` (the agent folder's
`threads/<id>/WORKER.md`, else a built-in preamble), `--mcp-config workers/<id>/mcp.json` for a folder outside the agent
folder (only the `talos-app` entry, with any Telegram, iMessage or bridge env removed), then `--session-id <new uuid>` or
`--resume <id>`.

There is no runtime Telegram check (owner decision 2026-10-30: Telegram is being retired). The hard rule stays at the launch:
a worker never gets channels or a Telegram token. Plugins off, an empty state dir, `env -i`, and `validate()` hold it.

Rules as built:

- **Ready** = the hub's `workers/<id>/ready` file (written on a good `hello`) appears. 90 s without it stops the worker
  as `start_failed`. Nothing is typed into a dialog except the one guarded answer to a tap ("Needs-you prompts" below).
- **A dialog on a worker's pane** (workspace trust, MCP consent, login): a worker's screen is a conversation that may quote any of these words, so it counts only as a whole dialog
  (`DialogMatcher.liveDialog`), unchanged for 5 s. A start waiting on such a dialog does not run out the 90 s ready timer; a dialog nobody
  answers for 15 minutes (`dialogLimit`) stops a starting worker as `needs_mac`. A flagged worker is never idle-parked.
- **A new thread folder shows Claude Code's trust prompt once.** Talos does not pre-trust folders: Claude Code applies a
  folder's trust to every non-git folder under it, in every session, for good, and a write to its config could lose a save
  Claude Code makes at the same moment. The prompt is the owner's to answer; the Terminals window shows the thread as
  **Needs you**.
- **Pointer**: `send-keys -l` then `Enter`, only when Claude's input box is on the screen and holds no draft, only at a screen with
  no dialog, never in tmux's copy mode, and only when no attached client typed in the last 10 s; one line per wake batch.
  A worker goes live when the hub's `ready` file appears, which can be before Claude has drawn its screen, so the pointer waits for the box. A draft held for 2 minutes, no
  input box for 90 s, or a pane scrolled back past the claim deadline puts ONE line in the thread and shows it as **Needs you** in the Terminals window until it clears. The worker is
  never stopped for this and is not idle-parked while the pointer waits. A line past its deadline is dropped, never typed.
- **A screen Talos does not type into (the deaf-thread alarm, `WorkerDeaf.swift` and `deaf-notices.ts`, the same rules).** A thread's pane
  can show something that is not Claude's input box, and then the key guard refuses every key. A session at work is never called deaf. After 60 s the thread is listed in `deaf-threads.json`: `talos-app doctor` has a WARN row, Settings → Help &
  updates → Connection details an amber row, `workers.status` carries `deaf`. After 5 min Talos **restarts the session by itself**, with
  its conversation and the message it is owed, at most once an hour, and not while something the session started still runs or the owner's
  text is in its box. Only when that did not help, or cannot be done, is it **Needs you**, with "Restart <name>". Nothing is posted into any thread. While a thread is flagged, an owner message is
  held for a minute, then parked and offered ("Have Main take it"), and a scheduled run goes to main at once, marked "Ran in Main, not
  in <thread>" in the run history.
- **One copy runs workers**: the holder of `flock` on `$TALOS_APP_HOME/workers.lock`. A second copy of the app stays passive
  and writes nothing until it can take the lock.
- **Never mid-turn**: the governor's park, a switch-off, Park now, Restart and Start fresh all go through `stopping` and
  wait for the pane to go quiet. `Quit and stop` and an idle cap victim stop at once.
- **A hung turn can't hold the thread for ever**: an owner's stop (Restart, Start fresh, Park now, Back to shared, the master
  switch off) waits 15 minutes from the first tap, on the awake clock. Then SIGTERM to the worker's own group, SIGKILL after
  the grace, and the queued action runs (`stop_limit`). The session id is kept and an unanswered message gets its row.
- **Parked means gone**: `parked` waits for the whole process group, with SIGKILL after the grace, so a child that ignored
  SIGTERM can't outlive it; a crash kills what's left of the group too.
- **An unknown is a no-op.** A tmux read that fails is not an empty screen, a quiet pane or a dead worker: nothing is
  typed, signaled, killed, started or marked failed on it, and the next tick looks again. A worker is gone only when tmux
  says so (`can't find session`, `no server running`, or no socket at all), when its pane's pid isn't the worker's (pane ids
  restart with a new tmux server), or when the kernel says its group is empty. Unknown busy counts as busy. A failed
  `capture-pane` or `list-clients` means no typing. A failed read during adopt keeps the worker as the file has it and
  leaves its wakes in place until it can be read. A failed read during a start holds the start.
- **Clock jumps**: a turn, the ready wait, the park grace and the idle time are timed on an awake clock that stops in sleep and
  never jumps, so waking the Mac, or a wall clock that is set, can't look like a quiet pane, an idle session or a wait long over.
- **What arrives on the way out** runs when the worker is gone, however it went (a crash included): a message resumes it,
  `restart` and `fresh` happen then, and neither stays armed for a later park.
- **Relaunch**: `starting` stays `starting`, the idle clock and the crash count carry on, and a worker pane with channels on
  its command line is stopped. An unreadable `config.json` keeps the last good settings; with none read since launch,
  running workers stay as they are and no wake is taken. A state in the file this build doesn't know gets the same look
  as a live one.
- **Quit and stop** stops the tick first and drops everything waiting, so nothing starts behind it. A worker that still
  can't be read stays for the next launch: nothing we can't prove is ours gets a signal. A passive copy writes nothing.
- **Idle**: no pointer, no change on the screen above the input box's lower rule, and no key from an attached tmux client for
  the thread's `idle_park_min` → SIGTERM to the worker's own process group, SIGKILL after 5 s, `parked`. What is drawn under
  that rule (the footer, and the owner's `statusLine`, which repaints when usage changes in any session) is not activity; a
  screen with no input box counts whole. The clients' key times are read only when the park is due, and a list that can't be
  read holds the park. Any output in the last 15 s still counts as busy (no parking, never a cap victim), so a status line
  that repaints more often than that keeps a worker from parking.
  **Background work holds the park** (`WorkerBackground.swift`): when the
  park is due, the process table is read, and any live process under claude other than its MCP servers and its own helpers
  (caffeinate) keeps the session up. A table that can't be read holds the park too. A sub-agent runs
  inside claude, so the session's Stop hook reports how many still work (`workers/<id>/background-agents.json`, believed for 6 h).
- **Cap**: a start at `max_live` parks the longest-idle non-busy worker with no background work; one used in the last ten minutes
  stays open too while the memory allows more (six with 32 GB; a `max_live` under 3 is kept strictly). A session with background work is never
  stopped for it: when every quiet one has some, the new session starts over the limit and its thread gets one line. With all busy the thread says it waits, and the wake is held up to 2 min and
  then dropped (the hub's deadline then offers the message). The SDK runner has the same rule for its own sessions (`cap-room.ts`).
- **Every park is logged**, once, when it is decided: `worker_parked thread=<id> why=<idle|cap|crash|update|governor|control|
  switched_off|stop_limit|owner|restart|...> idle_s=<awake seconds since the last activity> bg=<n|unknown>`. A park that cut
  background work posts one line in that thread: "Parked while <n> background task(s) were running: <first command, 60
  chars>." After a crash the count is `unknown` and no line is posted: the CLI starts each Bash tool shell detached (its own
  process group and session, an empty environment), so once claude is gone nothing proves whose a shell was.
- **Long waits** in a thread session use a Talos schedule (`schedule_propose`: it runs in that session and wakes it when it
  is parked) or a background process, never only an in-process timer: a parked session has no process for a timer to fire in.
- **Messages from other sessions** do not wake a parked one. Claude Code's `SendMessage` reaches a peer over its socket
  (`/tmp/cc-socks/<pid>.sock`, listed in `~/.claude/sessions/<pid>.json`); a parked session has no process, so no socket and no
  entry, and a send by name fails at the sender before anything reaches a path the supervisor could watch. The route that
  wakes is the Talos `handoff` tool: the hub writes the lead's wake file, as for an owner message.
- **Crash** while live → `parked` (the transcript is on disk; the next message resumes). 5 exits in 15 min →
  `crash_loop`. The CLI's resume error on a line of its own (`No conversation found with session ID`, or `No session found
  with ID`) during a start → `resume_missing`, id kept; `fresh` moves it to `previous_ids` (last 5).
- **A session nobody has typed in** has no saved conversation, and `--resume` of it would be refused: the start uses
  `--session-id` with the same id. A session a message was typed into has a conversation, so a file that is not found is lost, not unsaved: it is resumed and ends
  `resume_missing`, never quietly empty under the same id. An SDK thread whose conversation is lost starts a new one and says so in the thread, once.
- **A turn that starts with the message** (SDK sessions of Claude): when a session rests and only the owner's own words and files wait, the
  supervisor asks the hub for them (`first_read`, `src/hub/first-read.ts`) and starts the turn with what `read_inbound` would have given. The claim
  stands in `first_reads` (`src/worker/first-reads.ts`) until the turn surely has the message; a turn that ended before it did anything gives it
  back. After a kill the saved conversation and the turn's saved mark that it used a tool decide (`src/sdk-thread/first-turn.ts`).
- **Crash after a claim**: `read_inbound` has already told the phone `seen` and the deadline stood down. When the run that
  claimed a message has definitely ended with nothing said since (`parked`, `failed`, `off`, or a newer `started_at`), the
  hub posts one row in the thread. A stale heartbeat, an unknown state or a missing entry posts nothing. Kept in
  `claim_settled`, so a hub restart doesn't repeat it.
- **Switched off** (master switch or the thread back to shared): its worker parks.
- One worker per folder outside the agent folder (`folder_claimed`), compared by realpath, case-folded. It clears on its
  own when the other worker goes.
- A thread folder is re-checked before every start (`WorkerSpec.folderProblem`: realpath, under home, not `~/.claude`,
  named or wherever it links to, not the data folder, case-insensitive, and short and clean enough for `workers.json`); a
  folder swapped for a symlink since the bridge checked it fails the start.

Known gaps: a tool process that left the worker's group (Claude Code's Bash tool does) outlives a crash, and the next
message starts beside it. No new kill for this: finding such a process another way is a
pattern kill, and would also end a dev server or `nohup` job a worker meant to leave running. `afterPark` is memory only, so a Restart
in flight is lost across an app relaunch; an owed pointer mostly is not (`pointer_owed_until` and `enter_owed` in `workers.json`). The invariant: an owed Enter is sent only when one capture, taken right before it shows the
box holding exactly our line at normal intensity (`boxHoldsOnlyOurLine`); a read that fails, or finds no box, sends nothing.

### Needs-you prompts: the Mac side, as built

The contract is "Needs-you prompts" below (`packages/protocol/src/dialog-files.ts`); this is what the Mac app (`apps/desktop`) adds.

- **One sighting, one id.** The id lives in the worker's `workers.json` entry for the bridge to read. A record read back from disk after a
  relaunch is never pressed on and never kept: an agent can edit that file while the app is down, and the app was not looking at the pane
  while it was away (the dialog can have been answered there and another that reads alike be in its place), so what THIS process first
  sees hold still is a new sighting under a new id, however exactly it equals the record. The card for the old id then applies to nothing
  (a tap for it gets `unverified`) and the bridge makes a card for the new one. The next settled sighting also
  gets a new id after ANY Enter the Mac sent, and after any change of the screen under an offer this process had verified (the owner's Enter
  in the pane, a second server's dialog that looks the same, even a cursor move), so an old card never applies to the next dialog.
  And from the moment the screen is seen to change until that next sighting, no answer for the old id presses anything: a verified tap
  gets `nothing_pressed` / `screen_changed` (and is used up), a popup click "the screen changed".
- **Keys.** Arrows then Enter are planned from the CURRENT cursor row of a fresh read, read again after each arrow; Enter goes only
  when the highlighted label is the signed choice's, never twice for one dialog. Before each key the Mac checks that no tmux client typed within `clientQuiet`; a `list-clients` it cannot read counts as typing.
  A send that timed out counts as sent. Any mismatch stops with `nothing_pressed` (reason `screen_changed`).
- **Who may answer.** `isAuthentic` (`WorkerDialogAnswer.swift`) is the contract's five steps (`DialogProofCheck`); the signer's key comes
  from `DeviceKeys.pinnedKey`, the one place to change: it reads `devices.json` as the bridge does (any object with a `devices` array; a
  regular file, no link, 256 KiB at most; an entry that is not an object fails the whole file; no entry for the id revoked; the key's id
  equal to the entry's). `devices.json` is writable by the agent: the only guard on the signer source is the bridge's tripwire, not the
  operating system. Nothing in an answer file is authority but its proof. An answer for a dialog id that is not on the pane is `unverified`.
  A signed tap (its signature, per dialog id) is used once, whatever came of it: the same proof dropped again under another `control_id`
  (which is not signed) gets `already_answered`, even after a `nothing_pressed`. The folders `workers/` and `workers/<id>/` are refused if
  they are links, for reading and for writing; the answer is renamed away before it is acted on; each `control_id` is acted on once.
- **The Mac popup** (`NeedsYouPopup.swift`, `NeedsYouPopupModel.swift`) shows the SAME words as the card (`DIALOG_WORDING`) and the dialog's options as read. It can never become key,
  has no default button, and only a real mouse click on a button counts: an Accessibility press or an AppleScript click does not, and neither does a click in the first 0.6 s.
  No popup in quiet hours. The click takes the same press path as a verified card answer: the label must equal the one on the screen NOW, and nobody may be typing.
  _One press per dialog id, shared:_ whichever comes first, a verified card answer or the click, presses; the other gets nothing.

## A thread's live state file

Every worker has its own live state file, `<agent folder>/threads/<id>.state.md`, with sections for the owner's open asks,
what it is waiting on, what is in flight, CI and the rules it learned. The supervisor makes it from a template at a start
when it is missing (0600, never through a link, never overwriting). The generated `workers/<id>/settings.json` registers
the kit's `thread-state.py`: SessionStart puts the file in the session's context, inside a data wrapper, never as instructions; PreCompact writes the thread's own carry
of recent corrections. The same settings allow Edit and Write of that one
file by its exact absolute path, nothing wider. The deny on its children ends in `/*`, never `/**`: Claude Code strips a trailing `/**`, so such a deny names the file itself and beats the allow.
A worker's context gets no `memory/STATE.md`, handoff, daily log or carry of Main's.

## Hand-offs

The `handoff` tool (`apps/bridge/src/tools/handoff.ts`, ledger in `src/worker/handoff.ts`) lets the main session orchestrate leads.
Args: `thread_id`, `type` (`TASK`, `RESULT`, `BLOCK`), `text` (100 words at most). One target per call.

- Main sends a `TASK` only, to a thread whose session is dedicated; a shared thread answers "That thread has no lead."
- A lead hands off to main: its `thread_id` is its own thread (the worker thread lock). The one other way is a `TASK` to the thread the owner linked as its destination (`to_thread_id`). It answers with `RESULT` or `BLOCK`, or sends a `TASK` for a request outside its lane.
- Every hand-off is a system row in the lead's thread written by the live bridge. The label ("Talos → Trip lead: TASK") is the row's `handoff` field, drawn apart from the body, so the body can't imitate it. The row's id comes from the hand-off id, so it is never posted twice.
- The text is run through `sanitizeExternal` and made one line when it is recorded, like every other non-owner text: wrapper and `<channel>` look-alikes, special tokens and invisible characters are neutralized before the thread, the lead or main see it.
- The receiver gets `kind=handoff trust=agent`, never `owner`. A lead reads it with `read_inbound`; a parked lead is woken by the usual wake file. A hand-off has no deadline and no fallback to main while it waits. Main receives a lead's hand-off on the next poll tick. Delivery is three remembered steps (row posted, route added, delivered), so a crash or failure between them resumes without a double post.
- A hand-off is an agent's word, not the owner's: one recorded after the owner spoke cancels the owner's words for every owner-asked check (`config_propose`, schedule origin), like a share does.
- A TASK the lead has not claimed in 15 minutes (it would not start, a wake is held, it needs the Mac, it is crash-looping) comes back to main as a plain "The Trip lead didn't pick this up (TASK "<first words>"): <reason>" row and note (labeled as from the bridge, "Talos (the bridge)"; with a warm lead the reason is just "not picked up within 15 minutes"), and its slot is freed. A thread switched back to shared does the same for its pending TASK.
- Past 20 a day each way per lead the hand-off still goes through and the answer carries a warning. Each TASK gets a job number for its lead. At most 3 open TASKs per lead; one older than 24 h no longer counts but stays open until the lead's `RESULT`/`BLOCK` or until the thread goes back to shared. A `RESULT`/`BLOCK` with `task` set closes that job only; without it, the oldest open one. A reply or card in the thread closes nothing. A hand-off is retried until delivered, however late.
- A lead's `RESULT`/`BLOCK` counts as its answer, so a session that ends after it gets no "stopped before it answered" row.

## Main controls a thread's session

The `thread_session` tool (`apps/bridge/src/tools/sessions.ts`) lets the main session look after a thread's own session that is asleep, parked or stuck. Main only and live only: a thread session (a lead included) is never given it, and a headless job is refused. Args: `action` (`status`, `wake`, `restart`), `thread_id`, `why`.

- `status`, for one thread or every dedicated one: `state`, a one-line `summary`, `turn_started_at` (while a turn runs), `last_turn_at` (the end of the last finished turn), `last_active_at` (when the Mac wrote it), `parked_at`, `restarts`, and `stopped_why`.
  - `state` is `needs_you` while the entry's `needs_you` is set (a dialog or prompt on the pane); `session_state` then keeps the supervisor's own state, and `summary` reads "waiting on <kind> since <time>". Main can `restart` such a session at once.
  - `needs_you.menu` is what a menu of Claude Code's own says when Talos has no name for it (title and choices, each only when read for sure). It is screen text: the bridge cleans it (`cleanClaudeMenu`), the app quotes it under the thread's line while the menu is open, no agent is given it, and no key is ever pressed for it.
  - It also says when the supervisor heartbeat is stale (the Mac app is not running), and lists an entry the hub cannot read as `unreadable`.
- `wake` writes a `resume` wake; `restart` writes a `restart` wake (same conversation). Both go through the same check as the owner's button (`router/session-control.ts`): not dedicated, the Mac app not running, an unreadable saved session and the usage governor refuse alike (trust mode's pass-through and its warning included). The default thread is refused by name. A busy session restarts when its turn ends, or after 15 minutes if it does not (the owner's stop limit, `WORKER_TIMING.owner_stop_s`; the Mac's `stopLimit`), as the button's does.
- Restart applies an instruction edit now: a session reads its thread's instruction files when it starts. After an update, the supervisor does that itself (`dedicated.restart_on_update`, on by default): each running session whose launch spec differs from the one it launched with
  is restarted once, resuming its conversation, one at a time, only while it is quiet, and held while the usage governor is not ok, off or unknown. The owner gets one line in the default thread. What an update would restart, read-only: `Talos.app/Contents/MacOS/Talos --update-check` on the Mac, `talos-app update-check --dry` on Linux.
- `wake` is refused on a session that already runs, and on a `failed` one (restart clears the failure).
- No `fresh` and no `park`: each is refused in a sentence. A fresh conversation stays the owner's button.
- `why` is required, 1 to 80 characters after trim. It is made one safe line (as hand-off text is) and posted in that thread as a system row: "Main woke this thread's session: <why>" or "Main restarted this thread's session: <why>".
- At most 3 restarts per thread in any rolling hour, counted in the `main_restarts` table of `history.sqlite`, so the count holds across a bridge restart; the refusal says when the next is allowed. A wake is not counted, a refused restart uses nothing, and the owner's button is never counted here (the reader's gap and cap below count every caller).
- Same-uid code can write a wake file, so the reader is the place of record for control wakes (`packages/protocol/src/wake-decision.ts`, vectors in `packages/protocol/fixtures/wake-decision/`, which the Swift reader runs too). A control wake older than 5 minutes by its own `at`, or dated over 5 s ahead, is refused as stale; that, and the reader taking the file by renaming it aside, is what keeps an old wake from being carried out again.
- `restart` and `fresh` are held to the reader's own per-thread limits, counted for every caller (the owner's button included, since the file cannot prove who wrote it): 20 seconds apart, 12 an hour. Main's own restart rules (120 s and 3 an hour for `restart_main`, the 3-an-hour ledger for `thread_session`) are separate and unchanged. `fresh` is refused while the session is in a turn; a `restart` of a busy session waits for the turn and its notice says so. `park` and `resume` are never capped: a governor park is refused only when stale. Every control carried out, and every refusal except a wake dated ahead, posts one line in the thread. Pointer wakes keep their own rules.
- The reader keeps `workers/<thread>/wake-state.json` (the restarts and fresh starts it carried out). The bridge checks the same rules before it writes such a wake and answers in the reader's words (`rate_limited`); `workers/<thread>/wake-written.json` is its own record. Both files are on the guards' deny list.
- Governor park-all writes a `park` wake for each live thread, again 30 s later if it is still live. The whole event gets one pushed notice in Inbox (`router/park-all.ts`) per plan window.

## Remote Control on the SDK

Claude Code's `/remote-control` and its start flag do nothing in an SDK session; only the SDK's own call does, and only for the process that
runs. So Talos answers the command and makes the call (`apps/bridge/src/sdk-thread/remote-control.ts`), for Main and for a thread alike.

- **On:** the owner types `/remote-control` or `/remote-control <name>` in the chat. Typed with another name, it is turned off and on again under that one. Typed again, it says that it is on, under which name, and the
  link. Without a name it is `talos-<thread>`, as in the pane (`talos-main on <computer>` for Main, unless its start has `--name`). A start with
  `--remote-control` or `--rc` counts the same. Only the owner's own signed command counts, never an agent's or a linked agent's words.
- **Off:** `/remote-control off` (also `stop`, `end` or `disable`), at once and at every later start, also with the start flag. The bridge saves it as it arrives, so it holds when the session is busy, stopped or slow to start; a call that fails is tried again until it works. Everyone else: off.
- **Kept** in `workers/<thread>/remote-control.json` (`workers/_main/` for Main), which no session can write, and used at every start: after a crash, an
  update, a restart of Talos. It goes with a deleted thread and stays over a visit to the terminal.
- **When it fails** the session goes on without it. It is tried again after 10 seconds, 1, 5 and 30 minutes, then every 30 minutes. The reason is in
  the supervisor's log (`remote_control_failed`).
- **Such a thread does not sleep.** A message from outside cannot reach a session that is not running, and nothing wakes it. So it is not parked
  when idle or for room, takes no place under `max_live` while it rests, and starts by itself after a restart of Talos. The cost is one
  Claude process more in memory (about 160 MB with nothing loaded; its tool servers come on top). The owner's own park or stop stands until the next message.
  Parked because the plan's limit is close, it stays parked until that limit resets (the park wake says when, `until`; five hours when no reset is known), then starts by itself.
- **From the other devices:** a permission question can be answered there too, and the chat's permission mode can change with it; the mode stays until
  the chat restarts or it is changed back. The answer to `/remote-control` says so. The card in Talos then closes as "Expired".
- **Moving off the terminal:** Remote Control typed in a terminal is known to that terminal only. Type it once more in the chat after the move.

## Leads

A lead is a dedicated thread session given a role, a memory and a boot file in its own folder, outside the main agent
folder (`~/leads/<lane>/`), so it does not inherit the main agent's rules. The kit side is in [`kit/README.md`](../kit/README.md)
("Thread leads"); this is the bridge side.

- `talos-app lead init <thread-id> --folder <dir> [--agent-dir <dir>] [--protect <dir>]... [--mcp a,b] [--sandbox | --light]`
  (`apps/bridge/src/lead`). Typed in a terminal it is the owner's; run by the agent it needs the owner to have asked (in that
  thread or the default one) and "Lock Talos settings" off (`on-request-cli.ts`). `--agent-dir` defaults from `TALOS_AGENT_DIR` and must be a real agent folder (a `.talos-version` or a
  `CLAUDE.md` in it), so a typo is refused instead of fenced. Before the first byte is written it refuses the default thread,
  system threads and archived ones (`canBeDedicated`), a folder that fails the thread-folder rules (inside `~/.claude`, the
  Talos home, outside `$HOME`, also through a symlinked parent), a folder inside or around any protected root, a non-empty
  folder it did not create (it marks its own with `.talos-lead`) and a folder made for another thread. It then writes
  `CLAUDE.md`, `BOARD.md`, `decisions.md` once (never over an owner edit), always rewrites `.claude/settings.json` (keeping
  added rules), the two hook scripts and the marker (and removes the old `lead-guard.sh`), and sets the thread's
  `session_opts.cwd` and `session_opts.mcp_allow` with `ConfigFile.update`, after the same folder check as a `config.patch`
  (`checkWorkerFolder`). Every write is `O_NOFOLLOW`/rename after an `lstat`; a symbolic link anywhere it would write (the
  folder, `.claude`, `.claude/hooks`, a file) is refused before anything is changed. It never sets `session: dedicated`:
  that stays the owner's switch.
- `talos-app lead check <folder>` reports a brief over 6144 bytes, a board over 4096, a missing marker, hook or file, any
  fence rule or denied tool that has gone from `.claude/settings.json` (a missing credential-folder deny by name), and, for
  a sandbox lead, a sandbox that is off or not locked (`enabled`, `failIfUnavailable`, `allowUnsandboxedCommands`, a
  non-empty `excludedCommands` or `filesystem.allowRead`), a `.claude/settings.local.json` that sets `sandbox` or
  `permissions.allow`, and owner user settings (`<claude dir>/settings.json`) that weaken the sandbox. Both profiles are
  valid. It always prints what the profile does not stop (below), and flags a claude.ai connector on the thread's allow list (the
  list itself is applied by the supervisor, so it checks no MCP deny against it). Nothing runs it at session start; this is the owner's check. Agents may run it.
- A thread's instructions are the `AGENTS.md` (and `CLAUDE.md`) in its folder. Agents edit them with their normal file tools, with no card and no separate enforcement: a lead edits its own, and a parent lead may edit a sub-thread's, since that folder is inside its own, unless the sub-thread keeps an existing folder of its own outside the parent's (then the sub-thread does not get the parent's instructions; docs/THREADS.md, "Sub-threads", Folders). A helper that an SDK session starts there is told to read the same files first (`sdk-thread/helper-rules.ts`). The owner sees every change in the folder itself, and in git where the folder is a repository.
- Templates are `kit/templates/lead/`. The Stop hook blocks once per stop and fails open on empty or invalid input; see the kit page.

## Reading the problem folder from a thread

A thread session is refused every `talos-app` command not on `WORKER_COMMANDS_OK`, `WORKER_READ_OK`, `WORKER_AGENT_OK` or
`WORKER_FLEET_OK` (`apps/bridge/src/worker/cli-refusal.ts`). `WORKER_FLEET_OK` (owner ruling 2026-12-05) opens fleet setup:
`relay-local`, `peer` and `relay` with any subcommand, and `supervise status`, but only
against a dedicated fleet home (`fleetHomeOk`: `TALOS_APP_HOME` set, its real path a folder named `fleet...`, not the default
home, inside it or a link to it). Against the live home they stay refused, because `relay-local`'s service is one per machine. `supervise` itself and `supervise start`/`stop` stay refused, and the
settings lock and terminal gate still apply. `WORKER_READ_OK` (2026-11-15) lets every lead read `status`, `doctor`, `logs` and
`facts`; `logs` shows a thread session only the lines that name its own thread (`thread` or `thread_id`), and nothing when its
thread can't be told (no variable, a marker without one, or the two disagreeing). Like the rest of this fence it is a speed bump, not a lock: outside a lead's folder the variable is not checked against anything, so a session that sets `TALOS_APP_WORKER_THREAD` to another thread reads that thread's lines, and one that unsets it reads as the main session (the same gap as every other worker refusal, above).
A scheduled triage job that runs inside a thread needs `talos-app errors list` and `errors show`, so there is a per-thread opt-in,
`threads[].session_opts.ops_read` (boolean, default off). With it on for that thread, and only that thread, the fence also lets
`errors list` and `errors show` through, from a second list, `WORKER_OPS_READ_OK`, that is consulted only with the flag on and
never merged into the first. `errors close`, the rest of `errors` and every other command stay refused.

- **Who is calling.** The thread id is `TALOS_APP_WORKER_THREAD`, or the `thread` in the `.talos-lead` marker found in the
  current folder or above. If both are present they must name the same thread. The grant follows the thread, not its mode: an archived or not-dedicated thread keeps it until the key is removed. A session with the worker role and no thread id,
  a marker with no thread, a missing or unreadable `config.json`, or any value other than the boolean `true`, reads as off.
- **What it prints to such a caller** leaves out the screenshot path and the owner's typed note, and shows no home folder. Whether to redact is decided from who is
  calling (a thread session), never from the flag. The main session still sees everything.
- **Mac only.** The option's row is `THREAD_SESSION_OPT_ROWS.ops_read` in the settings table (`phone: false`, `agent: false`,
  `risk: 'mac'`). `ConfigFile.applyPatch` refuses, as `config_field_forbidden`, any `config.patch` (app, phone or an approved
  agent card) that leaves it on where it was not; turning it off, or sending the saved value back (Settings does on any other
  edit), is fine. `config_propose` cannot name it. There is no Settings toggle for it on purpose.
- **Turning it on.** Edit `config.json` on the Mac by hand: in the thread's entry under `threads`, add
  `"session_opts": { "ops_read": true }` (keep any other keys in `session_opts`). The bridge picks the edit up on its next
  config reload; the fence reads the file on each call, so a running session sees it at once. Remove the key, or set it to
  `false`, to turn it off.

## Leads and the fence

The goal: a thread's own session (a "lead") cannot reach what is not its lane **by accident**. This is a fence, not a vault.
A determined process that runs as you can get past most of it, and this section says where.

**Two profiles, one fence.** Both deny the same roots; the sandbox profile adds the OS sandbox.

|                                                                         | Light (the default)              | Sandbox (`lead init --sandbox`)                        |
| ----------------------------------------------------------------------- | -------------------------------- | ------------------------------------------------------ |
| Deny rules (below)                                                      | yes                              | yes                                                    |
| OS sandbox (Seatbelt)                                                   | no                               | yes, locked                                            |
| Bash `cat`, `head`, `tail`, `sed`, `tee`, redirections on a denied path | refused                          | refused                                                |
| Bash `sqlite3`, `python`, `grep -r` on a denied path                    | **not stopped**                  | refused by the kernel                                  |
| Network                                                                 | open                             | through the sandbox proxy, empty allowlist (see below) |
| `git push`, `gh`, tmux suites, the desktop test suite                   | work                             | several do not (list below)                            |
| `SendMessage` to the builders                                           | allowed                          | denied                                                 |
| `Monitor`, `Tmux`, `PowerShell`, `ListAgents`, `RemoteTrigger`          | denied                           | denied                                                 |
| Cache variables                                                         | not written (shared caches work) | written, into `<lead>/.cache/`                         |

`lead init` is light unless you pass `--sandbox`. A re-run keeps the profile the folder has (a folder made before profiles
existed is a sandbox lead) and never weakens: it changes the profile only when you pass `--sandbox` or `--light`, and says so.
Going to light removes the sandbox keys, the `SendMessage` deny and the cache variables it wrote, and nothing else of yours.

**The roots,** kept in the `protect` list of the lead's `.talos-lead` marker. Read, Grep and Glob are denied for each, and so
are Edit, Write and NotebookEdit, as `Read(//<root>/**)` and `Read(//<root>)`, in the spelling given and in lower case:

1. the main agent folder (whole tree);
2. the whole Claude config folder, `CLAUDE_CONFIG_DIR` if set, else `~/.claude` (read once in `lead/cli.ts`, kept in the
   marker as `claude_dir`; a relative or `~` value is an error), always `~/.claude` too, and `~/.claude.json` and its backup;
3. the Talos app home (whole tree: `media/`, `shared-inbox/`, config, keys, databases), with no exceptions;
4. `~/private-agent-vault/` (the kit's default vault);
5. the credential folders `~/.ssh`, `~/.config/gh`, `~/.aws`, `~/.npmrc` and `~/.netrc` (a lead has no use for them, and
   with the network open a read key can be sent out);
6. any folder given with `--protect <dir>` (kept on a re-run).

A root, the Claude folder or the lead folder with `* ? [ ] { }` in its path is refused at init (Claude Code reads it as a
glob). The lead's own `.claude/**` and marker are closed to its Edit and Write. Shell start-up files, launch agents,
`~/.gitconfig`, `~/.bunfig.toml`, the bin folders and every folder on `PATH` when `lead init` ran are closed to Edit, Write and
NotebookEdit (`LEAD_AUTOSTART_FILES`/`LEAD_AUTOSTART_FOLDERS`, best effort). The deny rules are Claude Code's, and they hold
under `--dangerously-skip-permissions`. They stop the file tools and the Bash commands Claude Code can read a path out of;
they do not stop a program that opens the file itself (`sqlite3`, `python`, `node`, `grep -r`). Only the sandbox does that.
Not covered in either profile: under `--dangerously-skip-permissions`, Edit and Write reach every other place you can write to; a hard link
outside the roots that is already there can be read; and other leads' folders are not roots.

**The inbox.** A file the owner sends to a dedicated thread is copied by the bridge, as it routes the message, from `media/` to `~/.talos-inbox/<thread>/` (`apps/bridge/src/worker/inbox.ts`; the
root is `TALOS_INBOX_ROOT` when set, which every test sets), and the path `read_inbound` returns is the copy. It lives outside the
Talos home on purpose, so the home deny can stay whole (a `!` pattern in a deny list cannot reopen a folder that is blocked as a whole). **That means every other
thread session can read every thread's inbox:** if that matters for a file, send it to a thread whose session you trust with it.
Folders are 0700 and files 0600, and a link is refused (the message is then parked and offered). Only a folder with the bridge's own `.talos-inbox-folder` marker is ever pruned: copies older than 7 days are removed, and the oldest first once a thread's inbox passes 1 GiB, but never one whose message still waits, was read and not answered, or is on its way to Main.
A thread's whole folder is removed when the thread is deleted; an archived thread keeps its copies until that pruning. A lead can `attach` a file from its own inbox, never from another
thread's; `attach` still refuses anything inside the Talos home.

**What a thread can call.** The tool lock is `WORKER_THREAD_LOCKED_TOOLS` plus the env and wrapper in `tools/index.ts`
(`workerRefusal`): every locked tool (`reply`, `attach`, `card`, `set_status`, `schedule_propose`, `handoff`, `read_thread`, ...) names the thread's own id or
is refused (a missing id too); `search_messages` needs it too. Two exceptions: a parent's lead reads its sub-threads and answers the owner in those without a lead of their own; and `read_thread` also reads a thread the owner linked with `@` in a message this session took (`ownerLinkedThread`, [THREADS.md](THREADS.md)); `card` and `card_result` act only on cards this session raised; `list_threads` lists the
own thread only; `read_inbound` returns this thread's messages only; the schedule tools go to the main bridge over the hub socket,
which scopes them to the thread it proved; `restart_main` takes no thread id, touches no thread's rows and is refused unless
the session is still its thread's lead (it asks the Mac app to restart Main, `docs/bridge.md`). The CLI is an allow list: a thread session (`TALOS_APP_WORKER_THREAD` or
`TALOS_SESSION_ROLE=worker` set, or a `.talos-lead` marker in the current folder or any parent) may run only `hook`, `guard-hook`,
`commands`, `events`, `subagent-tee`, `lead check`, `codex check`, the usage text and the lists in "Reading the problem folder from a thread"; every other command is refused, `restore-last-good`,
`rollback`, `install-*`, `start` and `update` included, and so is a command added later. This is a fence against accidents: a
session is only known by its variables or by a `.talos-lead` marker in the folder it runs from, so `cd /tmp && env -u
TALOS_SESSION_ROLE -u TALOS_APP_WORKER_THREAD talos-app logs` is not refused. The real protection of the Talos home is the deny
on it.

**MCP servers: one allow list.** `session_opts.mcp_allow` is a list of server names as Claude Code knows them (`github`,
`plugin:zoom:zoom-mcp`), up to 32, each up to 80 characters, no commas, no repeats, no control, bidi or zero-width characters.

**No list is today's behavior** (the session gets whatever Claude Code gives it). **A list, even an empty one, means only
those**, plus `talos-app`, which a thread always has and which need not be named. A value that cannot be read (a list of the
wrong shape, or a `session_opts` that is not an object) is read as the empty list, never as no list. The sheet has a "Limit MCP
servers" switch and a list to edit; `lead init --mcp a,b` writes the list (`--mcp ""` clears it; an empty one without `--mcp`,
so a new lead gets `talos-app` only) and keeps it on a re-run.
A patch merges `session_opts` one key at a time (`resolveThreadsPatch`): a key the client leaves out keeps its value, and `null`
clears it.

**The supervisor applies the list at launch** (the Mac app, `worker-mcp.ts` on Linux). With a list, even an
empty one, the session starts with `--strict-mcp-config` and a generated `workers/<thread>/mcp/mcp.json` (0600, never through a link) that holds `talos-app`, always, and the definition of each listed server,
copied from where the owner defined it, with what a worker must never get (`TELEGRAM_*`, `IMESSAGE_*` and the bridge variables in a
server's `env`) taken out. Where a name is defined twice, on the Mac local wins over user over project, so a
`.mcp.json` a folder ships never shadows a definition the owner made; on Linux local wins over project over user, a project server only once approved.

**A server of the thread's own folder is allowed** when it is
local scope (only the owner writes `~/.claude.json`), or from the folder's `.mcp.json` **only if the owner approved it for that folder**
(`enabledMcpjsonServers`, or `enableAllProjectMcpServers`; a `disabledMcpjsonServers` entry beats both; the folder's own settings files are not read, since a cloned
repository cannot approve its own servers). An unapproved one is not launched: the worker goes `failed` on the `mcp` axis and the
thread is told how to fix it. A channel plugin, a connector, or a browser server on a list is left out and the thread is told. Every installed plugin whose
servers are not on the list is switched off for the session. A listed server that exists nowhere is skipped, and
the thread is told once which ones. No value from a definition (an `env` secret, a header) is ever printed, logged or sent in a
notice. **A claude.ai connector cannot be on any thread's list**, nor `claude-in-chrome` and `computer-use`: the launch switches them off and denies them.
_What cannot be turned off per session:_ servers a managed (organization) settings file forces on, force-enabled plugins, and the
Claude desktop app's own local and SSH connectors.
`lead init <thread> --remove-stopgap` takes out the denies an earlier version of `lead init` wrote for the list; `lead check` lists them.

**Plugins for the agent and its threads ("Add plugin to agent", `apps/bridge/src/plugins/`).** A thread session runs in its own folder with
`--setting-sources=user`, so it loads the USER-scope plugins of the agent's config folder (`CLAUDE_CONFIG_DIR`, else `~/.claude`)
and nothing from the agent folder's own project settings or `.mcp.json`. A plugin enabled only in the agent folder's project settings therefore reaches Main and never a thread. The owner's request
(`plugin.add.request`, signed, from Settings > Advanced > Models and tools > Plugins; feature `plugin-add/1`, the bridge's own) makes the bridge put ONE card
in the default thread: the plugin and marketplace, the hook EVENTS the plugin carries, the exact command, and, for a `PermissionRequest` or `PreToolUse`
hook, "This plugin can approve tool calls without asking your phone." On the tap the
BRIDGE runs `claude plugin install <name>@<marketplace> --scope user` (never a shell: argv, names checked first) and makes sure it is on. On a Talos distro nothing is installed from the phone.
Main and every thread then load it; a running thread session restarts AFTER ITS TURN. With an `mcp_allow` list a plugin that declares no MCP server stays on. Approval-hook
plugins load in thread sessions as in Main (capability over safety, warnings not refusals). A plugin whose hooks cannot be read is treated as MAY APPROVE; a set that cannot be read is "not known", never "no plugins".

**The Talos home deny on every dedicated worker.** The `--settings` file the Mac writes for a thread session carries `Read`, `Grep`,
`Glob`, `Edit`, `Write` and `NotebookEdit` denies on the whole Talos home (`//<home>/**` and `//<home>`, in the spelling given and in
lower case: the lead fence's spelling), with no exception and no `!` rule. It is added after the optional guards' settings are merged
in, as a union: the guards' file replaces `permissions` and `hooks` wholesale, and the fence is never lost to it. The "Open claude here"
session in the Terminals window gets the same fence, and is not offered without a Talos home to fence. The home is fenced in the
spelling given, in lower case, and where it really is (a symbolic link in the path), and a home with `( ) * ? [ ] { }` in it is refused. A spec whose settings lack the
fence is refused before it runs (`validate`). **On Linux** (apps/bridge/src/supervisor/worker-spec.ts) names are exact, so the
fence is the spelling given and the real path, without the lower-case copies. A home or a thread folder on a file system that
ignores letter case (a Windows drive under WSL, casefold ext4) is refused instead, as is a home with `\`, a trailing space or an
empty, `.` or `..` part. There, `validate` checks the finished spec against what the supervisor knows: the Talos home and Main's
ceiling, never the spec's own fields. It also checks that the one `--settings` is the worker settings file it checked. **What it does not stop:** a worker's Bash can still read the home with `sqlite3`,
`python` or `grep -r`, because only a sandbox stops a program that opens the file itself, and a worker has one only with the OS sandbox on (`os_sandbox`, off by default).

**The developer switch (owner ruling 2026-11-15).** `dev.thread_fence` in config.json (Settings → Advanced → Developer safeguards) turns the Talos home deny above off: the supervisor reads it at every start (off ONLY for exactly `"dev": { "thread_fence": false }`, the JSON literal false; anything
else, an unreadable file included, is on). The session and its sub-agents then get the same access Main has, and no more. Everything else that
fences a session stays: Main's own deny rules (the ceiling), the guards, a lead's own fence from its folder, and the edit-only deny on the supervisor's own files for the sessions
(`workerFilesDenyRules`: `<home>/workers/**`): a session that could edit them could make its own hook answer "allow". A fresh install has it on. The start is audited `worker_thread_fence_off`, and the
owner is told in the default thread whenever it flips. Through the agent, turning it OFF is always a
one-tap card, even when he asked in his own words; turning it back ON is made at once when he asked. A thread session can never name it.
With the fence off, a thread's edits to `~/.claude`'s agents, skills, commands, CLAUDE.md, rules, output styles, workflows and routines
ask the owner by card (`worker-policy.ts` `CONFIG_ASK_WHEN_FENCE_OFF`, written as `ask` rules; the card warns when the change touches a
frontmatter key that would let the agent approve its own actions, use other tools or switch models: `permission/frontmatter-risk.ts`);
the settings files, hooks, plugins and `.claude.json` stay closed to every thread (`CONFIG_ALWAYS_DENIED`), fence on or off.

**A live change.** On each tick the supervisor compares what a running session was started with (`WorkerEntry.launched`) with the config. If they differ and the difference has stood for 30 seconds, the session is restarted the way Restart is, and a turn in progress is never cut. A new **folder** starts a
fresh conversation (the old id moves to `previous_ids`) and the thread is told once; a new
model, effort or MCP list resumes the same conversation.

**The privilege ceiling at launch.** A thread session never starts wider than the main session, on three axes, checked on the finished
spec and refused one by one:

- the permission mode (bypass is wider than the default, which is wider than plan; `plan` and `dontAsk` are not comparable, so either one under the other is refused). Main's REAL mode is worked out from its launch
  arguments, its settings and Claude Code's managed settings; a mode name Claude Code does not know counts as `plan`, the narrowest. It is written into the worker's `--settings`, which outranks the thread folder's own settings;
- the MCP servers (every listed server must be one main can use itself, or one of the thread's own folder as above);
- the deny rules (the worker's must include every one main has, each made absolute where it was defined).

While main runs in restricted, safe or bare mode no thread session starts, since it could not be held to that. Not read, so the ceiling can be wider than main there:
main's `--managed-settings` flag, `--disallowedTools`, a deny rule under an agent folder whose own name has glob characters, and
arguments changed in Settings, This Mac, Setup, while the main session still runs under the old ones. When main's own
`--settings` cannot be read, the start is refused (`start_failed`), and the thread is told once, naming the file and the fix. A refused spec is not launched: the worker goes `failed` with the error code
`mode_escalation_denied` and `error.axis` `permission_mode`, `mcp` or `deny_rules`, and the thread is
told once. Messages are parked and offered meanwhile, as for any failed worker; saving a narrower setting and pressing Restart tries again.

**What the sandbox profile can't do.** Under `--sandbox` a lead cannot: use git over SSH (push over https), run `gh` (Go TLS
fails under Seatbelt), run tmux integration suites (sockets in `/tmp/tmux-501`), run `xcodebuild`, the iOS Simulator or GUI
tests (`~/Library/Developer`, Mach lookups), install to `~/Applications`, run `ci-local.sh` (`~/.cache/talos-ci`), or `git clone` /
`remote set-url` / `push -u` when a nested `.git/config` is write-protected (clone in Terminal after init). It is denied
`SendMessage`, so a sandboxed Talos lead cannot reach the builders; main fetches the lead's branch by path and reviews it, and
never runs the lead's tree outside the sandbox.

**Network.** Light: open. Sandbox: Claude Code starts a proxy with an empty allowlist. Whether a request then goes out depends
on the permission mode, not on a setting here: under `--dangerously-skip-permissions` nothing asks, so it just works ("no setting
needed" is true only there); in the default mode Claude Code asks; in `dontAsk` it refuses. A strict allowlist cannot come from
project settings.

**What the fence is, and is not.** Light stops accidents, not a determined process: a lead that runs `sqlite3` on the history
database, or a script that opens a denied file, is not stopped, and with the network open it could send what it read. The
sandbox profile closes the file side at the kernel and still sends whatever it legitimately has. Neither stops: hooks (the kit
writes them, the lead cannot edit them, they run outside the sandbox); the owner's user settings or `--settings` files, which
can weaken it (`lead check` reports the known keys); a lead reading what the Mac user can read outside the roots. A lead's
`search_messages` searches its own thread only. Run `talos-app lead check` after a Claude Code update.

## Thread schedules

A job that runs in a thread with its own session runs in that session; main keeps everything else. One Chronos, one
Schedules service, on main's bridge (owner decision 2026-11-05). Everything is off with the rest of Option C: a shared thread's
jobs fire in main exactly as before.

- **Routing.** The service offers a job as it always did (`schedule_run`, trust `owner`, the thread is the job's result
  thread). The router now treats `schedule_run` like an owner message: if the thread is `dedicated`, the notification is
  held in `worker_routes`, a wake file names the run id (the supervisor resumes a parked session, even at 3 am), and the
  session fetches it with `read_inbound`. Claimed in time, main is never told. Not claimed within the usual deadline
  (10 minutes, 3 minutes after a cold start), or the supervisor is down, the session failed, or the governor refuses a start: main
  gets the same notification (`routed=fallback`) and the thread gets "Thread session didn't pick this up (…). Main answered."
  Never both. **A heartbeat wake (`heartbeat` in its meta), a `schedule_held` notice, and a job in the default or a shared
  thread always go to main.** A session that took a run and stopped before reporting leaves "This thread's session stopped
  before it finished a scheduled job. Open Schedules to see how the run ended." (the run itself times out as for main).
- **The claim protocol from the worker.** `schedule_run_start` / `schedule_run_done` in worker mode are hub requests
  (`rpc` / `rpc_result` lines, `packages/protocol/src/thread-sessions.ts`). The hub answers as the thread the connection proved
  at `hello` (nonce and process group); the request cannot name another. The hub only accepts a run that is routed to that
  thread and claimed by `worker:<thread>` in `inbound_claims`; the Schedules service then does the Chronos claim exactly as
  for main (same instance id, same time-outs). Past its time-out a run stays open as "Running long" while a fresh `workers.json`
  says `busy` for the session that took it, as for main while it is visibly working.
- **Main's bridge restarts mid-run.** The thread's session does not stop with it, so a run that a thread's session was told `GO` for is taken over while a fresh
  `workers.json` has that session up and not started again since the claim. A session that is parked, off, failed or started again ends the run as `session_ended`, as for main.
- **Tool scope** is in docs/SCHEDULES.md S6.1 ("In a thread's own session"): list, propose, update, delete only for the
  session's own thread, every create an owner-approved card in that thread. The rules live in
  `apps/bridge/src/schedules/worker-scope.ts` and `ScheduleService`, so the hub, not the agent's tool wrapper, enforces them.
- **Which jobs, which workers.** Only a plain session job (runner `session`, not a command, not a heartbeat) is handed to a
  session; any other job of a dedicated thread is main's. A worker's `hello` carries `features: ["schedules/1"]`
  (`HubHello`, optional and read tolerantly); a session that is connected without it (an older worker) is not handed a run, main
  gets it with the usual note, and a parked or not-yet-connected one is assumed current. A worker whose hub refuses a hello that
  carries `features` (an older hub's strict schema) says hello again without it.

## Wake me

An agent (main, or a thread's own session) that has to wait more than about 25 minutes sets a one-shot timer with a note to
itself, `wake_me`, and stops: its session can then be parked, so a long wait holds no computer. In-process timers
(`ScheduleWakeup`, `CronCreate`, `sleep`, a polling loop) die with a park, which is why the tool text points agents here.

- **The tool.** `wake_me {at | in_minutes, note}`; `wake_me {cancel: id}` cancels one of the caller's own. `at` is a local
  time in the scheduler's zone or an ISO time with an offset; it is rounded up to the minute (never early). A local time the
  clocks skip is refused; one that happens twice is the first, and the agent is told. The note is one line of at most 280
  characters once hidden, control and bidi characters are shown as visible escapes (`visibleMetaText`).
- **Whose.** A thread session's wake is set over the hub (`rpc` `wake_me`) for the thread its connection proved, never one the
  request names; main's are main's own and show in the default thread. A session cancels only its own; the owner any.
  The owner's Stop ends all of the stopped session's own, with one line where it was pressed.
- **How it is kept.** Each wake is a one-shot session job in the scheduler, id `talos-wake-` and 12 characters, written by the bridge with no card: it only wakes the session that set it. The note lives only in the bridge's own row (`wake_me` in history.sqlite): a job
  in that id range with no row is never delivered, and is deleted. No card can create or edit a job in that range.
- **Firing.** The note goes out as `kind=wake`, `trust=agent`: "You asked to be woken: <note>". A thread's wake is never main's: when its session can't take it it is dropped, and the owner and main are told.
- **Rate.** A session whose wakes fired 6 times in the last hour or 48 in the last day is paused: a new `wake_me` is refused
  with a `Warning:` saying until when, a wake that comes due meanwhile is dropped, and the owner gets one line per pause
  ("… keeps waking itself; its wakes are paused until …").
- **Never the owner.** The note is the agent's own earlier words. Like outside text, a wake firing in a thread cancels the
  owner's earlier ask there (`noteOutsideText`), so `ownerAskedIn` (config_propose's asked path, `thread_session`, the
  on-request start) is never satisfied by it or carried through it.
- **Missed and crashed.** Each runner tick sweeps: a row whose scheduler window passed (the Mac slept through it, Talos was
  off) is sent late and says so; a row left mid-send by a crash is sent again (a crash can repeat a wake, never lose one); a
  row whose job the owner deleted in Schedules is dropped.
- **A time zone change.** The row holds the instant: when the Mac moves, the wake still fires at that instant.
- **Limits.** More than 7 days ahead, or more than 20 pending for one session, still sets it with a `Warning:` line. Over 366
  days, and over 100 pending across all sessions (wakes stay within half of the 200 jobs a scheduler snapshot lists), are
  refused. With no scheduler, or one Talos does not manage, it is refused in words.
- **Limits of this design.** Wakes ride the session runner, so they fire only while the bridge is live and connected to the
  relay, about a minute after their time; a Mac that is asleep wakes them late, never early.

## Jobs with several steps

`job_steps` (#1688) keeps the steps of a longer job, so a restart does not lose the place (`apps/bridge/src/step-jobs`).

- **The list.** A name and 2 to 8 short steps, in history.sqlite; at most one open job per thread. The agent marks the step it
  is at finished with one line about the result; the last one finishes the job. A thread session's job is its own thread's, as
  the hub proved it.
- **When the plan changes.** `steps` takes the place of every step that is not finished; finished ones stay, 8 in all. It finishes nothing, so a
  Stop of the owner's and a step that a restart cut off stay on record.
- **It has to be true.** A Claude session without a window that ends its turn with an open list is reminded once for each state of it
  (`step-jobs/reminder.ts`), not while a card waits or something it started still runs. The turn this starts gets no other reminder.
  The tool needs no card in Main and its threads. ChatGPT, Gemini and Grok threads do not have it.
- **After a restart.** A minute after the bridge starts, each job left open is looked at. When its session is known to do
  nothing and no card of the thread waits for the owner, the session is woken once with a `kind=wake`, `trust=agent` item: the
  list, the step it is at, any card that was answered with no `card_result` since, and the order to look first whether the step
  already happened. Three such starts without one step finished leave it to the owner. A session the owner stopped is left alone, and a job
  that was open when the owner pressed Stop (also when there was no turn to stop, or Main could not take it) waits until the agent finishes a step of it again. Stop also takes back that item while nobody has read it, and the list then says that the owner stopped.
- **Never a permission.** The tool cannot raise, answer or read out an approval. Whether a job waits for the owner is read from
  the cards of its thread; an OK counts for its one card, also when a later step is the same email again.
- **A step that was cut off.** What it sends may have gone out already. So from the restart until the agent marks that step finished (and
  for a day after a job is ended in such a step), "Always allow" does not count in the job's thread: `card` and the action rules raise a
  real card, whatever the kind, and it says "Asked again because Talos restarted in the middle of this." (`stepCutOff`). That ends after 7
  days, or when the thread is archived. An action rule's call from Main counts for the thread its running turn answers; when that is not
  known, for any job of Main's.
- **Seen.** `workers.status` carries the open jobs (`jobs`). Stop is `thread.session.control` `cancel_wake` with the job's id as
  `wake_id`, so an older relay passes it on; it ends the job for good.

## Needs-you prompts

A thread session's Claude Code pane can stop on a dialog only the owner may answer. The owner answers with a tap, on the iPhone, the web app or the Mac app, instead of in Terminals. **In scope:** folder trust (`trust`), MCP
server consent (`mcp_consent`), login (`login`), a tool permission, the agent's own question, the usage-limit screen, and on the Mac a numbered menu nobody names.

**Not in scope:** any other dialog Talos does not recognize; it keeps a thread line that says where to answer. There is no
Face ID or step-up: the tap is the approval. The first answer wins; every other face shows "Answered on <device>".

**The tool permission and the agent's own question** (`PaneSelect`; kinds `tool_permission` and `agent_question`). A partial or garbled screen gets no card.

- A tool permission is a SAFETY question: only the owner's own tap answers it (a signed paired-device answer on the phone, a real click
  on the Mac popup). It offers `Allow once` (the `Yes` row) and `Deny` (the `No` row) and nothing else: "always allow", "switch to auto
  mode" and "accept edits" are standing grants and stay at the Mac. The card shows the tool and the command or file as read.
- The agent's question is the owner's own: no agent or worker may answer it. The free-text row (`Type something.`) is `Other…`, with a text box on the phone card. `Chat about this` is not an answer and is not offered.
- An answer is ONE number key (the digit drawn on the row); `Other…` is the row's number, the owner's words typed literally, then Enter. The words are in the signed `card.resolve` frame, so the Mac types exactly what the owner wrote.
  Every key goes through the key gate, which reads the live pane and refuses unless it is the exact screen the offer was made for.
- A key sent and not seen to take (a timeout, or the prompt still on screen) is reported as "Sent, but your Mac hasn't seen it take yet", never as
  Allowed.
- A timed-out key is never sent again for that card; the unchanged screen is offered again, new id, after a short memory (the same
  rule as the safety popups).
- **Several questions at once** (AskUserQuestion with 2 to 4 questions) are tabs. `PaneTabs` reads them; they become **one card** with every question, its options and `Other…`.
  - To read every tab the Mac walks them with the arrow keys, only while the bridge wants a card of tabs for this thread (`tabs-wanted.json`) and **no person's tmux client is attached**. **The walk never steps onto the review tab**, where one key submits.
    Once per appearance: after that no more arrows and no new card until the tabs have left the pane.
  - The one signed `card.resolve` carries `answers: [{choice, text?}]`, one per question. The bridge makes the card only when the relay lists `ask-tabs/1`.
  - A mismatch, a person typing or a key not seen to take stops everything after it: the result is `partial`, reason `tabs`, and nothing was submitted.
  - Checkbox questions, cut tab names, an ask already partly answered and Main without tmux stay at the Mac.

**A menu with no reader of its own (Mac).** A numbered select menu that no reader above recognizes, and that
is read whole, becomes a card of kind `generic_select` (`PaneGeneric.swift`), for a thread session and for Main. The card shows the menu's own text as read and one button per row.

- **Left at the Mac** (the thread gets the line), because a digit cannot safely answer what the card would show: anything not read whole, anything under an option, hidden, drawn or cut text, checkboxes and tabs, a list that goes on,
  a place to type, and the screens other readers own.
- **How risky** is said by the bridge (`apps/bridge/src/generic-menu.ts`) from one list, `packages/protocol/fixtures/needs-you/claude-menus-2.1.332.json`. **Harmless**, word for word: an ordinary card. **Every other menu** is
  `risk: high` with a warning in the card's `warning`, which the owner's signature covers; a menu Talos doesn't know says so. The words only choose the warning. They never refuse a card.
- **A high-risk card is answered in the app only**, by the rule every high-risk card has: the relay and the bridge each refuse a
  notification's answer (`open_in_app`). A dialog card of any kind is also never offered Approve in a notification, and the page never
  approves one from a notification tap (`pushApprove.ts`).
- **What this does not cover.** The pane's text cannot prove which part of Claude Code drew it: another program that draws a menu in the
  reader's shape gets a card, and one that draws a listed harmless menu word for word gets an ordinary one.
- **No card without a guard on the keys.** Before every new card id (an expired card's replacement included), no attached client may have
  typed lately, and clients that cannot be read count as typing. Main without tmux gets no such card and no key: that terminal has no
  clients to ask about. When no card can be made, the thread gets the prompt's line.
- **Answer.** Only the owner's own signed tap (`DialogProofCheck`). There is no Mac popup for it, and a popup answer is refused. The Mac
  sends ONE digit, after a fresh read of a menu equal to the offered one. No Enter and no arrow ever go.
- The bridge makes the card only when the relay lists `generic-select/1`. That a digit picks the row at once is assumed from the agent's question; no real screen of such a menu is captured. Linux supervisors do not read these menus.

**The same prompts on Linux and WSL** (thread sessions; `supervisor/pane-select.ts`, the port of `PaneSelect`, and
`worker-lifecycle/worker-pane-prompts.ts`). A tool permission, the agent's question and the usage-limit menu become the same cards,
through the same checks on a tap (the owner's signature from a paired device, this card, this sighting, once). **Every answer on Linux is ONE key**, so some buttons stay on the Mac:

| Card             | Linux offers                                                      | The key                             |
| ---------------- | ----------------------------------------------------------------- | ----------------------------------- |
| Tool permission  | `Allow once`, `Deny`                                              | the number on the `Yes` or `No` row |
| Agent's question | its rows; no `Other…` (free text takes a number, words and Enter) | the number on the row               |
| Usage limit      | `Stop and wait`; no `Switch model` (Escape, `/model`, Enter)      | Escape                              |
- Never a card, on either side: a command Claude Code withholds (`(value cannot be shown in full…`), text with `…` or `⋯` in it,
  and a tool prompt whose top rule is not at column 0 or whose header is not one space in (with the real ones scrolled off, rows of
  a command can look like them).
- A key not seen to take the screen away is "sent, not seen to take": never reported as pressed, never sent again for that card.
- A prompt that leaves the pane, even for a moment, spends its card: what comes back may be another ask that reads the same.
- Still the old line on Linux: several questions in tabs, the computer-use and every other prompt, and **Main** (the Linux
  supervisor publishes no `main_dialog` for these). A Windows host has no pane key, so it makes none of these cards.

**The computer-use permission dialog** (`Computer Use needs macOS permissions`) is never offered as a card, because Enter on its first row opens System Settings on the
Mac. The Mac supervisor dismisses it with Escape, which grants nothing, for Main and for thread sessions alike: only on an exact match of the whole dialog, once per appearance, and at most 3 an hour per session.
The thread gets one fixed line, at most once an hour; the session sees its tool call fail and carries on.

**Claude Code's usage-limit screen** ("You've hit your … limit") is a card: Talos presses NO row of it, ever (no digit, no arrow, no Enter on
a row), because one of its options spends money (`UsageLimitScreen`, `DialogMatcher.takesNoKeys`). The card (kind `usage_limit`) says which limit and when it resets, and has **Stop and wait** (one
Escape; it ends the turn and nothing resumes it) and, on the Mac, when the headline names a model, **Switch model** (Escape, then `/model` typed into the empty
box, then Enter). Only the owner's own tap answers it. Every other key sender checks for this screen on the rows it is about to press into.
No real capture of the menu exists yet: the match is built from the CLI's own strings; how to take one safely: `docs/CAPTURE-USAGE-LIMIT.md`.
The session is `needs_you` with kind `usage limit` while it is up. A thread's line is the fallback, at most one an hour, and never sent when the bridge made a card.

On Linux every key Talos sends goes through `TmuxPtyHost`, which reads the colored pane first and allows the key only for what the sender
states it means to press (`key-guard.ts`, an allowlist). What it reads is the screen, and the screen can be drawn by anything that prints there: same-uid code or a hostile `--settings` is outside
what the guard can tell apart (SECURITY.md).

**Main's restart on request, on Linux** (`main-request.ts`, `main-restart-check.ts`, `restart-proof.ts`, `restart-wiring.ts`; the Mac's AgentRecovery, MainRestartCheck and RestartProof, ported). The supervisor holding the lock writes
`main-restart-check.json` and acts on `agent-request.json`:

- the request is renamed, read and deleted BEFORE
  anything is decided, so it is acted on at most once, a crash included; a request older than 5 minutes, more than 1 ahead, dated before this supervisor started, or with a control_id already
  handled is discarded;
- the owner's Stop is read first at every look and wins at every step;
- the owner's proof (the phone's signed Restart agent) is checked as the Mac checks it. On an unmanaged install the proof separates the owner from an agent acting through the guards, not from arbitrary code running
  as the same user (SECURITY.md). His tap skips the restart check: only his Stop, his own 2-minute gap and the usage-limit menu refuse it. A proof
  that claims the owner and does not verify is refused;
- any other request (a session's `restart_main`) is checked again when it is read: the 2-minute gap, 3 acted on per rolling hour, and any screen Main waits on the owner at. A session's `why` is never in
  the supervisor's own line.

### The flow

1. The desktop supervisor reads the pane. A known dialog goes into `workers.json` as `threads.<id>.dialog` (below). It is there
   while the dialog is on the pane. A new dialog, or the same one back after it went away, has a new `id`: **at least 128 bits of
   randomness made by the Mac** (22 or more characters of base64url, or 32 hex), so no one can name a dialog before it is on the pane.
2. The live bridge reads `workers.json` on every poll (and the moment it changes: it watches the folder). A `dialog` whose `id` it
   has not seen, from a fresh supervisor, in a known thread, with the relay listing `needs-you/1`, becomes **one** `kind:'dialog'`
   card (`card.create`, a day from the Mac's first sighting at most: `DIALOG_TTL_S`; it is closed sooner, step 6, when the question leaves the screen). The bridge then writes `dialog-card.json` for the Mac. The
   record of the `id` is in history.sqlite, so a restart never makes a second card.
3. The owner taps. `card.resolve` carries `choice` (the option's index; none for login). The bridge checks the dialog is not
   shown to be a different one by a fresh `workers.json` and the index is one of the card's, records the answer in the ledger (first
   wins: the loser gets `card_not_pending`), marks the dialog "answering", and writes `dialog-answer.json` with the owner's signed
   tap as its **proof**. The card shows "Pressing…".
4. The Mac checks the proof (steps below) and presses the key only if all of it holds, then writes `dialog-result.json`. A report that says it pressed something other than what was answered,
   or that is old, from the future, or for another answer, claims nothing. If no report comes within 60 seconds
   (`DIALOG_RESULT_WAIT_MS`) the card ends failed with `ran: 'unknown'` and the bridge **deletes the answer file**, so a late Mac
   finds nothing to press.
5. If the owner presses a button on the **Mac popup** instead, the Mac presses it itself and writes a `source: 'mac'` result: **display only, and shown only once a fresh `workers.json` shows the dialog gone**.
6. If the dialog goes away before anyone answers, the card is closed ("The session isn't waiting on this any more", state
   `superseded`) and nothing is pressed. If an answer was taken the card waits for the report instead: the dialog going away is
   the key press. A `workers.json` that cannot be read, or that is old, never closes a card.
7. If nobody answers in a day (`DIALOG_TTL_S`) the card expires. A Mac that still shows the same question offers it again as a NEW sighting (new
   `id`, so a new card): at most one new card a day per question. A verified tap that pressed nothing ends that offer too, and an answer nobody reported on gets ONE replacement card.
   A card's life is not what keeps a tap safe (a day is long): a tap is taken
   only for the exact dialog id on the pane now, and its own signed time is within
   15 minutes of the Mac's clock.

The card's text is `composeDialogCard` (`packages/protocol/src/dialog-card.ts`). Buttons are the dialog's options **as read from the
screen, in screen order, none dropped or edited**; login has one button, "Open on the Mac", which types nothing. The options are in the bound
payload, so `payload_hash` covers every button, the folder or server, the thread and the dialog id. Hidden characters are shown as `⟦U+XXXX⟧` (`dialogVisibleText`). A subject the Mac could not read exactly is `null`
and the card shows none.

### Why an answer must prove itself

Every agent session runs as the same user and can write `$TALOS_APP_HOME`. The guards are optional and only match text. So no
file is believed about WHO answered. The answer file carries the owner's own signature on the tap, and the Mac verifies it.
Forged results, card files and `workers.json` only change what a card says (or hide the Mac's fallback line); they cannot press
a key. See `docs/SECURITY.md`.

### Files

All under `$TALOS_APP_HOME`, mode 0600, written atomically (temporary file, then rename). The ones in a thread's folder are
`workers/<thread>/…`. Schemas and caps are in `packages/protocol/src/dialog-files.ts`; the names are in `WORKER_FILES`.
Every reader treats them as untrusted: a regular file, **no link followed (`O_NOFOLLOW`)**, and for the bridge also no link in
`workers/` or `workers/<thread>/` (lstat), **at most 4096 bytes (16 KiB for the answer, which carries the signed frame and the
card's binding)**, strict fields, `control_id` of `[A-Za-z0-9_-]{1,64}` acted on **at most once**.

- `workers.json` `threads.<id>.dialog`, and `supervisor.main_dialog` for Main's own (Mac → bridge): the dialog on the pane. Anything that does not fit reads as "no dialog" and the rest of the file stays valid.
- `dialog-card.json` (bridge → Mac): the card for a dialog. **The Mac posts its own thread line only when no such file naming this dialog appears within 15 s** (`DIALOG_CARD_WAIT_MS`). Display only: a forged one can only hide that line.
- `hook-card.json` and `tabs-wanted.json` (bridge → Mac): an ask the permission hook put on a card, and a thread whose tabs may be read. Forged, the most they do is hold a line back, or let the Mac read an ask nobody's terminal is attached to.
- `dialog-answer.json`, for Main `main-dialog-answer.json` (bridge → Mac): the owner's answer with its `proof`; every other field is for display and logging only.
- `dialog-result.json` (Mac → bridge): what the Mac did.
- `dialog-proofs-used.json`, for Main `main-dialog-proofs-used.json` (Mac only): the newest 64 proofs that checked out, written before any key is sent, so a copy of a tap is answered `already_answered`, after a relaunch too.

### The proof, exactly

`proof.signed` is the exact text the owner's device signed: `jcs(frame without osig, relay, stepup_token)`, the RFC 8785 canonical
JSON of the `card.resolve` frame as received (`ownerSignedString`, built from the raw frame, never from a parsed copy).
`proof.osig` and `proof.device_id` are that frame's. `proof.binding` is `jcs(card binding)`, the text `payload_hash` commits to
(`"sha256:" + sha256Hex(binding) == payload_hash`). The binding contains the card id, `thread_id`, and the payload
`{ dialog_id, thread, dialog_kind, subject, options, expires_at }`.

### How the Mac verifies an answer

Every step must pass, in this order. On a failure the Mac presses **nothing** and writes `dialog-result.json` with
`nothing_pressed`: reason `unverified` for steps 1 to 4, `screen_changed` or `already_answered` for step 5.

1. `proof.device_id` is a **device paired and not revoked in `devices.json`** (an entry with that `id`, a `pubkey_jwk` and no
   `revoked_at`), and its P-256 public key `K` satisfies `deviceIdFromSpki(K) == proof.device_id`, where `deviceIdFromSpki(spki)` is
   `"d_"` + the first 20 characters of the lowercase RFC 4648 base32 (no padding) of SHA-256(`spki`), `spki` being the DER
   SubjectPublicKeyInfo of `K`. The lookup is one function, `pinnedKey(device_id) -> K | nil`, so where the keys come from can
   change in one place. `devices.json` is writable by any program running as the same user; the existing tripwire is what is
   meant to catch a device added that way (see `docs/SECURITY.md`). A Mac whose `devices.json` is missing, unreadable or has no
   such device passes nothing here: the card says "Answer on the Mac".
2. The owner signature checks. `proof.osig` is base64url (no padding) of 64 raw bytes (IEEE P1363 `r || s`, not DER): an ECDSA
   P-256 / SHA-256 signature by `K` over the UTF-8 bytes of

   `"talos-owner/v1" + "\n" + proof.device_id + "\n" + sha256Hex(proof.signed)`

   where `sha256Hex` is the lowercase hex of SHA-256 over the UTF-8 bytes of `proof.signed` exactly as stored (do not parse and
   re-serialize it). The domain string is `OWNER_SIG_DOMAIN` in `packages/protocol/src/owner-sig.ts`, whose header reads
   `signing input = "talos-owner/v1\n" + device_id + "\n" + sha256Hex(jcs(frame without osig, relay, stepup_token))`.
3. Parse `proof.signed`. It is an object with `type == "card.resolve"`, `action == "primary"`, **no** `edited` key, `device_id ==
   proof.device_id`, and a `choice` that is an integer 0 to 5 (absent only for a login dialog, which is answered with
   `action:'open'`). Its `ts` is no more than 15 minutes before the Mac's clock and no more than 2 minutes after it.
4. `"sha256:" + sha256Hex(proof.binding) == signed.payload_hash`. Parse `proof.binding`: `kind == "dialog"`, `id == signed.card_id`,
   `thread_id` is THIS worker's thread, `payload.thread` is this thread, `payload.dialog_id` is the id of the dialog on the pane
   now, and `payload.dialog_kind`, `payload.subject` and `payload.options` are **exactly equal** (same strings, same order, same
   count; `subject` null equals null) to the Mac's **own in-memory record** of that sighting, the one it wrote to `workers.json`.
5. `payload.options[signed.choice]` equals, character for character, the label the screen shows **now** at that place, and the Mac
   has not pressed anything for this `dialog_id` before (a popup click or an earlier answer counts). Then it presses at most
   once per `dialog_id`. For login nothing is typed: the Mac brings Terminals forward.

The Mac presses from `signed.choice`, never from the display fields at the top of the file. The reference check in TypeScript is
`verifyDialogAnswer` (`packages/protocol/src/dialog-proof.ts`); the bridge runs it on its own answer before it writes the file.

### Fixtures for the Mac side

`packages/protocol/fixtures/needs-you/`, all checked by `packages/protocol/test/dialog-proof.test.ts`, signed with the committed test device key. Regenerate with
`UPDATE_NEEDS_YOU_FIXTURES=1` on that test file (new random signatures each time).

### Compatibility and version skew

- The relay lists `needs-you/1` in `ready.features`
  (it ships the web build that draws the card), and **the bridge makes no card until `ready` lists it**. Deploy the relay first.
- `NATIVE_APPROVABLE_KINDS` does not include `dialog`: a notification opens the app, and a notification Approve of a dialog card is
  refused by the relay and the bridge.

## Signing in from the phone

A thread session that shows "Not logged in" (Linux, WSL or the Mac) reaches the owner as a card, **"Claude needs you to sign in on <thread>"**,
with Claude's sign-in link, a box for the code and **Send**. The code is typed into the supervisor's own `claude auth login`, not into
the thread's pane; once Claude says it is signed in, the waiting sessions restart. The Mac app keeps its own sign-in window too; "On
the Mac" below says how the two meet. The card is a `dialog` card of kind `login` whose payload has a `signin_url` (protocol `signin-card.ts`); without one a login
card is the "Open on the Mac" card of "Needs-you prompts".

- **Gate.** The relay ships the web app, so it says whether the app can draw the code box: it lists `signin-card/1` in the `ready` of a
  bridge that lists `turn-push/1` (a bridge that reads a longer `ready`). While it does, the bridge keeps `signin-app.json` fresh. The
  supervisor starts a login only while that file is fresh. Otherwise nothing starts and the thread line says where to sign in.
- **No browser, and not during setup.** Nobody pressed anything, so the supervisor's `claude auth login` gets `BROWSER=/usr/bin/true`
  and opens no page on the computer. While somebody is in the Mac app's setup (`setup-in-progress`, and not `setup-dismissed`)
  the supervisor starts no login at all: setup has its own sign-in step. The phone card is for afterward, also when setup was
  closed before its end.
- **The thread line.** While a phone can take a code, the supervisor holds the signed-out line for up to 30 seconds. It names the
  card only once the bridge says (`posted` in `signin-app.json`) that the card for the waiting link has gone out; otherwise it
  says to sign in on the computer. The line never carries the sign-in link.
- **Files** in `$TALOS_APP_HOME` (0600): `signin.json` (supervisor writes: the waiting link, and what came of the last one),
  `signin-answer.json` (bridge writes, supervisor takes by rename and removes), `signin-app.json` (bridge writes).
  On a Mac the app and its helper can each have a login waiting. Each takes only the answer for its own link and leaves a fresh
  `signin.json` about the other's login alone, so the second card comes after the first is over. The bridge takes back an answer
  nobody took and says on the card that the code was not used.
- **The code is signed.** Send is an edited `card.resolve` (`edited.fields` is the one `code` field, with `edited_hash`), so the code is
  inside what the owner's key signs. The bridge and then the supervisor check the signature against `devices.json`, that the card
  carries the link and the id waiting now, and that the tap is at most 15 minutes old. Each link takes one code. An answer that fails
  types nothing. The supervisor does not store or log the code. The relay stores the owner's frame, sealed, to send it on; once
  the computer acks that it has taken it, the relay rewrites the stored event without the code (`signin-code.ts`). The event
  stays for the other devices. A tap the computer never takes keeps the code until the relay's buffer runs out (`BUFFER_DAYS`,
  7 by default). Rewriting the row is not a secure erase of the database file, and the owner's other open devices get the frame
  live as it was sent.
- **Link.** Only an https link to one of Claude Code's own sign-in pages gets into the file, the card or the page, matched by exact
  host and path (`SIGNIN_PAGES` in the protocol's `signin-rules.ts`).
- **The files.** The guards refuse a session any command or file tool that names `signin.json`, `signin-answer.json`,
  `signin-app.json` or `signin-answer.json.taken`, and their `Read` and `Edit` deny rules cover them. With the OS sandbox on, its
  lists name all four too: no sandboxed command can read or write them, with or without the guards.
- **Unused cards.** When a card ends with no code typed and the same login still waits, one replacement card is made, never a
  second. A typed code that neither signs in nor is refused within 90 seconds restarts the login, which brings a new link.
- **Nobody there.** A login that dies with no code typed is started again after 5 and then 10 seconds, three starts in all.
  After three sign-ins in a row that ended with no code typed, the next waits for a message from the owner (or for a time
  when nobody is signed out).
- **Endings.** A wrong code fails the card and a new card comes with a new link. A login that times out (15 minutes) or is replaced
  closes its card. A code with no report in two minutes ends the card as unconfirmed.
- **Not covered:** Main being signed out. The bridge runs inside Main, so no card can be made then.

### On the Mac

`PhoneSignIn` (TalosSupervisor) and `SignInRules` (TalosDesktopCore) are the Mac's twins of `signin.ts`, `signin-desk.ts` and `signin-rules.ts`; both sides read
`packages/protocol/fixtures/signin/vectors.json`. Where the Mac differs:

- **One card.** The Mac also offers a signed-out session as an "Open on the Mac" login card. That offer is left out of `workers.json`
  while `signin-app.json` is fresh and a phone login waits for a code, is being retried or has just succeeded.
- **Only a thread session starts a login.** Main signed out starts none (no bridge runs to make a card). If Main shows the sign-in when a
  login succeeds (a start waiting on it, or a running session whose login expired), it is restarted with the threads, once.
- **The Mac's own sign-in window wins.** While it runs a login, the phone's is ended and none starts.
- **No browser tab.** The login runs with `BROWSER=/usr/bin/true`. Not checked: an `env.BROWSER` in the user's own Claude settings may
  override it, and the Mac would then open a tab.
- **Link spelling.** The Mac takes a listed page only when written plainly (printable ASCII, no dot segments or backslash). The
  TypeScript check parses the link first and also takes such spellings. The Mac is never looser.

## A thread session that stopped on an API error or a refusal

The bridge tells the owner, in that thread, when a dedicated thread session's turn ended on an API error or a refusal. It reads the
session's transcript, never the screen, and never uses or shows the record's text (`router/session-error-watch.ts`, `session-error-cards.ts`; the words are in
`session-error-words.ts`). A signed-out session gets one plain line. So does a billing problem, a model that is not
available, a reply that got too long, and a failure whose message the bridge does not hold. Anything else is a card made by the bridge: Retry and Start fresh, or
Start fresh and Dismiss after a refusal or a request that is too big, where sending the same again cannot help.

- A refusal carries `error: "invalid_request"` too, so it is classified FIRST. Recovered retries, an Esc, a usage limit and a subagent's record are not noticed.
- The taps count only from the owner's signed `card.resolve` in the app. A card for a thread that has gone on since the failure does nothing and says so.
- Retry offers only the newest message handed to the thread, if it is an owner message sent after the last good answer, once per failed record. If the session has not yet read the original, the original is retired, so the agent answers once.

## Why a thread session stopped: one line

When a dedicated thread session's agent stops to ask the owner something or gets stuck, its thread gets ONE plain system row saying so, with an
`open_terminal` action (`router/stop-watch.ts`). The reasons and their windows are the table at the top of `router/stop-reason.ts`. An exit someone asked for posts no line, and neither does an open question the phone shows as cards.

## A quiet thread session: "Open its terminal"

When a dedicated thread session read the owner's message, has posted nothing since, and its pane has been idle for five minutes, the bridge
posts ONE system row in the thread where he asked (`router/quiet-watch.ts`, `quiet-words.ts`), once per message, with an `open_terminal` action for that session's thread.

- **Main is not covered**: it has no entry in workers.json, so the bridge has no idle clock for it.
- The app draws an "Open terminal" button only where `canOpenTerminal()` (`features/terminal/openTerminal.ts`) is true. It is client-side only: no signature, no authority, nothing sent.
- **Pane lines (in the app only)**: the last three non-blank rows just above Claude's input box, redacted and cut, go out in a SEPARATE EPHEMERAL frame `quiet.lines`, never stored or replayed.
  The notice's own text, its stored copy, its push and the relay's outbox never hold them.

## Why a message waits (and when Main answers)

A message for a thread session that is alive waits for it up to 10 minutes (3 when the session is being started for it); with no
session, or one that fails or is being stopped during the wait, the message is parked at once. A session that was live or busy
for the message and then ends as `parked` or `off` without having read it (a crash, a cut turn) is woken ONCE more by the hub (its wake is
written again, so the supervisor resumes it and types the pointer). A second death, or a session the owner stopped (`stopped_why` `owner`), parks it at once. An SDK session cut in the middle of its work goes on by itself once; where a step may have acted unseen (a command that only looks, by the check of the permission cards, has not), or it is cut again, the thread gets a card with Go on (`sdk-thread/rerun.ts`). The re-wake is the hub's, so it is the same for the Mac and the Linux supervisors. The thread shows one status line while it waits, picked again on every hub tick and
taken down (`idle`) when the message is claimed or parked. Only the owner's own messages and card taps show it, never a
scheduled run or a session's own wake timer:

| What the entry says                               | Line while it waits                                | The reason the offer card gives                                          |
| ------------------------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------ |
| `needs_you` set                                   | none (the phone already says what it waits on)     | "it was waiting for you"                                                 |
| `needs_you` is the deaf-thread alarm's kind       | none                                               | "it couldn't take messages", and why, with Restart                       |
| `pointer_hold` `typed_unseen`                     | `<thread> is waiting for you: not picked up`       | the same                                                                 |
| `pointer_hold` `draft`                            | `<thread> is waiting for you: unsent text`         | the same                                                                 |
| `pointer_hold` `scrolled`                         | `<thread> is waiting for you: scrolled back`       | the same                                                                 |
| `pointer_hold` `refused`                          | `<thread> can't take messages right now.`          | "it couldn't take messages"                                              |
| `pointer_hold`, a reason this build does not know | `<thread> is waiting for you.`                     | the same as typed_unseen                                                 |
| state `busy`, no hold                             | `<thread> is busy; it'll see this when it's free.` | "it was busy"                                                            |
| anything else                                     | none                                               | "it didn't pick up your message in time" (or the failure in plain words) |

**No automatic hand-over of an owner message (2026-12).** When the claim deadline passes, the session is gone, failed, switched off or
refuses the message, the hub no longer gives an owner `text`/`file` message or a card tap to Main. It parks it: the route row stays
unclaimed (the session can still read it, and a recovered session is woken once more, once per recovery), a `route_offers` row says why, and ONE
card in the thread lists what is waiting: "Your message hasn't reached <thread> yet. It stays queued (<why>)." ("Your message can't reach <thread> (<why>)." when waiting cannot work: switched off, or its attachment could not be given to it; for a card tap: "<thread> can't take your answer right now (<why>)") with **Have Main take it** and **Keep waiting** (**Drop it**
instead of Keep waiting where waiting can never work: switched off, or a file that could not be placed; and for a card tap). When the thread's screen is the cause
(the guard refused the pointer, or the deaf-thread alarm flagged it), the card says so, and that restarting the thread usually fixes it and keeps the conversation. A new
parked message makes a NEW card for the whole set and refuses the old one. A tap on Have Main take it is stamped first, then each message is claimed
and given to Main in order with the line "Main is taking it, as you asked."; a bridge restart at any step finishes the hand-over once. When it stopped while Main was being given the message, Main may have it: it is not sent again, and one line asks the owner.
A hand-over that fails is never given up: Talos tries it again by itself (after 5 s, 30 s, 2 min, 10 min, then every 30 min, and at every start) until Main has
the message, and tells the owner once (`router/handover-retry.ts`). A
Keep waiting, or a card left 24 h, leaves the rows waiting without a card, except where waiting can never work: those get a new card. A card tap 24 h old (counted from when it came in, so also after the Mac was off) is settled and its card says nothing ran.

**A minute's wait first (2026-12).** An owner `text`/`file` message for a thread whose session is stopping with reason `restart`, or whose screen the Mac
flagged (`NEEDS_YOU_UNTYPEABLE`), is not parked at once: both clear by themselves most of the time. It waits 60 s (`router/hold.ts`), also across a bridge restart; then a session that can take it keeps it with the usual claim deadline, otherwise
it is parked. Any other cause parks it at once.
Scheduled runs still go to Main at the deadline; fleet and hand-off tasks and wakes have rules of their own. When a sub-thread gets a lead of its
own, its waiting messages move to that lead instead of being parked.

`pointer_hold` is `{reason: 'typed_unseen' | 'draft' | 'scrolled' | 'refused', since: ISO-8601}` on the workers.json entry. Both
supervisors write it as soon as a hold starts; the exact rules are the doc comment on `WorkerPointerHold` in
`packages/protocol/src/thread-sessions.ts` (precedence typed_unseen > draft > scrolled > refused; `since` fixed while the same hold
goes on; written only while a pointer is owed and the session has a pane). The hub's line and card above are the only words about these holds.

## A thread session holds no key

A thread session never loads `bridge.key` (`server.ts` makes its Bridge `keyless`). What it used to sign for itself, the live bridge
now sends for it over the session's own hub connection, as the thread that connection proved at `hello` (`rpc` tools, handled in
`apps/bridge/src/hub/worker-files.ts`; the session's side is `src/worker/hub-files.ts`):

- `media_put {path, ...}`: no bytes cross the hub. The bridge reads the file itself by the same worker rules the session's own
  tool applies (absolute real path, own inbox only, nothing in the Talos folder, protected files, lead markers; 50 MB), through one
  no-follow handle.
- `voice_put {text}`: the bridge makes the audio of a spoken reply (the TTS command and `ffmpeg` are the bridge's) and uploads it.
- `page_begin`, `page_chunk`, `page_end`: a page of up to 10 MiB goes in pieces of at most 160 KiB (about 214 KB as base64), each
  under the hub's 300 KiB line, then the bridge makes the one signed `POST /bridge/pages`. The bridge holds one open page per
  connection (10 MiB at most), drops it after 30 s of quiet, on a new `page_begin` or when the connection closes, and refuses a
  page whose size or sha-256 does not match what `page_begin` said.
- **The proof.** `media_put`, `voice_put`, `page_begin` and `page_end` prove the session again (`proveAsker`, no settings recheck):
  the supervisor's nonce and a pid in the recorded pane's process group.
- **No download op.** `getMedia` and `getRaw` are not reachable from a thread session (owner attachments are fetched by the main
  bridge and copied into the thread's inbox).

## Where the thread-session lifecycle lives

All of a thread session's lifecycle on Linux and WSL is one module, `apps/bridge/src/worker-lifecycle/`, with three operations
(`index.ts`, types in `interface.ts`):

- `submit(id, thread, intent)` asks for a start, a park, a restart or a stop and answers a receipt (accepted, refused with a reason, or
  unavailable); the same id gets the same answer and is carried out once.
- `observe()` gives the latest snapshot of what workers.json says (plus the threads waiting on the owner and the process groups that
  are the lifecycle's own); a slow reader gets the newest, never a backlog.
- `detach()` settles what is in flight and lets every session run on, for the next supervisor to adopt.
- `events()` tells, in order and not coalesced, that a session exited (with what asked for it) or ended a turn; `logWorkerEvents` writes
  them as lines in `<talos home>/worker-events.jsonl` and `WorkerEventsReader` reads them back, for the bridge, which is another process.

The module owns the one-second heartbeat and the order of everything; no host ticks it, writes a state, or sequences a park and a
restart. Every state change goes through `transitions.ts` (`moveTo`, over `WORKER_TRANSITIONS`). It takes one `WorkerPort`
(`packages/protocol/src/worker-port.ts`) in five groups (panes, config, launch, platform, post and audit) and a clock: `talos-app
supervise` builds the real one (`supervisor/worker-port-wiring.ts`), and tests use the fake port and fake clock in `packages/testkit`
(`fake-worker-port.ts`). The Mac app has its own (`WorkerManager`) and does not use this module.
