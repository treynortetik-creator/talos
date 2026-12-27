# Subagent activity panel

The Session panel beside a thread shows what the session's helpers are doing: type, a one-line "now" text, elapsed time, tokens,
and running / idle / done, plus background shells and monitors.

- **Source: the Talos mod, plus one small tee.** The mod syncs `$.agent.list()` and its own hooks to the bridge every 2 s. The CLI's one-line
  progress summary comes from one place only: the `subagentStatusLine` command's `label` field, which `talos-app subagent-tee` writes to a state file.
- **Fallback.** Without the tee, the row shows the subagent's latest tool call instead of the summary. Without the mod there are no rows.
  Main on the SDK has no mod: its host tells its tasks itself (section 6.2a).
- **Never** transcript parsing: the format is internal and lags.

## 4. Protocol

Code: `packages/protocol/src/session-agents.ts` (models and helpers), `session.ts` (capabilities, control, sync),
`frames.ts` (the frame and `ready`), `errors.ts`. Fixture: `packages/protocol/fixtures/frames/session.agents.json`.

### 4.1 Models

- **Live** statuses are `pending`, `running`, `waiting`, `idle`; **ended** are `completed`, `failed`, `killed`;
  `unknown` is neither (the mod lapsed, or the engine said something new).
- `oneLine(v, max = 160)`: every string the mod sends goes through it; the outbound schema refuses what it would have removed.
- **`stoppable` is computed (`canStop` and a live status), never read from the input.** The mod ships an import-free copy of the parsing helpers, like its other protocol copies.
- `agentActivityForTool(toolName, input)` builds the activity line (4.3). Inputs only; tool results never go in.
- `SESSION_CAPABILITIES` has `'agents'` and `'agent_stop'`. **These two travel mod → bridge only** (see "Old peers").
- **Old peers.** Every app and relay since C2 parses `session.state.capabilities` as a strict enum of nine, so one
  unknown capability refuses the whole state, and the whole `ready` carrying it: an old cached app would never go
  online. So: (1) the bridge publishes `session.state` through `wireSessionState()`, which keeps only
  `SESSION_CAPABILITIES_V1` (main's nine); the panel's facts travel in `session.agents` instead (a snapshot at all =
  the mod has `agents`; `can_stop` = it has `agent_stop`), a frame type old peers drop and a `ready` field their
  non-strict `ready` strips. (2) From this build on, `capabilities` is read leniently (unknown strings dropped,
  duplicates collapsed), so the next capability cannot do this again. A test checks the published shape against a
  frozen copy of main's parser.
- `ModSyncRequest` gains `agents: AgentsSnapshot.optional()`, sent only when it changed since the last sync. It may be
  over the frame cap: the bridge trims.
- `session.control` and `ModControl` gain `action: 'agent_stop'` with `agent_id` (1-80 characters), required for it
  and refused on every other action; `agent_stop` takes no `args`. Same `osig`, stale guard and consume-once rule as
  `stop`. No step-up and no card.
- `checkSessionControl` for `agent_stop`: after the usual stale / mod / stopped-at-Mac / capability checks (the
  bridge's own, unstripped copy of the mod's state), the row must be in the bridge's last agents snapshot **for the
  current session** with `can_stop`, live, and stoppable; otherwise
  `agent_not_found` ("That agent already ended. Nothing was stopped."). New context field `agents`; without a
  snapshot the answer is `agent_not_found`. Like every check there, it only refuses: mod data never allows anything
  the policy would not.

### 4.2 Frames (adds to CLAUDE-CODE.md C2.5)

| type             | direction        | durable                                                                               | fields                                            |
| ---------------- | ---------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `session.agents` | bridge→relay→app | **no**; the relay keeps the last one in memory and sends it in `ready.session_agents` | `agents` (`CappedAgentsSnapshot`, ≤ 64,000 bytes) |
- **Size cap.** `session.agents` and `ready.session_agents` refuse anything over
  `frameBytes` (measured as the UTF-8 bytes of the snapshot's JSON); the relay answers such a frame `bad_frame`.
  Before sending, the bridge runs `trimAgentsSnapshot(snap)`: `recent` goes first, then ended rows, then the oldest.

### 4.3 Privacy (the owner's own app; kept lean)

- Showing paths, prompts and commands to the owner is fine. **Persist nothing:** the relay keeps the last snapshot in
  memory exactly like the last `session.state` (`apps/relay/src/session/index.ts`); never in SQLite, never in a push
  payload, never in logs (log row counts only). A relay restart forgets it until the next bridge send. The bridge keeps
  it in memory. The tee file is overwritten each tick and blanked on `session.end`.
- Activity text per tool (`agentActivityForTool`), one line: `Bash` → its `description`, else the first 80 characters
  of `command`; `Read` / `Edit` / `Write` → `<verb> <basename>`; `Grep` / `Glob` → `Search "<pattern>"`; `WebFetch` →
  the host; `Agent` → `Spawn <type>: <description>`; MCP → `<server> · <tool>`; anything else → the tool name. Tool
  results never go in.

## 5. Bridge and mod

### 5.1 Mod

`plugins/talos-app-mod/hooks/lib/agents.ts` (`AgentTracker`, `AgentsCollector`), fed by the hooks in `register.ts`.

- The hooks are observe-only and wrapped so they can never change a verdict or a result; `turn.step` must not buffer or delay chunks.
- **`TaskStop` call shape:** `$.tool.call({ tool: 'TaskStop', task_id })`. The tool's arguments sit beside `tool`, not in an `input` member. The probe never
  calls it: a real call at session start could wait on a prompt and hold up the whole link. `agent_stop` is reported when `$.tool.list()` names `TaskStop`,
  with a 1.5 s deadline. A Stop runs from the sync tick, never inside a hook the turn waits on.
- **Old bridges:** the mod sends the `agents` member, and `agents` / `agent_stop` in `state.capabilities`, only when `talos_mod_hello` answered with
  `features: ['agents']`: an older bridge leaves `agents` out of its MAC, so every sync would fail as `unauthorized`.
- **`session.end`:** the mod resets its tracker, blanks the tee file (`$.fs` has no delete), and from then on sends an empty snapshot for that session id.

### 5.2 Tee: `talos-app subagent-tee`

- Reads the stdin JSON (base hook fields + `columns` + `tasks[]`), keeps `{id, name, agentType, status, label,
  description, startTime, model, tokenCount}` per task, writes `$TALOS_APP_HOME/state/agents-tee/<session_id>.json` atomically, and
  **prints nothing**, so the CLI keeps its default rows (DOC: "Omit a task's `id` to keep the default rendering"). It
  exits 0 in under 100 ms.
- If the owner already has a `subagentStatusLine`, the installer wraps it (`subagent-tee -- <original>`), like
  `statusline-tee`, and passes stdout through.
- **Shipping:** opt-in, with `talos-app install-subagent-tee --agent-dir <dir> [--scope project|user] [--dry-run]`, which shows the
  change, asks y/N and writes `.claude/settings.json`.
- `apps/bridge/src/subagent-tee.ts` imports only `node:` builtins, so it starts fast. One file per session, so two live sessions never overwrite each other's labels.
- `label` is best-effort, and the mod rows never wait on it. The bridge never reads the tee file itself (the mod merges it).

### 5.3 Bridge

`apps/bridge/src/mod/agents.ts` (`ModAgents`) and `mod/link.ts`.

- `'agents'` is in the link's MAC body keys (`BODY_KEYS`). A snapshot is validated with `AgentsSnapshot`, held in memory and sent on change, at most once per
  `AGENTS_EMIT_INTERVAL_MS`, and again after `AGENTS_HEARTBEAT_MS` without a send, so a relay that restarted gets it back.
- When an `agents` member doesn't parse, nothing goes out, but the held snapshot stops backing a Stop until the next good one.
- It sends `session.agents` only to a relay whose `ready.features` lists `AGENTS_FEATURE`.
- Mod lapses (no sync for `MOD_LIVE_WINDOW_MS`): live rows go `unknown`; the app grays the panel with "Mod offline". A new `session_id`: nothing of the old session goes out after it.

## 6. Web UI (`apps/web/src/features/agents/`)

### 6.1 Placement

From 1024 px the **Session panel** is docked on the right of the thread; the usage chip in the screen's top-right corner opens and closes it, and the choice is kept per
device. From 768 px the same chip opens it as a bottom sheet; on a phone the context ring in the header opens it from the right. Beside a chat it shows
"Helpers at work" only while some are running. The full Agents section below is the panel in Settings → Advanced → Models and tools.

- Agents has two groups: "This agent" (the helpers, then the
  shells and monitors behind a count) and "Thread sessions" (each thread's own session with the state the Mac last
  reported). The Commands, MCP servers and
  Plugins lists are in Settings → Advanced → Models and tools; the panel links there.
- The panel draws `agentsForSession(snapshot, state)`, never a leftover of another session. The rows come from the snapshot the mod
  sends (the mod has `agents`; `session.state` never lists it).

### 6.2 Rows

- Line 1: status mark, `type · title` (or `name` when set), `tokens · elapsed`. Line 2: `activity`, italic when `activity_source: 'tool'`.
- Children are indented under `parent_id`, one level deep visually; deeper rows show `(+N)` like the CLI.
- Groups: **Agents** (subagents, teammates, workflows, remote), then **Shells & monitors** (collapsed by default with a
  count, for example "2 shells · 1 monitor").
- Ended rows: completed rows dim at once and leave after 10 min; failed and killed rows stay 10 min.
- **Tap → detail** (inline expand on the rail; push view in the sheet): model, started time, the `recent` lines with
  relative times, and **Stop** when `canStopAgent(snapshot, row.id, state)`. While `presence` says the Mac is offline,
  gray the panel too (the relay keeps handing out the last rows). Stop sends a signed `session.control {action:
  'agent_stop', agent_id}`; the pending state and the result text reuse the `useSessionController` outcomes. No confirm
  dialog (it's one subagent, and the owner can tell it to restart).
- Empty, or no snapshot at all: "No agents running." Mod offline: rows grayed, header "Mod offline".

### 6.2a Main on the SDK

- With no snapshot "This agent" shows one Main row (running while its state is fresh, unknown once it lapsed), never "No agents running."
  Once the host has said anything, the real rows replace it.
- SDK Main's own tasks (#1788). The host (`supervisor/main-agents-host.ts`, `main-task-tracker.ts`) writes `run/talos-main-agents.json` (0600) from the
  messages its query says; the bridge sends it on as an ordinary `session.agents` (`source: 'mod'`), through a second `ModAgents` of the `ModLink`. That
  file is on the never-write lists, and the bridge ignores one whose session or epoch is not Main's live one: live rows go `unknown` and Stop is withdrawn.
  The host ends a foreground subagent when the turn ends, except one inside a live background task.
- A change that ends SDK Main's child (Main moved to the terminal, or another `--model` in `supervisor.json`) waits while a sub-agent,
  workflow, teammate or remote task runs (six hours from its start at most), and then for Main's own turn that reports on it
  (`supervisor/main-report-wait.ts`, which reads the CLI's own `session_state_changed`). A background shell command or monitor does
  not hold it, and the owner's Stop never waits.
- A turn Stop leaves background tasks running and says so. While Main is idle with live ones, the panel shows "Stop background tasks (N)": the usual signed `stop`
  with the session id as `turn_id`. The bridge and again the host accept it only when Main is idle, in that session, with tasks; if a turn began in
  between, the answer is `turn_mismatch` with nothing stopped.
- A command Main moved to the background (#1660, `supervisor/main-steer-move.ts`) after the owner wrote while it ran is Main still
  working, though its turn is over: the app says "Still working on it", with `turn_id: "moved:<epoch>"`. A Stop naming that id stops the moved commands only.
- Stop on SDK Main: the same signed `session.control {action:'agent_stop', agent_id}`. The bridge judges it against the held SDK
  Main snapshot (`checkSdkMainAgentStop`: live, `stoppable`, `can_stop`, Main's session), writes it to `.main-control` with the epoch
  like Stop and Compact, and the host runs `query.stopTask(id)` after it has verified the owner's signature and rechecked the
  epoch. The answer is "Stopping."; the row turns `killed` when the SDK's `task_notification` (stopped) arrives. A throw or 15 s
  with no answer is `worker_unavailable`. Main declares `perTaskStopAffordance`, so the turn Stop no longer kills background tasks.

### 6.3 Store

- `features/session/store.ts` holds the last snapshot, replaced wholesale on each frame. Stop outcomes live there by agent id (`agentOutcomes`), so
  collapsing or going back never loses a failed Stop.
- Stop on the phone is checked with `canStopAgent` plus a fresh mod (`modOnline`) and an online Mac, not
  `checkSessionControl`: the published `session.state` never lists `agent_stop` ("Old peers"). The bridge
  still runs `checkSessionControl` with its own copy.
- Fake mode: `?fake_agents=demo|empty`; `window.__talos.session.setAgents(rows)`.

## 8. Not confirmed in a live session

- S-A5: a background Bash's `tool.call` result exposes its task id, a `Monitor` does too, and `session.append` sees the task-notification row.
- S-A6: `TaskStop` from the mod stops a background subagent and a shell, with no prompt in bypass mode; whether deferred tools appear in `$.tool.list()` (if not, Stop stays hidden).
- S-A7: the tee's `tasks[].id` equals the `$.agent.list()` `id`.
