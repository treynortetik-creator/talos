# Talos app: Claude Code integration addendum (rev 2.1)

> Extends the original build spec (not published) (v1 rev 2 + WP8 addendum) and follows its builder rules (section 0) unchanged. Section
> numbers are this addendum's own (`C0`...); where it changes a SPEC section it says so ("replaces 4.9"). The SPEC
> tables it changes are already updated in SPEC.md, and the calls made while building WP-C0/C0.5 are in SPEC.md's
> changelog. Copied from the design spec by `scripts/claude-code-doc.ts`.

## C0. Answer in one screen

- **Slash commands through a channel: not as commands.** A command is recognized only "at the start of your message"
  ([commands](https://code.claude.com/docs/en/commands.md)); channel events arrive wrapped in a `<channel>` tag
  ([channels-reference](https://code.claude.com/docs/en/channels-reference.md), "Notification format"). Nothing in the
  docs says a channel can run one (INFERENCE from absence). A chat channel plugin can answer its own commands and never forward them. Any other `/name` reaches Claude as text, and Claude may then load a matching skill
  with its Skill tool. That's why "slash commands work over a channel" holds for skills and never for `/compact`,
  `/model`, `/clear`, `/context`.
- **Talos gets real commands two ways:** built-ins through an optional **Talos mod** (a Claude Code hook module running
  in the session, `$.command.run`), skills by sending `/<name>` as a normal owner message so Claude runs them in the
  thread and their own invocation rules hold.
- **The mod also gives** live model, effort, context, cost and rate limits, a command list, Stop, Compact, and model and
  effort switching. Its API "may change between releases without notice" (the engine's own type file). Remote Control
  already offers much of this free; the owner chose to ship the mod in v1 anyway, optional and version-checked (≥2.1.304).
- **Permission prompts on the phone work today, without the mod,** through the documented channel permission relay. In
  bypass mode only explicit `ask` rules (and a few built-in cases) still prompt, so Talos ships an installer for a short
  ask-rule list: the dangerous calls reach the phone, everything else stays prompt-free.
- **Impossible from a channel or a mod:** restarting a crashed session, startup dialogs (dev-channel warning, workspace
  trust, MCP consent), `/login`, pickers with no argument form. Those wait for the desktop app.
- **Codex:** an optional delegate for image generation and second-opinion coding via `codex exec --json`. Codex computer
  use is documented only in the ChatGPT desktop app, so it stays a SMOKE item.
- **Threads** need rules for the agent and two UI fixes (C7). **Per-thread sessions:** option B now, C later (C8).

---

## C1. Research findings

### C1.1 Channels

| Fact                                                                                                                                                                                                                                                                                       | Source                                         |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------- |
| A channel pushes `notifications/claude/channel {content, meta}`; Claude sees `<channel source=… meta…>content</channel>`                                                                                                                                                                   | channels-reference, "Notification format"      |
| Not acknowledged; while Claude is busy, events "are delivered together on the next turn"                                                                                                                                                                                                   | same                                           |
| Custom channels need `--dangerously-load-development-channels` during the preview                                                                                                                                                                                                          | channels-reference, "What you need"            |
| Relay: declare `claude/channel/permission: {}`; receive `permission_request {request_id, tool_name, description, input_preview}`; answer `permission {request_id, behavior}`                                                                                                               | channels-reference, "Relay permission prompts" |
| Terminal and every relaying channel stay live; "whichever answer arrives first" wins; the channel is not told when another answered                                                                                                                                                        | same, "How relay works"                        |
| Tool approvals only; "Project trust and MCP server consent dialogs don't relay"                                                                                                                                                                                                            | same                                           |
| `description` is Claude's summary, "never the command itself"; fields are sanitized, credential-masked, and past 3,500 code points per field the middle is replaced by `⋯ N code points elided ⋯`; unserializable values become `(value unserializable)`; "Treat both fields as untrusted" | same, "Permission request fields"              |
| A repeated id is dropped; "Neither verdict affects future calls"                                                                                                                                                                                                                           | same                                           |

### C1.2 Another channel plugin (removed)

The notes on the official chat channel plugin's relay (buttons to every allowlisted chat, `yes abcde` replies) were dropped with Telegram support. What matters here: any plugin that declares the relay can answer a prompt, and the first answer wins (see the note under C3).

### C1.3 Where real slash commands run remotely

| Surface                                                      | What runs                                                                                                                                                                         | Source                                                                                                                            |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Remote Control (claude.ai / Claude app on the local session) | Text-output commands, argument forms of `/model`, `/effort`, `/fast`, `/rename`, `/mcp` (text), `/config key=value`, `/autocompact`; pickers, `/plugin`, `/resume` are local-only | [remote-control](https://code.claude.com/docs/en/remote-control.md), "Limitations"                                                |
| A mod                                                        | Any command via `$.command.run({command, args})`, "as if the person typed `/command args`", queued until idle                                                                     | [mods reference](https://code.claude.com/docs/en/plugins/mods/reference.md); engine type file (written by 2.1.296), `command.run` |
| Agent SDK streaming query                                    | `supportedCommands()`, `interrupt()`, `setModel()`, `mcpServerStatus()`, `getContextUsage()`                                                                                      | [agent-sdk/typescript](https://code.claude.com/docs/en/agent-sdk/typescript.md), "Query object"                                   |
| A channel                                                    | Nothing                                                                                                                                                                           | C1.1                                                                                                                              |

### C1.4 Mods

- Hook modules in a plugin, run "inside Claude Code"; can submit prompts, approve tool calls, call models
  ([mods overview](https://code.claude.com/docs/en/plugins/mods/overview.md)). On by default from 2.1.287; hooks run in
  the CLI, Desktop, VS Code, `claude -p`, the SDK and under Remote Control. `disableAllHooks`, `--bare`, `--safe-mode`
  turn user mods off.
- Talos uses (mods reference, "Mods API methods" and "Events"; minimum versions from the same pages):

| Need                                                                                    | API                                                                                                                                    | Min     |
| --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| Commands                                                                                | `$.command.list()` → `{name, description, source: builtin\|plugin\|user\|mcp, plugin?}`; `$.command.run({command, args})`              | 2.1.287 |
| Session facts                                                                           | `$.session.model/version/id/cwd/surfaces`; `$.session.usage()` → `{startedAt, context{tokens?, window, percent?}, rateLimits[], cost}` | 2.1.287 |
| Compact                                                                                 | `$.session.compact({instructions})` ("the same call `/compact` makes"; rejects while a turn runs)                                      | 2.1.287 |
| Stop                                                                                    | `$.turn.abort({turnId})`; "Rejects… when `turnId` is not the running turn's"                                                           | 2.1.287 |
| Turns                                                                                   | `turn.start`, `turn.complete` (`isAborted`), `session.measure`                                                                         | 2.1.287 |
| Settings rows                                                                           | `$.config.list()` (rows with `kind`, `value`, `options` for choice rows), `$.config.set`                                               | 2.1.287 |
| Tools, subagents                                                                        | `$.tool.list()`, `$.agent.list()`; `tool.check` with `e.agentId`                                                                       | 2.1.290 |
| Interruption-safe calls beyond `prompt.submit`/`command.run`; `tool.check` `isReadOnly` |                                                                                                                                        | 2.1.304 |
| Bridge link                                                                             | `$.mcp.call(server, tool, args)`; "the plugin's call… is the grant"                                                                    | 2.1.287 |
- After the **user** interrupts, new-work calls "are refused until the user's next input" (mods api). `$.turn.abort`
  says "no interruption marker" (type file). **SMOKE S3.**
- A guard hook that throws "is skipped, leaving the verdict beneath" (type file, `tool.check` docs), so guards must catch.

### C1.5 Other sources

| Source                                                                                                                                                                                          | Gives                                                                                                                                                                                                                                                                                                                                                                                                                         | Limits                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Doc                                                                                                                            |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Settings hooks: `SessionStart` (`model`, not always), `PostModelSwitch`, `PreCompact`/`PostCompact`, `Stop`, `Notification` (`permission_prompt` after ~6 s), `PermissionRequest`, `SessionEnd` | Events                                                                                                                                                                                                                                                                                                                                                                                                                        | No inventory or control; stdout of `SessionStart`/`PostModelSwitch` becomes context                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | [hooks](https://code.claude.com/docs/en/hooks.md)                                                                              |
| Status line JSON                                                                                                                                                                                | `model`, `effort.level`, `cost.total_cost_usd`, `context_window.used_percentage`, `rate_limits.five_hour/seven_day`                                                                                                                                                                                                                                                                                                           | One `statusLine` per user; trigger-driven                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | [statusline](https://code.claude.com/docs/en/statusline.md)                                                                    |
| `claude agents --json [--all]`                                                                                                                                                                  | Interactive and background sessions: `working\|blocked\|done\|failed\|stopped`, `waitingFor`                                                                                                                                                                                                                                                                                                                                  | Polling                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | [agent-view](https://code.claude.com/docs/en/agent-view.md), "Read session state from a script"                                |
| `get_usage` control request (stream-json input of `claude -p`, Claude Code 2.1.327)                                                                                                             | `{subscription_type, rate_limits_available, rate_limits: null or {five_hour, seven_day, ..., extra_usage?: {is_enabled, monthly_limit, used_credits, utilization, currency}}}`; amounts are minor units of `currency` (cents for USD). Answers in about 0.2 s with no model call and no cost. The company spend meter reads `extra_usage` for a Team or Enterprise seat (`apps/bridge/src/usage/`, protocol `usage-spend.ts`) | **EXPERIMENTAL** (Claude Code's own schema says it may change). On a Mac with no plan login `rate_limits` is null, so a filled answer is not yet seen; whether `monthly_limit` is the member's own limit on an Enterprise seat is UNVERIFIED until a live proof. The run: `claude -p --input-format stream-json --output-format stream-json --verbose --no-session-persistence --strict-mcp-config --tools "" ...` with the explainer's scrubbed environment, then on stdin `{"type":"control_request","request_id":"r0","request":{"subtype":"initialize"}}` and `{"type":"control_request","request_id":"r1","request":{"subtype":"get_usage","skip_behaviors":true}}`; the answer is the `control_response` for r1 (its shape is read from the SDK's, not yet seen filled). When it runs: a jittered 30 to 90 s after start, every 30 min, and on a signed `history.request` (scroll-back, Show more, a short thread's auto-load, reconnect, search context; a normal app open sends nothing, so in practice the tick does the work) when the reading is over 5 min old; never while the relay is disconnected; a seat with no company limit (personal plan, no login, no extra-usage block) is left alone for 6 h. Only `TALOS_APP_NO_SPEND_METER=1` stops it (no owner setting). Never typed `/usage` into a pane, never scraped: `claude -p /usage` carries only prose | Probed on 2.1.327 (no pane); the usage-meters plan                                                                             |
| `RemoteTrigger` tool                                                                                                                                                                            | "Creates, updates, runs, and lists cloud scheduled tasks"; an API trigger "starts a new session and returns a session URL"                                                                                                                                                                                                                                                                                                    | Cloud run status lives on claude.ai                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | [tools-reference](https://code.claude.com/docs/en/tools-reference.md); [routines](https://code.claude.com/docs/en/routines.md) |
| Transcript JSONL                                                                                                                                                                                | History                                                                                                                                                                                                                                                                                                                                                                                                                       | "may lag"; unstable                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | hooks, "Common input fields"                                                                                                   |
| `claude mcp list` / `get`                                                                                                                                                                       | Health                                                                                                                                                                                                                                                                                                                                                                                                                        | "approved servers are health-checked" (`claude mcp --help`), which starts stdio servers (INFERENCE); a polling channel then conflicts. Never call from Talos                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |                                                                                                                                |

### C1.6 Permission modes (the bypass question)

- "Claude Code doesn't auto-approve the following in any mode, including `bypassPermissions`": tools matched by an
  **explicit ask rule**, connector tools an org set to `ask`, `AskUserQuestion` and MCP tools marked
  `requiresUserInteraction`, critical-path `rm`, cross-session safeguards
  ([permission-modes](https://code.claude.com/docs/en/permission-modes.md), "Actions no mode auto-approves").
- "Allow rules have no effect in `bypassPermissions`"; deny rules block in every mode (same page).
- Ask rules match nested subcommands ("`cd /tmp && git clean -f`" still prompts for `Bash(git clean *)`) and match past
  leading variable assignments ([permissions](https://code.claude.com/docs/en/permissions.md)).
- A PreToolUse hook "allow" doesn't skip a matching ask rule (permissions, hooks section).

### C1.7 Talos today

| Area               | State                                                 | Evidence                              |
| ------------------ | ----------------------------------------------------- | ------------------------------------- |
| Permission relay   | Deferred because agents run in bypass mode            | SPEC.md:736, :918-921, :2413          |
| Interrupt          | "No interrupt in v1 (an MCP server can't press Esc)"  | SPEC.md:893                           |
| Busy detection     | `queued` after 30 s delivered-not-seen                | SPEC.md:884-892                       |
| Session visibility | Presence only                                         | SPEC.md:472-476                       |
| Step-up            | Relay-checked, "stripped before forwarding"           | SPEC.md:542, 5.2                      |
| Test fakes         | FakeClaude models only `notifications/claude/channel` | `packages/testkit/src/fake-claude.ts` |

---

## C2. Session visibility

### C2.1 Sources, ranked

| Rank | Source                                                       | Use for                                                  |
| ---- | ------------------------------------------------------------ | -------------------------------------------------------- |
| 1    | **Talos mod** (C2.3)                                         | Everything in C2.2                                       |
| 2    | Settings hooks → `talos-app hook-event` (C2.4)               | Model, busy/idle, compaction, restarts, "prompt waiting" |
| 3    | Status line tee, opt-in (C2.4)                               | Context, cost, rate limits without the mod               |
| 4    | `claude agents --json`                                       | Session state from outside; Sessions view (C4.6)         |
| 5    | Settings files, `claude plugin list`                         | "Configured" hints                                       |
| ✕    | Agent self-report, transcript parsing, `claude mcp list/get` | Never                                                    |

### C2.2 Models (owned by WP-C0.5, `packages/protocol/src/session.ts`)

Inbound engine data is parsed leniently (every field optional, `.passthrough()`); outbound frames stay strict.

```ts
export const SessionState = z.object({
  session_id: z.string().max(64),
  source: z.enum(['mod', 'hooks', 'statusline', 'agents_json']),
  capabilities: z
    .array(
      z.enum(['stop', 'compact', 'command', 'clear', 'model', 'effort', 'inventory', 'permission_close', 'sessions']),
    )
    .default([]),
  version: z.string().max(40).optional(),
  model: z.object({ id: z.string().max(80), display: z.string().max(40).optional() }).optional(),
  effort: z.string().max(16).optional(),
  permission_mode: z.string().max(24).optional(),
  busy: z.boolean().optional(),
  turn_id: z.string().max(64).optional(), // the running turn, for Stop
  compacting: z.boolean().optional(),
  stopped_at_mac: z.boolean().optional(), // "refused until the user's next input"
  context: z
    .object({
      tokens: z.number().int().optional(),
      window: z.number().int().optional(),
      percent: z.number().optional(),
    })
    .optional(),
  cost_usd: z.number().optional(), // client-side list-price estimate
  rate_limits: z
    .array(z.object({ kind: z.string().max(24), percent: z.number().optional(), resets_at: IsoTs.optional() }))
    .max(6)
    .default([]),
  surfaces: z.array(z.string().max(24)).max(8).default([]),
  at: IsoTs,
})
export const SessionInventory = z.object({
  commands: z
    .array(
      z.object({
        name: z.string().max(64),
        description: z.string().max(200),
        source: z.enum(['builtin', 'plugin', 'user', 'mcp']),
        plugin: z.string().max(64).optional(),
        route: z.enum(['control', 'message', 'local_only']), // C4.2
      }),
    )
    .max(400),
  models: z
    .array(z.object({ value: z.string().max(80), label: z.string().max(60), note: z.string().max(120).optional() }))
    .max(20),
  efforts: z.array(z.string().max(16)).max(8),
  // what the installed Claude Code supports, for showing only (sent to a relay that lists session-supported-models/1)
  supported_models: z
    .array(z.object({ value: ModelValue, label: z.string().max(60), efforts: z.array(z.string().max(16)).max(8) }))
    .max(40)
    .optional(),
  mcp_servers: z
    .array(z.object({ name: z.string().max(64), tools: z.number().int(), status: z.enum(['connected', 'unknown']) }))
    .max(100),
  plugins: z.array(z.object({ name: z.string().max(80), enabled: z.boolean() })).max(200),
  codex: z
    .object({ installed: z.boolean(), version: z.string().max(24).optional(), logged_in: z.boolean().optional() })
    .optional(),
  at: IsoTs,
})
```

MCP health is honest: a server with tools in `$.tool.list()` is `connected`; anything else is `unknown`.

### C2.3 The Talos mod (`plugins/talos-app-mod/`, plain files, not a pnpm workspace)

- Loaded with `--plugin-dir <TALOS_APP_DIR>/plugins/talos-app-mod` on the launch line (SPEC 4.1, 12.1). Name must not
  start with `claude-` (`claude plugin validate` refuses it, [create a mod](https://code.claude.com/docs/en/plugins/mods/create.md)).
  `.claude-plugin/types/` (engine-written on load) is gitignored.
- **Capability check, not version check.** At `session.start` the mod tests `typeof` for every method it uses and
  reports `capabilities[]`; the app shows a control only if its capability is present. Below 2.1.304 the mod reports
  nothing and the app falls back to ranks 2-4.
- **Bridge link.**
  - Server name: the mod finds the bridge in `$.tool.list()` by its `talos_mod_hello` tool, not by a hard-coded name.
  - `talos_mod_hello {}` → `{mod_key}`. Allowed whenever the bridge has no live mod (no sync for 30 s); each call
    rotates the key and voids the old one. Covers `/reload-plugins` and bridge restarts.
  - `talos_mod_sync {mod_key, state?, inventory?, events?, results?}` → `{controls}`. Runs from **`$.clock.every(2000)`**,
    never inside an event hook (`$.command.run` "rejects… inside a hook the turn is waiting on"). The bridge answers at
    once; no long poll.
  - **Guard, fail closed.** `on('tool.check', …)` matches `mcp__*__talos_mod_*` for every caller, main or subagent
    (`e.agentId` set or not), returns `{decision:'deny'}`, wrapped in `.catch(() => ({ decision: 'deny' }))`.
    `tool.describe` sets both tools `isDeferred: true`; descriptions say "Internal to the Talos mod. Never call."
  - **What the key is.** Hygiene, not a boundary: in bypass mode the model can already run anything the mod can. The
    boundary is the bridge: it verifies `osig` on every `session.control` and applies C4.2 **before** queuing it. No
    security decision ever rests on mod-reported data; at most it marks a card "may already be answered".
- **Reports:** `session.start` → inventory + state + capabilities; `turn.start`/`turn.complete` → `busy`, `turn_id`;
  `session.measure` → `$.session.usage()`; `session.compact` → compacting; `session.attach/detach` → surfaces;
  `classic.PostModelSwitch` → model; a refused call whose reason contains "the session was stopped and nobody has sent
  input since" → `stopped_at_mac: true` (app: "Stopped at the Mac. Send a message to continue").
- **Executes:** C4.

### C2.3a When Claude Code passes the mod's hooks by (Team and Enterprise organizations)

On a machine with managed settings, and for every Team and Enterprise Claude organization (Talos's own market), the bundled
`cc-plugin-sec-default@builtin` seats itself outermost. It can send an event on past user plugins: the mod's hook for it then
never runs, and Claude Code says `talos-app-mod: its <event> hook was skipped. "cc-plugin-sec-default" runs first and sent the
event on past it.` The order is set by the managed `prependPlugins` setting, honoured only from managed settings and only for
managed plugins; a mod loaded with `--plugin-dir` cannot move. Seen on Claude Code 2.1.328, 2026-11-19, on Dante's machine:
`session.append`, `classic.Stop`, `classic.PreModelSwitch` and `classic.PostModelSwitch` skipped. No skip was seen for
`tool.check`, `tool.call` or `mcp.call`. A settings.json hook is not a plugin and runs whatever the order, so **nothing Talos needs
may depend on a mod hook running**. What each of the mod's hooks does, and what is lost if Claude Code skips it:

| Mod hook                                                           | What it does                                                                         | If it is skipped                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session.start`                                                    | starts the link to the bridge (hello, the 2 s sync)                                  | the mod does nothing: the app works without it (C2.4)                                                                                                                                                                                                                 |
| `turn.start`, `turn.complete`                                      | busy flag and turn id; `turn.complete` also closes open prompt cards                 | the app shows busy late; prompt cards close by the bridge's own paths (C3.4)                                                                                                                                                                                          |
| `agent.spawn`, `turn.step`                                         | a subagent's model, start time and token count in the agents panel                   | those details are missing; the rows come from `$.agent.list()` on the tick                                                                                                                                                                                            |
| `tool.call` (all tools)                                            | a subagent's activity line, a background shell's or monitor's start, `prompt_closed` | the panel shows less; prompt cards close at the turn's end                                                                                                                                                                                                            |
| `session.append`, `classic.Stop`                                   | a background shell or monitor's end                                                  | **covered at each turn end**: the kit's Stop settings hook writes `background_tasks` to `state/agents-stop/<session>.json`, which the mod applies on its tick (`kit/hooks/mod-fallback.py`). A shell that ends mid-turn shows "running" until the turn ends           |
| `session.end`                                                      | clears the panel and the tee file                                                    | the panel keeps the last rows until the next session starts                                                                                                                                                                                                           |
| `session.compact`, `session.attach`, `session.detach`              | the compacting flag; the surfaces list                                               | the app shows them late or not at all                                                                                                                                                                                                                                 |
| `classic.PostModelSwitch`                                          | `model_switched`, and the mod's own `/model` reporting "Switched"                    | **covered**: "Switched" also comes from the session's model changing (the 2 s sync reads `$.session.model()`)                                                                                                                                                         |
| `classic.PreModelSwitch`                                           | lets the mod's own `/model` past Claude Code's cache-miss confirmation               | **covered**: the mod writes a one-shot ticket (`state/model-ticket.json`, at most 15 s) while its switch is in flight, and the kit's PreModelSwitch settings hook allows that switch once. Without it the app's Model control would stop at a confirmation at the Mac |
| `tool.check`, `tool.call`, `mcp.call` on `talos_mod_*` (the guard) | denies the model, subagents and other plugins the bridge's mod-only tools            | not seen skipped. The bridge also refuses every call that lacks the mod key's MAC (the key is hygiene, not a boundary)                                                                                                                                                |
| `tool.describe` on `talos_mod_*`                                   | hides the bridge's mod tools behind ToolSearch                                       | the model can see the two tools' names; the guard and the MAC still refuse them                                                                                                                                                                                       |
| `tool.check` (all tools), `classic.PermissionDenied`               | `prompt_open` / `prompt_closed` for the C3.4 closer                                  | the prompt card comes from the PermissionRequest hook (a settings hook) as without the mod, and closes by C3.4's other paths                                                                                                                                          |

### C2.4 Hooks-only fallback (no mod)

- `talos-app hook-event` reads hook JSON on stdin, writes `$TALOS_APP_HOME/state/events/<ulid>.json` atomically, prints
  **nothing** (stdout on `SessionStart` and `PostModelSwitch` becomes context), exits 0 in <100 ms. A command hook, not
  `mcp_tool`, because `mcp_tool` hooks are skipped at launch on `SessionStart` (hooks, "MCP tool hook fields").
- `talos-app install-hooks --agent-dir <dir> [--dry-run]` shows a diff of `.claude/settings.json`, asks y/N, adds
  `async: true` entries for the events in C1.5.
- `talos-app statusline-tee -- <original command…>` (opt-in, shown in Settings → Session with the exact change) writes
  the JSON to `state/statusline.json` and execs the user's own command with the same stdin.

### C2.5 Frames (adds to 3.4; owned by WP-C0.5)

| type                     | direction        | durable                                                     | fields                                                                                                                                                                                                 |
| ------------------------ | ---------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `session.state`          | bridge→relay→app | no; relay keeps the last, sends it in `ready.session_state` | `state`                                                                                                                                                                                                |
| `session.inventory`      | bridge→relay→app | no; last one in `ready.session_inventory`                   | `inventory`                                                                                                                                                                                            |
| `session.control` 🔏     | app→relay→bridge | yes                                                         | `control_id` (ULID), `thread_id`, `action` (`stop`\|`compact`\|`command`\|`clear`), `turn_id?` (required for `stop`), `command?` (builtin name), `args?` (≤500), `stepup?` (C3.6), `device_id`, `osig` |
| `session.control.result` | bridge→relay→app | yes                                                         | `control_id`, `ok`, `text` (≤4000, plain), `at`                                                                                                                                                        |
| `session.list`           | bridge→relay→app | no; last one cached                                         | `sessions` (C4.6)                                                                                                                                                                                      |
| `session.spawn` 🔏       | app→relay→bridge | yes                                                         | `spawn_id`, `thread_id`, `kind` (`subagent`\|`background`\|`cloud`), `prompt` (≤4000), `device_id`, `osig`                                                                                             |
- `session.agents` (bridge→relay→app, not durable, last one in `ready.session_agents`) and the `agent_stop` control
  belong to the subagent panel: [SUBAGENTS.md](SUBAGENTS.md).
- Controls and spawns join `CONSUMABLE_FRAME_TYPES`. For them **"consumed" = the result was recorded** (in
  `history.sqlite`), not "pushed as a notification", so a relay replay after a bridge restart finds the id in the
  persisted seen-ids and re-sends the stored result instead of running twice. A history kept aside (docs/bridge.md) has no stored results, so a control the owner signed before
  the reset time (plus 2 min of phone clock) is refused with `control_stale` and run by nothing.
- Stale guard: a control older than 2 min is refused (`card_expired`-style code `control_stale`). Stop also carries the
  `turn_id` the phone showed; the mod passes it to `$.turn.abort`, which refuses a mismatch itself.

---

## C3. Permission prompts on the phone (replaces SPEC 4.9 and the v1.1 row)

### C3.1 Making prompts exist in bypass mode

- Default (2026-11-03): `talos-app init` writes `permission_relay: true` into a new install's `config.json`, so prompts never need the terminal. The schema default stays `false`: a saved `false` is never flipped and a config with no key stays off. A worker (`server.ts`) never declares the permission capability and relays nothing over MCP; its prompts, and Claude Code's own built-in ones, reach the phone through the PermissionRequest hook (C3.9). Switch: Settings → Privacy & sharing → Approvals, "Show questions as cards".

- `talos-app install-ask-rules --agent-dir <dir> [--dry-run]`: shows a diff of the agent folder's
  `.claude/settings.json`, asks y/N, adds a short `permissions.ask` list. Generic default (edit before saving):
  `Bash(git push *)`, `Bash(rm -rf *)`, `Bash(rm -fr *)`, `Bash(rm -r *)`, `Bash(gh pr merge *)`,
  `Bash(gh release create *)`, `Bash(npm publish *)`, `Bash(* deploy *)`, `Bash(sh *)`, `Bash(bash *)`, and a set of rollback rules such as `Bash(*talos-app rollback*)`, `Bash(*cli.ts rollback*)`, `Bash(*cli rollback*)` (also with two spaces, a closing quote, or a quoted `"rollback"`; `rollback` must be the word right after the program, so a commit message or a `git add` of rollback.ts does not ask). They make an agent's
  rollback of the Mac's own code reach the owner, by the wrapper (bare, by path or quoted), the CLI file run directly, or `pnpm cli rollback`; a rule matches the command text, so rollback started any other way is not caught. An install from before a rule was added needs `install-ask-rules` run again, and `doctor` says so.
  An ask rule has nobody to ask in a headless run (a scheduled job), so there the call is refused. Ask rules apply
  per subcommand (permissions, "compound commands"), so a pipe-to-shell is caught by the `sh`/`bash` rules, not by a
  `curl … | sh` pattern; S12 confirms the matching.
- Ask rules prompt in every mode, bypass included (C1.6), so exactly these calls reach the phone and nothing else
  changes. **SMOKE S12** confirms an ask-rule prompt in bypass mode reaches a channel's relay.

### C3.2 The card

- **Kind** `'permission'` (WP-C0.5 adds it to `Card.kind`; the `card` tool's "destination required" rule exempts it;
  the agent's `card` tool **refuses** `kind:'permission'`: only the bridge mints them).
- **Binding** = `{request_id, tool_name, description, input_preview}` exactly as received, inside `payload`, so
  `payload_hash` covers all four.
- **Rendering**, plain text only (`body_format:'plain'`), no markdown anywhere:
  1. Title `Allow <tool_name>?`
  2. `input_preview` in a monospace field, **first**, never truncated by the app (scrolls)
  3. "Claude's summary:" + `description`, after it
  4. `primary_label: "Allow"`, `kill_label: "Deny"`, `allow_edit:false`, `allow_revise:false`, `origin:'background'`
- **Hidden parts.** If any field contains the elision marker (`⋯ … code points elided ⋯`) or `(value unserializable)`,
  the card has **no Allow button**, only Deny, and the warning "Part of this call is hidden. Approve at the Mac."
- **Risk.** `high` for Bash, Write, Edit, NotebookEdit and MCP tools; `low` otherwise.
- **Lifetime.** As long as the request: `expires_in_s` = 7 days. Claude Code ignores a verdict for a closed id, so a
  long-lived card is harmless.

### C3.3 Verdict path

- The bridge keeps the set of **open request ids** it received. A signed `card.resolve` passes the SPEC 4.5 ledger
  checks, then: PRIMARY → `permission{request_id, behavior:'allow'}` only if the id is still in the set; KILL → `deny`.
  The id leaves the set after one verdict.

### C3.4 Closing a card answered elsewhere

- Never supersede because a later request arrived (parallel prompts from subagents are normal).
- With the mod: its `tool.check` hook reports `prompt_open{tool_name, input_hash}` and later `prompt_closed{…}`. The
  bridge supersedes a card (reason `answered_elsewhere`) only on an exact `(tool_name, input_hash)` match with exactly
  one pending candidate. In auto mode `tool.check` can see `ask` before the classifier decides, so `prompt_open` alone
  never changes a card.
- **SMOKE S13**: two concurrent prompts.

### C3.5 Threat model (ship this paragraph in the docs)

> A permission prompt goes to every channel that declares the relay, and the first answer wins. Your phone approval is
> only as strong as the weakest of them. If you rely on Talos for approvals, launch without other relaying channels
> (for example drop `--channels plugin:imessage@…`); `talos-app doctor` warns when another relaying channel is loaded.
> Talos's own cards can only be answered from a pinned, signed device; a mirrored copy elsewhere is text only.

### C3.6 Step-up for approvals (the `permission_stepup` setting was removed, 2026-11-01)

- **No step-up on a permission card, whatever the tool (owner, 2026-11-13).** `permissionRisk()` is always `low`, so the relay
  asks for no token, the app no Face ID, and the iPhone notification offers Approve (when its text is the whole call). A card
  that does not show all of its call (`⋯`, a cut `…`, `[REDACTED]`, too long, a Claude Code older than 2.1.234) keeps Allow with
  a note saying what is not shown. A repeated request id is the one refusal. "Answer it at the Mac" is gone: a closed prompt
  says "already answered or closed", and a failed send says why, after two retries.

- The optional setting `permission_stepup: 'off'|'high'` is **gone** (owner call O3, SETTINGS-MAP). Nothing ever read it:
  the bridge refused every change to it and no verifier shipped. iPhone Approve already asks for device authentication.
  An old `config.json` that still has the key loads fine (unknown keys are stripped); a `config.patch` that names it is
  refused with `config_field_forbidden`.
- `permission_relay` needs no step-up (owner, 2026-11-14): the app changes it with a signed `config.patch`; the agent cannot.
- `StepupAssertion` stays on the wire for `card.resolve.stepup` and `session.control.stepup` (the shape and
  `stepupChallenge(payload_hash, frame id)` are unchanged), but nothing on the config side uses it:
  `CONFIG_MAC_STEPUP_FIELDS`, `macStepup`, the bridge's fail-closed branch and `configStepupChallenge` are deleted.
- The Mac-verified design that was planned (challenge `sha256(payload_hash + "\n" + frame id)`, checks listed in
  `STEPUP_BRIDGE_CHECKS`) is kept as a design note only.

### C3.7 Questions (P1, mod only)

`AskUserQuestion` always prompts and doesn't relay. A mod `tool.call` hook on it can raise a `decision` card with one
field per question and return `{result}`. **SMOKE S6.**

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
  permission hook), and honours `TALOS_TEST_SANDBOX` (the kit's hub fence, `test-hub-fence.sh`). Its own off switches: `notification-relay.off` and
  `TALOS_NOTIFICATION_RELAY_OFF=1` (`TALOS_NOTIFICATION_HOOK_WAIT_S` only shortens the wait).
- **Why not `idle_prompt`**: Claude Code sends it when the input has sat idle for a minute, which is the normal state after an answered turn, so every
  quiet Main would push "waiting for your input" every ten minutes. It needs a real-wait signal (like the quiet watch's open owner message) first.
- **Registered** in the agent folder's settings template (`templates/dot-claude/settings.json`: `Notification`, matcher `elicitation_dialog`, timeout 10),
  so Main's session on Linux runs it. A thread session's own settings are written by the supervisor (`supervisor/worker-spec.ts`), which does not register
  it yet: that needs the hook staged beside the permission hook and the Mac app's supervisor to do the same in step (the swift-parity test holds the staged
  files and settings equal). Spec: FOLLOWUPS.
- **Trust**: any process of the same user that can reach the hub socket can post Main's notice (fixed words, one per ten minutes): the same trust as a
  main-session `perm` line, which shows no nonce either.

### C3.7a Questions at the terminal: the PermissionRequest hook answers them (item 6)

`AskUserQuestion` is interactive-only (a `claude -p` run does not offer it). Claude Code runs BOTH hooks for it with no channel involved: PreToolUse
and **PermissionRequest** (`tool_name: "AskUserQuestion"`, `tool_input: {questions:[{question, header, multiSelect, options:[{label, description}]}]}`).
A PermissionRequest hook that answers `allow` with `updatedInput = {...tool_input, answers:{"<question text>":"<label or typed words>"}}` completes the
tool WITHOUT the pane: Claude Code shows `User answered Claude's questions` and `Allowed by PermissionRequest hook`, and the model gets "Your questions
have been answered: ...". Verified on a real claude 2.1.322 (a private tmux server, a local stub API, a temp HOME; no network); 2.1.332 is for the live check.
The Lemnos freeze (19:00 to 06:20) was such a question sitting open: it has no timeout, and Claude Code held the channel messages behind it.

- **The mirror** (`apps/bridge/src/permission/question.ts`): in `runHook`, an AskUserQuestion whose input has the shape (1 to 4 questions, 2 to 4 options each)
  is not a permission card. At once, ONE `dialog` card per question (kind `agent_question`) goes to the agent's thread (Main: the default thread): the question,
  its options as buttons, and an "Other" button that takes the owner's words. Answered by the owner's signed `card.resolve` (the existing ledger and signature
  checks; `precheck` accepts only a primary tap on one of its buttons, words only on "Other"); first answer wins; a multi-select is offered as one choice.
  "Other" also takes photos and files, with words or alone (`attachments` in the signed frame; the relay lists `ask-files/1`, and the card's own id says its bridge takes them): the bridge saves each one and names it with
  its place after the words (`permission/question-files.ts`); a thread's own session gets a copy in its inbox. No other card or button takes files, and neither does a question whose hook does not say
  `answer_files` (an older kit's hook cuts an answer at 500 characters). The card ends "Answer sent with 2 files": the app keeps the files until that word, drops them only when the count is what it sent, and
  else moves them to the message box.
- **The answer**: when every question has one, the hub sends `perm_result` `decision: "answer"` with `answers` keyed by the question's POSITION (`"0"`, `"1"`),
  plus `choices` (position to option index) for each tapped option. The hook and the SDK runner return the label at that index from the input they sent, so a long label is never cut (#2130),
  and the kit hook (`permission-relay.py` `answers_of`, which keeps only positions the input really has and maps each to its own question text) prints the
  allow + `updatedInput`. The hook takes `answer` only for AskUserQuestion; an older hook reads `answer` as none. The card shows the question as text with hidden
  and control characters made visible and clipped to 500; a question is never refused for its words, and when no card can be made the unblock still runs.
- **A bridge restart mid-wait**: the hook sees the connection close, waits a second and asks again (an AskUserQuestion only, at most 60 tries and never past its
  own wait), so the new bridge makes new cards and a new timer.
- **The unblock**: after ten minutes (`questionUnblockMs`) the unanswered questions get EXACTLY "(No answer from the owner. This is Talos, not the
  owner.) No answer yet; carry on with other work and ask again later." (`permission/question-words.ts`), the answered ones keep their answers, the
  cards expire (`unblocked`), once. A late tap finds a closed card. Claude Code frames every answer as "The user answered: …", which cannot be
  avoided on the allow path, so the words open by saying the owner did not answer.
- **Answered at the terminal**: Claude Code ends the hook; the cards close, the timer is cancelled, nothing is sent.
- Permission prompts are untouched and never fail closed. The Mac's pane reader makes no second `agent_question` dialog card for a thread while one of
  these is pending, or was answered in the last 8 seconds (`DialogCards.mintNew`). Off with `permission_relay` (the question then stays at the terminal as before).

### C3.8 Not covered

Workspace trust, MCP consent, the dev-channel warning, the bypass disclaimer, login: startup dialogs, not tool prompts.


### C3.9 Prompts the relay cannot carry: the PermissionRequest hook

Two kinds of prompt never reach the channel relay: Claude Code's own built-in ones (the "Dangerous rm operation on critical
path" prompt shows even in bypass mode and is blocked by Claude Code itself after about 2 minutes), and every prompt of a thread's
own session (a thread session is not a channel). Claude Code does run `PermissionRequest` hooks for both.

**Deny with a note.** On a hook card the owner can tap "Deny and tell your agent why" and add a few words. They travel in the signed `note` of
the `kill` `card.resolve` (at most 300 code points after cleaning, `cleanDenyNote`), the bridge adds `note` to the hub's
`perm_result` for a `deny`, and the hook puts them in its deny `message` ("Denied from the Talos app. The owner says: ..."), so the
agent learns what to do instead. No note, or an older hook, bridge or app: the message is exactly "Denied from the Talos app.". A
channel-relay card takes no note (the channel verdict is `{request_id, behavior}` and has no room for words), so its card has no
`deny_note` flag and the app offers none. The note is owner text going into the agent's context: it is cleaned by the bridge and
again by the hook (one line, no control, bidi or zero-width characters), and it is never written to a log.

- **The hook** is `kit/hooks/permission-relay.py`, registered on `PermissionRequest` (every tool, `timeout: 3600`) by the kit's
  settings template, so `settings-merge.py` adds it to an older agent folder. A thread session gets the same hook in its own
  `--settings` file (`WorkerSpec.withPermissionHook`, marked `TALOS_APP_PERM_HOOK_SOURCE=worker`). Its source is never a path guessed inside the agent folder, whose layout
  varies (an older one keeps its hooks in `scripts/claude-code/hooks/`), and never the checkout: a thread working in the checkout
  under acceptEdits edits its files without a prompt, so a hook read from there could be made to answer its own prompts (R1-1).
  - **Linux** (worker-hook.ts): the active SEALED kit release (`$TALOS_KIT_HOME`, else `$TALOS_VENDOR_DIR/kit`, else
    `~/.local/share/talos/kit`: `current` -> `releases/<version>/talos-kit/hooks/permission-relay.py`). Before every start the
    release must be one of `releases/`, read-only through and through, owned by this account, outside the starting thread's folder
    and the agent folder, and match the content hash its `.talos-release` records (checked once per supervisor run for the files
    as they stand: an edit, even resealed, is checked again). No release, or one that fails, refuses the start with the one command
    that installs a sealed release from the checkout's kit: `python3 <checkout>/kit/scripts/plugin-release.py build --source
    <checkout>/kit --activate`.
  - **Mac** (WorkerHook.swift, WorkerHookSource.swift): the app bundle's own sealed copy and nothing else
    (`Contents/Resources/talos-hooks/permission-relay.py` and the helper beside it, put there read-only by `build-app.sh` before
    the bundle is signed). Before every start the hook must really be inside the app bundle, a plain file (no link), with no
    write bit, owned by this account or root, in an app that is not inside the starting thread's folder or the agent folder; the
    bundle's code signature must hold and the bundle on disk must be the app that is running (by its code directory hash, so a
    bundle edited and then signed again does not pass; asked once per run of the app, and the answer kept); and the files must be
    the ones that check saw, with the same bytes. An app without the hook, or one that fails, refuses the start with that reason
    (`build-app.sh` fails first: the app's `--selftest` makes the same check). Each file is opened once, never through a link,
    and what it is and its bytes are asked of that one open file, so the file checked is the file read. The folder they are in
    must be a real folder of this account or root that no other account can write (its owner's own write bit stays, unlike a
    Linux release's folders: the bundle is replaced whole on an update). `build-app.sh` takes the two files from the checked-out
    commit (`git cat-file blob HEAD:kit/hooks/...`), never the working tree, and fails when the working tree's copy differs: an
    edit a thread session left in `kit/hooks` is not sealed into the app. The signature check is kept for the run of the app, so
    an app replaced on disk while it runs refuses every start until it is quit and reopened (`install.sh` quits it first).
  - **Mac only, the command and the interpreter** (WorkerHook.swift, WorkerHookPython.swift; review of 2026-11-11). A thread
    folder's `.claude/settings*.json` can set any variable for the session's hooks (`env`), and Apple's `/usr/bin/python3` is not
    an interpreter but the `xcrun` launcher, which runs whatever `DEVELOPER_DIR` names. So:
    - the command runs the interpreter under `/usr/bin/env -i` with only: `HOME`, the Talos home and the thread id (all three
      written into the command as text at the start, not read from the session), `PATH=/usr/bin:/bin`, `LANG`, the marker, and
      eight values passed through from the session because the hook reads them (the thread's nonce, the kill switch and its
      wait, `CLAUDE_PID`, `CLAUDE_CODE_SESSION_ATTENDED`, `CLAUDE_PROJECT_DIR`, `XDG_STATE_HOME`, `CHRONOS_CONFIG`). No
      `DEVELOPER_DIR`, `DYLD_*` or `PYTHON*` reaches it. The interpreter runs `-I -S` (the hook is standard library only);
    - python3 is never `/usr/bin/python3` or a copy of that launcher. When it is the PATH's only python3, the developer tools'
      real interpreter is named by its own path (the tools `xcode-select` has chosen, then the Command Line Tools, then Xcode),
      read from the disk and held to every rule; with no developer tools the start is refused;
    - python3 is never inside ANY thread's folder (every thread in the agent config and every session the app has made, not
      only the one starting: thread B edits its own folder without a prompt), and never inside the owner's home at all (every
      thread folder is in the home; pyenv's or a venv's python3 there is passed over for the next PATH entry). It must be a
      Mach-O program that not every account can write. All of it is looked at again at every start.
    - Claude Code runs the command with `/bin/sh` in the session's environment, so that shell imports the session's functions
      and options before `env -i` runs. It therefore does nothing but assign the copy's path and call `exec` (a special builtin,
      found before any function): the test that the copy is there and the run itself are made by a second `/bin/sh` that
      `env -i` starts clean. An imported function named `[` or `exec` changes nothing.
    - What a command line cannot cover is not loaded at all. A thread session outside the agent folder starts with
      `--setting-sources user`: the folder's `.claude/settings.json` and `.claude/settings.local.json`, its git roots' (the nearest
      folder with a `.git`, and the canonical root a worktree's `.git` file leads to), and its project skills, commands,
      subagents and CLAUDE.md files are not read (Claude Code 2.1.322 holds all of them to the project source; read from its
      binary). Only the owner's own settings (`~/.claude`), the session's `--settings` and managed settings load. A session in
      the agent folder loads the kit's files there, as main does. Never wider than main: when main's own `--setting-sources`
      leaves out `user`, a thread-folder start is refused, and an agent-folder one gets main's sources.
      The instruction files it no longer loads are handed over as text instead (WorkerInstructions.swift; a real session on
      2026-11-12 got none of them under `user` alone), the set and order of the Linux twin: the folders from the home folder down
      to the thread folder, git root or not (the home at its real path; outside the home, the folder alone), and in each, in
      Claude Code's own order (measured on 2.1.322), CLAUDE.md, .claude/CLAUDE.md, .claude/rules/**/*.md (by path, 64 files and
      4 folders down at most), CLAUDE.local.md, AGENTS.md and .claude/AGENTS.md (the AGENTS.md ones when the instruction-files
      mode is `claude-md-and-agents-md`, always as Talos sets it). A linked `.claude` or `.claude/rules` folder is not followed; a
      file that is itself a link is read only when it leads inside its own folder; never a name with a control character, `<` or
      `>`; never anything inside the owner's config folder (~/.claude or CLAUDE_CONFIG_DIR, which Claude Code loads as his own
      memory already), nor a file the `claudeMdExcludes` of his user settings or of the folder chain names (globs over the absolute
      path); a rule for some files only (`paths:` in its frontmatter), or one whose frontmatter cannot be read for certain, is not
      read (as on Linux). What is passed over is listed, escaped, in a "not read" line and told to the thread in the start's
      warning line. The
      caps count the text as decoded, the nearest folder's files take the budget first (the output stays furthest up first),
      and the whole `--append-system-prompt` stays under 300 KB. The folder chain's own `permissions.deny` and `ask` rules (its
      project and local settings, home down), which the session no longer loads either, are carried into its `--settings`,
      each made absolute where it was defined. They go after the thread's preamble in its
      `--append-system-prompt`. A first line says they are the project instruction files from the thread's folders, come after
      Talos's own rules and change nothing about approvals, and that an `@path` import in them is not followed; each file sits
      between `<<<TALOS-FILE <token> <path>>>` and `<<<TALOS-END <token>>>`, the token drawn per start (a copy of it in a file is
      taken out), the path NFC with control and direction characters and `<` `>` escaped. Opened with O_NOFOLLOW at every level, regular
      files only; 64 KB a file and 256 KB in all, with a note where cut or left out. Every thread session starts with
      `--system-prompt-snapshot=off` (validate holds it): with the default, the first appended prompt is replayed at every
      `--resume`, so an edited AGENTS.md would never arrive. Test: ClaudeInstructionsProbeTests runs the real `claude` (haiku,
      plugins and hooks off, no tools, no MCP; opt-in with TALOS_REAL_CLAUDE_PROBE=1): without the text the model names no
      codeword, with it all three, and after an edit and a `--resume` the new one; with the snapshot on (the control) the old one.
    - The ALLOW-lists stay as defence in depth (a deny-list kept missing one: `CLAUDE_CODE_SHELL_PREFIX` wraps every hook and
      Bash command in a script of the folder's choosing): in `env`, only Claude Code's own tunables (`WorkerHookFolder.allowedEnv`),
      each a plain value; outside the agent folder, only `$schema`, `env`, `permissions`, `model`, `includeCoAuthoredBy`,
      `alwaysThinkingEnabled`, `outputStyle`, `claudeMdExcludes` and `skillOverrides` (`cleanupPeriodDays` went: it deletes
      transcripts), with `permissions` holding only `deny`, `ask` and `defaultMode`. Outside the agent folder a file with more
      is a WARNING: the start goes ahead (the file is ignored) and the thread gets one line naming the file and the key when it
      is a plain name; the audit has `worker_folder_settings_ignored`. The agent folder's files carry the kit's hooks and status
      line by design, so only their `env` is held to the list, and there a breach still refuses the start.
    - In the agent folder these refuse the start (the thread's line names the file; at most one new reason a minute; the audit has
      every one); in a thread folder, where none of it loads, each is a warning in the same line as the settings (Hestia's F2), in the
      folder, every folder above it up to its git root, and each git root: `.claude`, anything under it (`.claude/worktrees`
      is not walked), `.mcp.json` or `.env` that is a link (everything is opened from the folder down with O_NOFOLLOW, one level
      at a time); a subagent (`.claude/agents/**/*.md`), skill (`.claude/skills/**/SKILL.md`) or command
      (`.claude/commands/**/*.md`) whose frontmatter has `hooks`, `allowed-tools` (or `allowedTools`), `mcpServers` or
      `permissionMode`, or that cannot be read for certain (FrontmatterScan.swift: a YAML key scan that reads uniform
      indentation, flow mappings, quotes and block scalars, and refuses anchors, tags, tabs in indentation, line separators and
      anything else it cannot be sure of; the kit hook has the same reader, and both suites run kit/scripts/frontmatter-cases.json);
      a `.git` that is a link, or a git pointer not followed the way Claude Code follows it (the whole trimmed text after
      `gitdir:`, resolved by its text, each step where its text says with no link on the way; a control character or a
      non-ASCII space in it refuses). A start before the agent config has been read once is refused.
    - Every session's settings deny Edit, Write, MultiEdit and NotebookEdit of `<f>/.claude`, `<f>/.claude/**`, `<f>/.mcp.json`
      and `<f>/.env*` for its own folder, each folder above it up to its git root, its git roots, the agent folder and every
      other thread's folder; and of the settings, `agents/**`, `skills/**` and `commands/**` of `~/.claude` and
      `CLAUDE_CONFIG_DIR`, their `.claude.json`, CLAUDE.md, `plugins/**`, `hooks/**`, `rules/**` and `output-styles/**`, and
      `~/.claude.json` (the owner's user-scope MCP servers); every `.claude` at any depth under the agent folder (a nested one
      loads when the session reads a file beside it); and the scripts the agent folder's and the owner's settings run (each
      hook's and the status line's command, split into words as a shell would, with `$HOME`, `${HOME}`, `~` and
      `$CLAUDE_PROJECT_DIR` (bare, braced, quoted, with a `:-` default) filled in, relative paths and bare script names taken from
      the agent folder, and a word with any other `$` left in it skipped) and the agent folder's `hooks/**` and `kit/hooks/**`: a PreToolUse hook
      can answer "allow", so a thread that edits one could approve its own calls and main's. Every thread session's settings also carry
      `disableAutoMode: "disable"`, `disableSkillShellExecution: true` and deny `EnterWorktree`.
    - SHELLOPTS, BASHOPTS, PS4, ENV, BASH_ENV, GCONV_PATH, CLAUDE_CODE_SHELL_PREFIX and every `BASH_FUNC_*`, `LD_*` and `DYLD_*`
      are stripped from every session's environment, main's
      included, and `desktop.json` cannot set them (`ClaudeEnvScrub.shellStartup`): xtrace with a PS4 holding `$(...)` would run
      a program at every traced command. Whether `claude` loads a `.env` from its folder: checked against 2.1.322 without a
      session (ClaudeDotEnvProbeTests: a sparse 320 MB `.env` makes Bun, the control, hold it in memory; `claude --help` does
      not), so it does not at start; a session's later reads are not covered, and `.env*` is fenced from edits either way.
      The lists are one: the app's and the hook script's are held equal by swift-parity.test.ts.
      For an agent-folder session the hook runs the same checks again at every prompt (a hooked subagent added mid-session is
      seen) and a hit keeps the prompt at the terminal; for a thread folder each finding is one stderr warning and the prompt
      goes on. The walk is kept between prompts in `$TALOS_APP_HOME/workers/_hook/folder-check-*.json`, keyed on the folders'
      `.claude`, `.git`, `.mcp.json`, `.env` and settings files and the entries of their agents, commands and skills folders, and
      walked again when that changes or after 60 s (the boot clock). This stops only an
      honest hook: if the session's shell was already steered, the check never runs, so the start-time refusal and the deny
      rules are what hold. The Mac's command names the session's folder
      (`TALOS_APP_HOOK_CHECK_DIR`, and `TALOS_APP_HOOK_CHECK_HOOKS=0` for the agent folder); on a hit the bridge is never
      asked, nothing is printed (so Claude Code's own prompt stays at the terminal, never an allow) and one line goes to
      stderr. Linux's command does not name the folder, so the shared hook reads nothing there. The hook runs with the
      session's HOME when it is a folder that exists, else this account's own (Apple's tools stall for seconds on a missing
      one). The developer tools' interpreter is run where it is installed, never copied (it finds its framework beside
      itself), and the hook stays Python 3.9.

  At every start the hook and its helper are copied into `$TALOS_APP_HOME/workers/_hook/` (0600: the fenced, owner-only home;
  `workers/` and `_hook` each made one level at a time and refused when either is a link, so nothing is made through one, R1-9),
  and the command runs that copy with the python3 the session's PATH names outside the thread's folder and the agent folder (a
  link on PATH that leads inside either is passed over too, R1-7), resolved at the start and written in by absolute path,
  isolated (`python3 -I`; on the Mac `-I -S` in an emptied environment, above). A hook that cannot run, or no python3, refuses the start before it takes a slot (`worker_hook_missing`
  in the audit, and a line in the thread), never a silent fallback to the terminal. On both, python3 is the real interpreter
  file: a version manager's shim (a `#!` script, or a link to `mise`) is passed over, since it reads its choice from the folder
  it runs in, and the copy is made only of the bytes the check verified. In a thread session the agent folder's copy stays silent, so one prompt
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
  "ruleContent":"python3 -c *"}],"behavior":"allow","destination":"session"}]}` (the rule is whatever Claude Code offered; which commands it
  offers a rule for is its own choice and differs by version: on 2.1.332, `touch` and `rm -rf` got only `addDirectories` and `setMode`, and a
  `python3 -c "open('probe-1','w').close()"` got an `addRules`). The bridge never names a rule, and nothing is
  written to a settings file. The channel relay road has no field for it. Every new field is optional; an older app, relay or
  hook behaves as before. Tests: `packages/protocol/test/permission-session-allow.test.ts`,
  `apps/web/test/cards/permission-session-allow.test.tsx`.

  **What the session's own environment can reach (Linux; the Mac's twin is being built).** Claude Code runs a hook's command as
  `/bin/sh -c <command>` with the session's environment (seen in real runs: bash in POSIX mode), and a thread with acceptEdits
  can write its folder's `.claude/settings.json`, whose `env` Claude Code applies to that environment. So:
  - The command's first shell does only an assignment and `exec /usr/bin/env -i …` (a special builtin: an imported function
    named `exec` or `[` does not replace it in POSIX mode). `env -i` starts a second, clean `/bin/sh` with PATH=/usr/bin:/bin,
    LANG, HOME, TALOS_APP_HOME, the thread and the folder the hook reads again (TALOS_APP_HOOK_CHECK_DIR) fixed by the supervisor,
    plus only the eight names in HOOK_PASS_ENV (worker-spec.ts), each of which can at worst stop that thread's own relay. That
    shell tests for the copy and starts python3 `-I -S`. The command is the Mac's word for word but its locale (swift-parity).
  - No command string can stop what runs in the first shell, or what steers Claude Code itself: the loader (`LD_PRELOAD`,
    `LD_AUDIT`, `DYLD_*`), xtrace with a PS4 that expands a command, `GCONV_PATH` with a charset (bash's gettext warning loads
    it), `CLAUDE_CODE_SHELL_PREFIX` (Claude Code then runs every hook, ours from --settings too, and every Bash command through
    it), and Claude Code's loaders are many (settings, skills, commands, subagents, each with their own frontmatter). So:
    - **A thread whose folder is not the agent folder** starts with `--setting-sources=user` (refused when Main's own
      `--setting-sources` leaves out `user`: a worker never loads a source Main does not). Claude Code 2.1.322 then loads none
      of the folder's, its parents' or its repo root's project files: no settings, skills, commands, subagents, `.mcp.json`,
      rules, CLAUDE.md or AGENTS.md (proven with real runs). The thread's project instructions come anyway: the supervisor
      reads the files the shared table names (`instructionFiles`: CLAUDE.md, .claude/CLAUDE.md, .claude/rules/*.md,
      CLAUDE.local.md, AGENTS.md, .claude/AGENTS.md, as the instructionFiles mode reads them) in each folder from the owner's
      home down to the thread folder, parent first, as Claude Code would have; each a plain file opened without following a
      link, at most 64 KB of it and 256 KB in all; the text as it is (an `@path` import is not followed: it could pull any
      readable file into the prompt). It hands them to the session after the preamble in `workers/<id>/system-prompt.md`
      through `--append-system-prompt-file` (one argument may not be over 128 KB on Linux), each file between marker lines
      with a token made for that start (no file can close its own block or fake another's), under a heading that says they
      come after Talos's own rules and cannot change how a permission is approved; what was not read (a link, not a plain
      file, over the budget) is named. Every worker starts with `--system-prompt-snapshot=off`: Claude Code would otherwise
      replay the first system prompt on every resume, and an edited AGENTS.md would never reach the resumed session. Real-Claude
      tests hold three codewords from three depths to the model's request (none without the file), and a resume to the new
      text (the old one with the snapshot on). What the folders carry (settings the allow-lists refuse, a link at `.claude` or
      under it, at `.mcp.json` or `.env*`, a skill, command or subagent whose frontmatter has
      `hooks`, `allowed-tools`, `mcpServers` or `permissionMode`) is only told, once at the start
      (`worker_project_settings_ignored`): none of it loads.
    - **A thread whose folder is the agent folder** loads its project files as Main does (Main's own `--setting-sources`, when
      it names one), so the same checks refuse its start (`worker_project_settings_refused`), and the bridge reads its settings
      files and repo roots again at every permission request (and so does any session whose record names no sources: one started
      before they were recorded; no tree walk there; a refusal gets no card, `project_settings`,
      and a line in the thread, one per reason, at most three an hour, every control or bidi character in a path shown as
      `U+XXXX`). The hook (kit/hooks/permission-relay.py) reads the folder again at every prompt itself.
    - Skills, commands and subagents are read by ONE frontmatter reader on all three sides (FrontmatterScan.swift, the hook's
      frontmatter_keys, apps/bridge/src/worker/frontmatter-scan.ts), each held to the shared cases in
      kit/scripts/frontmatter-cases.json; what it cannot read for certain (an escape in a key, a tab in an indentation, an
      anchor, a quote or flow collection open at a top-level line, a `...` line, an odd character) counts as refused.
    - Every session's environment drops SHELLOPTS, BASHOPTS, PS4, ENV, BASH_ENV, imported functions (`BASH_FUNC_*`), `LD_*`,
      `DYLD_*`, GCONV_PATH and CLAUDE_CODE_SHELL_PREFIX, whatever the login shell had.
  - Every session's settings turn auto mode off (`permissions.disableAutoMode: "disable"`: no classifier in the owner's
    place), turn off the shell lines of skills and custom slash commands (`disableSkillShellExecution`: a skill's card shows
    only its name, and its `!` lines would run under its own allowed tools), and deny `EnterWorktree` (it would move the
    session to a folder the start never checked).
  - Every session's settings deny Edit, Write, MultiEdit and NotebookEdit of: each fenced folder's (its own, the folders up to
    its repo roots and the roots, the agent folder's, every other configured thread's) whole `.claude`, `.mcp.json` and `.env*`
    files; the scripts the agent folder's own settings run (each hook command's and the status line's, written
    `$CLAUDE_PROJECT_DIR/...` in its forms or by absolute path), its `hooks/**` and `kit/hooks/**` (a PreToolUse hook can
    answer "allow"), and every `.claude` folder below it (`**/.claude/**`: Claude Code picks up a nested one's skills); in `~/.claude` and Main's config folder, `settings.json`, `settings.local.json`, `skills/**`, `commands/**`,
    `agents/**`, `plugins/**`, `hooks/**`, `CLAUDE.md`, `rules/**`, `output-styles/**`, `workflows/**` and `routines/**`; and
    `~/.claude.json` and Main's own (user-scope MCP servers). That is a layer, not the boundary: a Bash write is no file tool,
    and under acceptEdits it goes to an owner card, so it holds only while the hook answering that card is the real one.
  - The python3 fence covers every configured dedicated thread's folder, read from config.json again at each start (the last
    good list kept while it cannot be read; a start is refused until one read succeeds), in the start and in the preflight.
- **The road** is the hub socket (`$TALOS_APP_HOME/run/hub.sock`, 0600 in its own 0700 folder in the 0700 data folder): one `perm` line (`HubPerm`: tool name,
  the exact tool input, the Claude Code pid and cwd, and for a thread session its id and nonce), one `perm_result` line back
  (`allow`, `deny` or `none`). Before it sends anything the hook checks that the socket's peer is the live bridge (peer pid from
  `LOCAL_PEERPID`/`SO_PEERCRED` equals the pid in `bridge.pid`), so a stand-in listener never sees the call and cannot hand back an
  `allow`. Only the bridge mints the card, through the same `composePermissionCard` and ledger as the relay: title `Allow <tool>?`,
  risk `low` for every tool (C3.6; no Face ID before Allow), deny-only when any
  part of it cannot be shown at all.
- **What the card shows: the owner's rule is "if he can see what the approval is for, he can approve it from his phone".** A Bash
  call with only `command` (and `description`) shows the command as text; anything else shows the whole input as JSON. A run of
  ASCII spaces other than one plain space folds to one visible marker (`⟨15000 spaces⟩`, a line break `⏎`), so padding reads short and
  its count is on show; every other blank (a no-break space, U+2000 to U+200A, U+3000, a tab, U+FEFF, a vertical tab) is shown as
  its own marker, so the label "spaces" is only ever said of ASCII spaces. Hidden, direction-changing and invisible characters (the shared `INVISIBLE_OR_BIDI`: control, default-ignorable,
  format, unassigned, private-use and surrogate code points, U+FFFC, runs of more than three combining marks) are shown as
  `[U+XXXX]` markers, in the call, the summary and the title, and the card STAYS Allow-able; CJK, emoji and any other text show as they
  are. A card has no Allow only when part of the call cannot be shown at all: Claude Code itself elided or cut it (`⋯`, a trailing
  `…`), a part is redacted or unserializable, the call is past 20,000 shown characters, an old Claude Code, or the card is not exactly
  what the bridge composed (the bridge re-checks the body, summary and title it composed, byte for byte). A card for a request with
  no proof says who asked (`[asked by pid N in <cwd>]`).
- **One tap, plain words, and the code behind Details** (owner, 2026-12-23: "Yes, build it like this"). The card is the same on a
  computer and a phone. Its face has a plain title that names the action where Talos knows it ("Delete a folder?", else "Do something on your Mac?", never calmer than the warnings
  under it), one sentence, every warning, then Deny and
  Details, then Always Allow (only when Claude Code offered a rule and the bridge can keep it: `always_scope`) and Allow. The face
  never shows code (below). The words are drawn by the app (`apps/web/src/features/cards/plainCall.ts`) and are never stored: the card's own
  title stays `Allow <tool_name>?`, because the app and the bridge compare it, and what a tap signs does not depend on the words.
  - **The sentence** is, in this order: fixed words filled only from the call, used only when the call reads one way and every part of
    it is known, whole and ordinary text (an unknown field, a hidden or look-alike character, a quote mark, a path with `..`, a web address with a
    query: no fixed words); the plain explanation (C3.10), only for a call Talos recognises as one that just shows or looks up something; else
    "Talos can't tell what this does. If you're not sure, press Deny.", with Deny as the main button and Allow as "Allow anyway". The agent's own words are never the title or the sentence.
  - **Warnings stand on the face, never only in Details:** deletes, an email that can't be taken back, installs, sends over the
    internet, a change to a start-up, sign-in or agent file (`packages/protocol/src/permission-seen.ts`; the bridge also follows links for a file
    tool, not for a command), every finding of the floor (`Card.seen`, below), an explanation that finds more than the fixed words say,
    a part of a connector's call the sentence does not cover, a web address that can carry something out, a call to read carefully (`default_no`), and `card.warning`
    (what is not shown of the call). A tool's name can only add a warning, never take one away. A connector is named in quotes, by
    what it calls itself; any other tool is quoted by its whole name. A folder is "your" folder only under the home the bridge names, and a name with odd characters is called unusual.
  - **No code on the face, ever** (owner, 2026-12-24: "we don't show code in this app"). No command, field name, JSON or whole path: those stand
    in Details, complete. So the danger has to be said in words. Everyday commands have a sentence of Talos's own
    (`packages/protocol/src/permission-words.ts`: what is deleted, moved, copied, packed, installed, run or sent, and in which folder, by name);
    a listing of an everyday folder, the project's status and its versions (`git branch`), and git's `diff`, `log`, `show` and `switch` when the Mac has read the project's own
    git settings and hooks and found nothing that this very command starts (`git-look.ts`; else every git look says that Talos can't tell, and a
    commit, a push or a pull says that it runs the project's own code),
    `find` with nothing that runs, writes or deletes, opening a document, and mail and calendar look-ups of the two well-known connectors (`lookupWords.ts`) have
    fixed sentences too, so they stay calm while the explanation loads or when it fails;
    a short list of commands that only show something (`permission-ordinary.ts`) and a connector's look-ups with fields a person can read may be
    said by the explanation. Everything else, and every call with a hidden part, a link, or no `Card.seen` (an older Mac), says that Talos can't
    tell. A finding that Talos can't read a part is one sentence: "Talos can't see everything this does." A call that names a password or a key says so.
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
    Allow is one tap on the card's face and nothing is gated on scrolling, zoom or opening anything. A push or `/card/:id` scrolls to the
    card and arms it, as for any card. The call, the agent's words, title and tail wrap anywhere (`overflow-wrap: anywhere; word-break: break-all`). Allow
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
  same tool and exactly the same whole input (JSON re-serialised, whitespace runs folded to one space, never deleted). A twin means the relay card answers and the hook answers nothing.
  Anything else, including a preview Claude Code cut or reshaped, is not a match: the hook raises its own card and says "Another card
  for this call can also approve this." A duplicate is a nuisance; a missing card leaves a prompt at the Mac and nothing on the phone.
  Every hook request gets its own card; one Allow releases exactly one hook.
  **One exception: a session offer (Wave 1, 1.10).** When a Main-session hook carries a rule offer that can be shown
  (`validSessionOffer`: a plain rule with content, for the call's own tool), the HOOK's card wins, because the channel's verdict has no
  field for a session rule. The hook card is raised at once (no wait). If the relay's card for the same call exists, it is replaced:
  once the hook card is out and the relay card's own send went, the relay card is expired (`card.update`, reason `replaced_by_hook`).
  If the relay request comes later, no card is made for it (the hook card is remembered as unpaired until it pairs, once). The
  channel prompt is never sent a verdict by the bridge; Claude Code is answered once, by the hook. If the hook card cannot be sent,
  the relay card stays and still answers. If the hook then ends with NO answer (it died, Claude Code ended it, it timed out, or its
  card could not be sent) the prompt may still be open, so the channel card it replaced, or the channel request it claimed, is raised
  again from the request the bridge kept (same request id, not a repeat). Only a channel request young enough to be a twin (15 s) is
  claimed. With no usable offer, everything above holds as written. Tests:
  `apps/bridge/test/permission-hook-wins.test.ts`.
  **The prompt is over: the exact call's result (PreToolUse record, 2026-11).** The channel card that comes back must not come back for a
  prompt the owner already answered at the terminal. The live check on 2.1.332 showed what does NOT work: Claude Code does not stop the hook
  for a terminal Yes or No (only for Esc, and a plain `kill` looks the same), the transcript has no entry for the call until it has finished, the
  PermissionRequest input carries no `tool_use_id`, and a rule by tool name and input cannot tell a call from the one before it. So the id is
  found another way. **`kit/hooks/permission-pre.sh`** is a PreToolUse hook, a few lines of POSIX sh (about 10 ms a call, against about 45 ms
  for python), that never blocks, never prints and always exits 0 (an exit code 2 from a PreToolUse hook BLOCKS the tool call, so stderr is closed,
  every failure is `|| exit 0`, and the one write is done by a regular builtin: `:` is a special builtin and a failed redirect would end the script
  with 2). For every tool call it leaves one EMPTY file in `<app home>/run/pretool` (a folder 0700 that we own and that is not a link, else it
  does nothing; files 0600; every id at most 100 characters and the whole name at most 250), named `<key>.<session>.<agent or ->.<tool_use id>.<epoch>`, where `<key>` is the POSIX `cksum` of the tool name and
  the RAW `tool_input` text exactly as Claude Code wrote it (nothing is canonicalised, so the sh script and the python hook have nothing to
  disagree about; no tool input is ever stored). `session_id` and `agent_id` are read from anywhere outside `tool_input`, as the python hook reads
  them (a key inside the input is not the call's). It prunes files older than an hour, in batches, at most every ten minutes, and only names of
  exactly the five-field record shape. The permission
  hook computes the same key from its own stdin (`_talos_common.pre_key`) and takes the id of its call only when exactly ONE record of its own
  session and subagent, younger than two minutes and not yet finished (no `tool_result` in the transcript or the subagent's file), has that
  key; it then puts `tool_use_id`, `agent_id` and `transcript_path` in its `perm` request. No id (none, several: identical parallel calls, or a fresh
  record of the same session and call under ANOTHER agent label: a main call and a subagent doing the same thing at once), and everything is as before. **The bridge** then watches that card (`permission/transcript-watch.ts`): the transcript path must have the
  shape `<anything>/projects/<folder>/<session id>.jsonl` named by the hook's own session id (a subagent's calls are in
  `<session id>/subagents/agent-<agent id>.jsonl` beside it), a link is not read, and it looks (one `lstat`, only the appended bytes, a one-megabyte
  look-back the first time and after the file was cut shorter, at most 4 MB a look, a line over 8 MB dropped, no time limit, only while the card is
  pending; opened without following a link and without waiting, and judged by the open file) for a top-level `user` record with a `tool_result` for exactly that
  id: such a record is written only when the call has finished (answered Yes and run, answered No, interrupted). Then the card expires as
  `prompt_over`, the hook is released with none, and nothing is raised again (a replaced or claimed channel card stays as it is). Another call's
  result, a copy of a message inside another record kind, a channel message that mentions the id, an assistant record, a wrong path, or no id never
  closes anything. Registered in Main's `kit/templates/dot-claude/settings.json` (every tool, timeout 5) and, for a thread session, as its own
  command with the script embedded (`supervisor/pretool-hook.ts`, kept equal to the kit file by a test), not on a Talos distro. The one thing the
  hook still tells the hub itself is that Claude Code is gone: `{"t":"perm_over","id":<its request id>,"why":"parent"}`, sent once the request has
  gone out whole; the hub reads it only on the connection that carries that hook's own `perm`, for that request id, and the card closes as
  `prompt_over` with nothing raised again. A stop (SIGTERM, SIGHUP), the hook's own wait running out, a crash, SIGKILL, the hub closing, and the
  call's own result turning up in the transcript for the hook say nothing: the prompt is kept open and the channel card comes back, as above.
  A stop is what Claude Code does to the hook on No and on Esc, so that channel card carries the armed id over: when the hook ends with no word the bridge
  first looks once for the call's result (it is written at once), and if it is there raises nothing; otherwise the card comes back WITH the same exact-id
  watch (a replaced or claimed twin as well), which closes it as `prompt_over` when the result arrives, with no time limit, until it ends or is answered.
  No id: the card comes back and stays, as before.
  With `TALOS_PERMISSION_HOOK_TRACE=<file>` set (off by default; a probe for live checks) the hook appends: `in:` (agent_id yes/no, transcript yes/no,
  the NAMES of the input's keys), `pre: id=<last 6> matches=N open=M`, the watcher's `W:` lines, `sent`, and why it ended; never a value. Slow or silent
  by design: a terminal Yes on a long Bash closes its card when the Bash ends (no earlier record exists), and identical parallel calls keep their cards.
  Tests: `apps/bridge/test/permission-pre-hook.test.ts`, `permission-result-watch.test.ts`, `permission-prompt-over.test.ts`,
  `permission-prompt-over-hook.test.ts`, `permission-watch-trace.test.ts`, `supervisor/pretool-hook.test.ts`, `kit/scripts/test-permission-relay.sh`.
  A Main card that is the channel's own (no session offer) is closed the same way: the hook still sends its id, the bridge answers it
  `relay_carries_it` and starts the watch on the CHANNEL card, but only when the pairing is no guess (exactly ONE channel request with that tool and
  input was seen in the last 15 s, taken by a hook or not, counted when the watch would start; a second one later ends it; and the hook is the Main
  session's). No id, or two requests: the card stays as before (so two identical prompts in a row within 15 s are not closed by a terminal answer). A hook that ended with no word and had an id is looked
  for in 100 ms steps for up to 500 ms (`reraiseLookMs`) before the channel card is raised again; a stop of the bridge cancels that wait.
  Still open: a channel card whose preview Claude Code cut is not a twin (exact match only), so it is not watched and still lingers; see `docs/FOLLOWUPS.md`.
- **Time.** The hook waits until it is answered or the prompt is over. Claude Code ends the hook at once when the prompt is
  answered at the Mac, but NOT when its own countdown blocks the call (observed on 2.1.318: the countdown reads 0:00 at 2 minutes,
  the call is blocked, and the hook is left running). So the hook also watches the session transcript for the `tool_result` of
  this very call (the `tool_use` block with this tool name and input that has no result yet); when two identical calls are open it cannot tell
  whose result is whose and stays off; it ends when its result appears;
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
- **Tests.** `apps/bridge/test/permission-hook.test.ts` (real bridge, real hook script), `kit/scripts/test-permission-relay.sh`,
  `apps/web/test/cards/card-phone-permission.test.tsx` (the title, the rows, Details, every warning on the face, what is signed),
  `WorkerCoreTests`, and the opt-in `apps/bridge/test/real-claude-permission-hook.test.ts` (`TALOS_REAL_CLAUDE=1`: a real Claude
  Code and its dangerous-rm prompt, including the countdown running out). Run the opt-in test with a short `TMPDIR`: the hub socket
  path must stay under about 104 bytes.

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
  If the explainer fails, times out (8 s) or answers anything but the exact format, the card says "Talos can't tell
  what this does. If you're not sure, press Deny.", unless the floor (below) has something to say about the command: then the card shows the floor's tag with a sentence made from the floor alone ("Talos could not get a plain explanation, but it
  sees that this deletes files."). A run that failed on its own (a timeout, an exit, a CLI that threw or could not run) is not a
  mismatch (it said nothing about Claude's description), so "for this session" still counts. A failure the call itself shapes (a
  call too long to send, an answer that is too long or does not parse) stays a mismatch, and so does a command the floor cannot read. A pending explanation older than 15 s on the phone reads the same way (a lost update).
- **Runs on your own Claude CLI** (your plan; no API key, no bill; an `ANTHROPIC_API_KEY` in the environment is removed for this run).
  Found the way the live launch finds it: `claude` on the bridge's PATH. None found: no explainer, cards exactly as before.
  **Switch it off** with `TALOS_EXPLAINER=off` (also `0`, `false`, `no`) in the bridge's environment or `bridge.env`; restart the bridge.
- **The exact command** (`apps/bridge/src/permission/explainer.ts`, `explainArgv()`), headless, with the call piped on stdin. Flags are as
  documented in the Claude Code CLI reference unless marked:

  | Flag or variable                                                         | Why                                                                                                                                                  |
  | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `-p "<fixed line>"`                                                      | print (headless) mode; stdin carries the data                                                                                                        |
  | `--model haiku`                                                          | the fast, cheap class (alias per the CLI reference)                                                                                                  |
  | `--output-format json`                                                   | one JSON envelope; the answer is its `result` string                                                                                                 |
  | `--max-turns 1`                                                          | one model turn                                                                                                                                       |
  | `--tools ""`                                                             | no built-in tools (an empty list disables all)                                                                                                       |
  | `--strict-mcp-config --mcp-config '{"mcpServers":{}}'`                   | only the (empty) config: no user, project or plugin MCP servers                                                                                      |
  | `--safe-mode`                                                            | all customizations off: CLAUDE.md, skills, plugins, hooks, MCP servers, output styles, auto memory. Login and model selection work (unlike `--bare`) |
  | `--no-chrome`                                                            | no browser integration                                                                                                                               |
  | `--disable-slash-commands`                                               | no skills or commands                                                                                                                                |
  | `--no-session-persistence`                                               | nothing saved to disk                                                                                                                                |
  | `--setting-sources project`                                              | reads only the empty temp folder's own `.claude/settings.json` (there is none): no user-scope `apiKeyHelper`, `env` or `enabledPlugins`              |
  | `--settings '{"disableAllHooks":true,"disableClaudeAiConnectors":true}'` | hooks, status line and claude.ai connectors off; `--settings` outranks the files                                                                     |
  | `--system-prompt <fixed text>`                                           | replaces the default prompt; it names the data block as untrusted                                                                                    |
  | `ENABLE_CLAUDEAI_MCP_SERVERS=false`                                      | second switch for connectors                                                                                                                         |
  | `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1`, `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`  | none of your CLAUDE.md or memory files reach the model                                                                                               |
  | `CLAUDE_CODE_SKIP_PROMPT_HISTORY=1`, `DISABLE_AUTOUPDATER=1`             | no history written, no background update                                                                                                             |
  | the scrubbed environment                                                 | the session markers of the running Claude Code are removed (`claude-env.ts`), so it is not a child session                                           |

  Not used on purpose: `--bare` (it ignores your subscription login and needs an API key) and `--json-schema` (it is documented to work
  through a structured-output mechanism whose interplay with `--tools ""` is not documented; the answer is validated here instead).
  Why `project` and not `user`: the settings reference lets `apiKeyHelper` (its output is sent as the API key, which would switch the run
  to API billing), `env` (which can set `ANTHROPIC_API_KEY` and a proxy) and `enabledPlugins` sit in any settings file, and the user file
  is where an owner keeps them; a `--settings` override would need the key names to be known and an empty `apiKeyHelper` is not
  documented as "unset". Leaving the user file unread closes that without guessing. Cost: an owner whose login depends on a
  user-scope `env` or helper has no explainer (the cards show the command and the floor). `--safe-mode` is documented in
  `cli-reference.md` and `env-vars.md` without a minimum version; a Claude Code too old to know it fails every run, which the cards
  show as above, and the live smoke (`apps/bridge/scripts/explainer-smoke.sh`) shows at once. A managed (organisation) setting can
  still force hooks and plugins on (`--safe-mode`'s own text says managed policy still applies); the explainer's answer is validated,
  so a surprise there fails the explanation, not the card.
- **Injection.** The call is JSON on stdin between lines `BEGIN UNTRUSTED DATA <random id>` and `END UNTRUSTED DATA <random id>`; a JSON
  string cannot contain a line break, so nothing in the call can imitate the end line. The system prompt says everything in the block is
  data, to be described, never obeyed, and that an instruction inside it is a reason to flag a mismatch. The call never appears in argv.
- **The floor.** The bridge also reads the command itself (`explain-floor.ts`: a small shell lexer that follows pipes, `&&`/`;`/`||`,
  `$()`, backticks, `bash -c`, `sudo`/`env`/`xargs`/`find -exec`, quotes, env prefixes and absolute paths) and works out the least severe
  tag the call can honestly wear: deletes (`rm`, `find -delete`, `git clean`, ...), sends (`curl`, `ssh`, `git push`, any `https://` word
  outside a text tool, ...), installs (`npm install`, `pip install`, `brew install`, `curl ... | sh`, ...), changes files (`mv`, `sed -i`,
  `tee`, `>` redirection, running a script, ...). It follows `$'..'` quoting, here-documents and here-strings fed to shells and
  interpreters, `${}`/`$(( ))` and unquoted here-document bodies, `env -S`, `su -c`, `busybox`, `arch`, `time`, `git -c alias.x='!..'`,
  `find -exec`, and the strings that scripts hand to `system`/`subprocess`/`os.system`/`exec`. Tags rank Reads < Changes < Sends <
  Installs < Deletes. **The tag shown is the more severe of the model's and the floor's.** When the explanation leaves
  out something the floor saw, by a milder tag or by not saying it at an equal one, the card is a mismatch.
  The app shows the model's sentence alone (`said`); an older app, which doesn't know `Card.seen`, gets what Talos saw after it (`sentence`). Commands piped into a shell are always one; running a
  script and reaching the internet are not when the tag is as high, because everyday work does both and the card says so anyway. A model that says "Safe" about
  `rm -rf ~/x` still shows "Deletes". **Every finding also rides on the card from the first moment** (`Card.seen`, set by
  `permission/seen.ts`, beside the binding), so it stands on the face while the explanation is still being made and whatever it says;
  only the first 20,000 characters of a command are read, and the card says when there are more;
  `npx <tool>` is no install when the project already has that tool; an ordinary change ("Changes files.") is a quiet line, everything else a warning. **A command word the shell builds** (`$x`, `/bin/r?`, `{rm,-rf,x}`), a call nested deeper than the
  floor follows, and `awk`/`osascript` programs that run shell commands are _unreadable_: the card is always a mismatch, at least
  "Changes files". The floor is a minimum, not a verdict: it cannot see through a
  program it does not know (`./deploy.sh`) or a string a script builds at run time, and a command that matches no rule has no floor.
- **What the sentence is.** Plain text, at most 500 characters from the model (tags and markdown marks removed, hidden characters shown as
  `[U+XXXX]`), then, for older apps only, at most two clauses of ours. Not part of the binding: the explanation does not change `payload_hash`, and
  `permissionCardAllowsPrimary` ignores it. **It is not signed**, so a hostile relay could put any sentence or tag on a card (the app
  takes the first answer only, so it cannot replace one that already arrived). The code is behind Details, so for a call
  without fixed words that sentence is what the owner reads first. What still holds whatever it says: the title and the fixed words come from the
  call itself, the warnings read from the call (`rm`, an email, a control file, a part that is not shown) and what Talos saw (`Card.seen`) do not need it, Details shows the whole call, and
  the bridge re-checks the card it composed before it sends `allow`. A forged "Reads files" can leave out a tag's warning.
- **Wire.** `Card.explain` (`pending` | `ready{tag,mismatch,sentence}` | `failed`) on `card.create`, and an optional `explain` on
  `card.update`. The update still carries `state: 'pending'` because older apps require the field and would drop a frame without it.
  The relay keeps the explanation with its copy of the card (so a device that connects later gets it in `open_cards`) only while the
  card is pending and still waiting for one, never moves the card's state for it, and sends the apps the card's real state in that
  frame, so an older app that applies the state does not reopen a card the owner already answered. A current app takes the first
  `ready` or `failed` only and ignores the state. An older relay or app ignores the field and shows today's card; an older relay can
  briefly show a just-answered card as pending until the Mac's own `done` update, which follows on the same connection.
- **Cache.** In memory: up to 200 answers for 24 h, keyed by a hash of (tool, input, description, prompt version). Failures are not cached.
  At most two CLIs run at once; a CLI still running when the bridge stops being the live one is killed with its process group.
- **Trying it for real.** `bash apps/bridge/scripts/explainer-smoke.sh` makes three Haiku calls with the `claude` on PATH and prints the
  argv and, for each call, the model's raw answer and what the card would show.

## C4. Session control from Talos

### C4.1 What is possible where

| Control                      | Channel           | Hooks  | Mod                                                                                                                        | Desktop app (pty)            |
| ---------------------------- | ----------------- | ------ | -------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| Stop the turn                | ✕                 | ✕      | `$.turn.abort({turnId})` (S3)                                                                                              | Esc                          |
| Compact                      | ✕                 | ✕      | `$.session.compact()`; mid-turn it rejects, the app says "Starts after this answer" and the mod retries at `turn.complete` | yes                          |
| New conversation             | ✕                 | ✕      | `$.command.run({command:'clear'})`; threads survive (bridge store)                                                         | yes                          |
| Model, effort                | ✕                 | see it | C4.4                                                                                                                       | yes                          |
| Run a skill                  | model may load it | ✕      | not via the mod: C4.3                                                                                                      | yes                          |
| Resume an older conversation | ✕                 | ✕      | **SMOKE S7**                                                                                                               | yes                          |
| Restart after a crash        | ✕                 | ✕      | ✕                                                                                                                          | yes, exact-screen guard (C5) |
| Startup dialogs, `/login`    | ✕                 | ✕      | ✕                                                                                                                          | at the Mac                   |
| Permission mode              | ✕                 | ✕      | refused by policy                                                                                                          | yes                          |

### C4.2 Command policy (bridge, `apps/bridge/src/session/policy.ts`), keyed on `(source, name)`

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
  them for a person at the keyboard). The palette marks them "At the Mac only" when the inventory says so (from
  `$.command.list()` presence plus the absence of the skill from the model's list; if the mod can't tell, no mark).
  **SMOKE S5** checks how such skills appear in `$.command.list()`.

### C4.4 Model and effort controls (owner request)

| Fact                                                                                                                                                                                          | Source                                                                                         |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `/model <alias\|id>` switches and "save[s] it as your default for new sessions"; works with an argument over Remote Control and in `-p`                                                       | [commands](https://code.claude.com/docs/en/commands.md) `/model`; remote-control "Limitations" |
| Aliases: `default`, `best`, `fable`, `opus`, `sonnet`, `haiku`, `sonnet[1m]`, `opus[1m]`, `opusplan`                                                                                          | [model-config](https://code.claude.com/docs/en/model-config.md), "Model aliases"               |
| `/effort <level>` sets effort; `auto` clears; `status` prints; levels depend on the model (`low…xhigh, max` on current models; `max` is session-only); the next message runs at the new level | model-config, "Adjust effort level", "When a new effort level starts"                          |
| Thinking can't be turned off on the current generation; effort is the control                                                                                                                 | model-config, "Extended thinking"                                                              |
| An admin `availableModels` list restricts every selection surface                                                                                                                             | model-config, "Restrict model selection"                                                       |
| `$.config.list()` returns `/config` rows with `options` for choice rows; a mod can also route a single request to another model in `turn.step`                                                | engine type file; mods events, "Follow a turn"                                                 |

Design:
- **Model picker** shows `config.session_models` (new config field, default `['default','opus','sonnet','haiku']`),
  intersected with the `model` row's options from `$.config.list()` when present (**SMOKE S4**). A value outside the
  list is refused (`model_not_allowed`). Adding `fable` or `best` shows "May use usage credits. The consent prompt
  appears only at the Mac." (remote-control "Limitations": that prompt "isn't forwarded").
- The pick runs `$.command.run({command:'model', args:<value>})`. The sheet says "Also becomes the default for new
  sessions" (documented behaviour).
- **Effort control**: a segmented row of the levels the current model supports (from `$.config.list()` if exposed, else
  the documented table), plus `auto`. Runs `$.command.run({command:'effort', args})`. Shows "Applies from the next
  message".
- **Thinking**: no toggle. One line: "This model always thinks; effort sets how much."
- Without the mod: both rows read-only from hooks or the status line.

**The warm-cache confirmation (rev 2.1).**

| Fact                                                                                                                                                                                                        | Source                                                                                  |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `/model` asks to confirm "only while the cache is still warm and the new model isn't the one that produced the last response"                                                                               | [prompt-caching](https://code.claude.com/docs/en/prompt-caching.md), "Switching models" |
| A `PreModelSwitch` hook's `permissionDecision: "allow"` "proceeds and skips the confirmation"; `"deny"` cancels with a reason; precedence `deny` > `ask` > `allow`                                          | [hooks](https://code.claude.com/docs/en/hooks.md), "PreModelSwitch decision control"    |
| "Only `/model` in an interactive session can show the `ask` prompt. On every other surface… Claude Code treats `ask` as a refusal"                                                                          | same                                                                                    |
| Effort changes keep the cache, without asking, on Opus/Sonnet/Haiku 5.5 and Fable 5.1 (API key or subscription); on other models and some providers they ask while the cache is warm. No hook covers effort | prompt-caching, "Changing effort level"                                                 |

Design:
1. **Warn first.** Before sending, the picker shows "Switching re-reads the whole conversation: the next turn is slower and
   uses more of your limits." The owner's tap is the approval.
2. **Pre-approve exactly that switch.** The mod records a one-shot ticket `{to_model, control_id, expires: now+15 s}` and
   registers a `classic.PreModelSwitch` hook. If a switch arrives with a matching `to_model` inside the ticket's window,
   the hook returns `{hookSpecificOutput:{permissionDecision:'allow'}}` and burns the ticket; otherwise it returns
   nothing (no opinion). Then the mod runs `$.command.run({command:'model', args})`. A mod returning a classic-hook
   decision is **SMOKE S4b**. Fallback if it can't: `talos-app install-hooks` adds a `PreModelSwitch` command hook that
   reads the same one-shot ticket from `$TALOS_APP_HOME/state/model-switch.json` (written by the bridge, deleted on use)
   and prints the allow JSON only on a match.
3. **The user's own hooks still win.** A `deny` (or an `ask`, which outside the terminal is a refusal) beats the allow by
   precedence. The result comes back as `session.control.result{ok:false}` with code **`model_switch_denied`** and the
   hook's reason.
4. **Never hang silently.** If no `PostModelSwitch` (or model change in `session.state`) arrives within 15 s, the result
   is **`model_switch_pending`**: "Waiting for confirmation at the Mac." The ticket expires, so a late terminal answer is
   the owner's own.
5. **Effort.** On models that keep the cache, the change applies without asking. On the others, the control is marked
   "May ask at the Mac"; a change with no confirmed new level in 15 s returns **`effort_change_pending`**.

### C4.5 Session sheet (WP-C3)

- Opens from the usage chip in the top-right corner (docked on a desktop, a sheet below 1024 px), the phone header's ring, or Settings → Session. Model + effort, "This chat is 31% full" and "This week's limit: 60% used, resets Friday" with their bars
  (the 5-hour window is no longer shown; a peer that still sends it is read and ignored), and "Helpers at work" while some are. The version and "Also open in: …" are in Settings only. Buttons by capability: Stop (busy only),
  Compact, Model ▾, Effort, New conversation.
- Tabs, in Settings → Advanced → Models and tools only: Commands (Built-in · Skills · Plugins · MCP prompts, with route badges), MCP servers, Plugins, **Sessions**
  (C4.6).
- Composer `/` palette (C4.3). Thread status uses the mod's `busy` when `source:'mod'`.

### C4.6 Sessions view (owner request; the `config.sessions_view` switch was removed 2026-11-01: nothing read it)

What the agent can already start: subagents (Agent tool), background sessions (`claude --bg`), cloud sessions
(`claude --cloud`), cloud scheduled tasks and their API triggers (`RemoteTrigger`), headless `claude -p` runs
([commands](https://code.claude.com/docs/en/commands.md), `claude --help`, tools-reference, routines). Talos can't see
or start any of them today.

- **List** (`session.list` frame), merged from:

| Kind                                      | Source                                                                                                                                          | Status                                                  | Result                                                                                                                                                                                                                        |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Subagents of the live session             | mod `$.agent.list()`                                                                                                                            | `pending…killed`                                        | the agent's reply in the thread                                                                                                                                                                                               |
| Local interactive and background sessions | `claude agents --json --all`, polled every 15 s by the live bridge                                                                              | `working\|blocked\|done\|failed\|stopped`, `waitingFor` | "Show output" runs `claude logs <id>` on request (text, ≤4000 chars, plain), **background sessions only** (`claude logs` prints "a background session's recent terminal output"); interactive rows say "Output not available" |
| Cloud sessions and scheduled-task runs    | the agent reports them with a new bridge tool `session_report {kind, title, url, status?, thread_id}` when it starts one (it gets the URL back) | whatever the agent last reported                        | link "Open on claude.ai", shown only when `url` starts with `https://claude.ai/` (the bridge drops any other host: an agent-supplied link must not become a phishing door)                                                    |
| Headless `claude -p` runs                 | the same `session_report`, or a background job calling `talos-app post`                                                                         | reported                                                | reply in the thread                                                                                                                                                                                                           |
- **Start one**: "New session" → prompt, kind (Subagent · Background · Cloud), thread. Sends signed `session.spawn`.
  The bridge never spawns processes itself: it delivers a `kind=spawn_request` notification (trust `owner`) and the
  agent starts the work its own way, then calls `session_report`. A Cloud spawn is a `low` card first (it uses plan
  limits off the Mac).
- **See the result**: every spawned row links to the thread where its result lands; finished rows stay for 7 days.
- Honest limits: cloud status is only as fresh as the agent's last report; `claude agents --json` is polled, not pushed.

---

## C5. Impossible, or waits for the desktop app

- **Startup dialogs and login.** No API presses keys at launch. A pty host can, under the owner's eyes.
- **Restart after a crash.** Bridge and mod die with the process; the relay's "Mac session stopped" push stays the
  signal (SPEC 4.1). The desktop app answers the dev-channel warning on Main at every start, cold or restart (owner decision,
  2026-11-07: the earlier rule that cold starts are always human is retired). It types the one Enter only when all of these hold: the screen is the whole warning
  (one title, one `Channels:` line, the cursor on "I am using this for local development"); the channels shown are exactly
  `server:talos-app` (a constant in the code: the one channel Talos adds, byte for byte, nothing extra) AND the channels this
  launch's own argv passed with `--dangerously-load-development-channels` are exactly that same constant (neither a list in
  `desktop.json` nor "whatever the argv passed" ever counts: the launch command is in `desktop.json`, which an agent may be able
  to write); Main's launch is the one the owner last confirmed (the fingerprint of folder, program, flags without the resume id and
  env equals `confirmed_launch` in `desktop.json`, stored when a start last got through the warning; none stored counts as
  changed, so the first start after set-up, a new program, a new flag or a new env var waits for the owner, whose click
  on the Mac's Needs-you popup (kind `dev_channels`: "Allow Talos's development channel?", the screen's two buttons; the bridge is Main's own
  child, so while Main sits on this warning no bridge runs and posts no card: the Mac posts one plain line to the default thread instead,
  once per start, for a start the phone or a recovery began and for a crash restart (not when the owner starts Main at the Mac); a bridge that does run reads `supervisor.main_dialog` in `workers.json` and posts the card), stores the new one; `confirmed_launch` sits in
  `desktop.json` with an HMAC (`confirmed_launch_mac`) under a 32-byte key in the Keychain (`LaunchTrust`), and a missing key, a missing or
  wrong MAC or an unreadable Keychain count as changed, so an edit of the file alone cannot confirm a launch. Only a real click on the popup's button seals;
  an Enter in the pane or a verified card tap lets that one start through and stores nothing (the card's answer file is checked
  against `devices.json`, which an agent running as the owner can write). The fingerprint is SHA-256 over a length-prefixed encoding. This stops
  accidental and casual auto-accepts, not an agent running as the owner with tmux access, which can press Enter on Main's dialog itself
  (agent guards do not block tmux); the floor under that is still the constant-channel check above); an ordinary cold start or
  restart with the same launch is automatic; it is within 60 s (awake clock) of this start's spawn; it is the first
  Enter of this start; no attached tmux client has typed within the last 5 s (clients that cannot be read count as typing); the
  screen read again just before the Enter is the same warning; the crash-loop cap (3 auto-confirmed crash restarts in 60 min) is not
  reached, and cold starts have a cap of their own (10 in 60 min) that crash restarts do not spend; the
  "Press Enter for me" setting is on. Workers never get the flag and are never answered. Anything else stays at Needs you.
  Every accept is one line in the app log (`auto_confirm`: time, start kind, channels, CLI version). Anthropic's own `claude --bg`
  supervisor restarts sessions, but carrying `--dangerously-load-development-channels` across its restarts is unconfirmed
  (**SMOKE S14**).
- **Mid-turn steering beyond Stop.** A channel message waits for the next turn.
- **Seeing the terminal.** No API streams the TUI; the desktop app's terminal pane is the answer.

---

## C6. Optional: delegate to Codex

### C6.1 Facts (Codex CLI 0.147.0 `--help`; OpenAI docs fetched 2026-10-29)

| Fact                                                                                                                                                                                         | Source                                                                                        |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `codex exec`; `--json` JSONL events (`thread.started`, `turn.started`, `turn.completed` with `usage`, `turn.failed`, `item.*`, `error`); `-o` last message; `--output-schema`; `exec resume` | `codex exec --help`; [non-interactive](https://developers.openai.com/codex/noninteractive.md) |
| Default sandbox `read-only`; `-s workspace-write\|danger-full-access`; `--approve-for-me`; `--ignore-user-config` ("Do not load `$CODEX_HOME/config.toml`")                                  | same                                                                                          |
| `$imagegen` invokes image generation (`gpt-image-2`) in app, CLI, IDE; counts toward plan limits "3–5x faster"; API pricing with `OPENAI_API_KEY`                                            | [image generation](https://learn.chatgpt.com/docs/image-generation.md)                        |
| Computer use is set up in the **ChatGPT desktop app**; "can't automate terminal apps"; never mentioned for `codex exec`                                                                      | [computer use](https://learn.chatgpt.com/docs/computer-use.md)                                |
| Docs say `codex mcp-server` "has been removed"; 0.147.0 still lists it in `--help`. Not used either way                                                                                      | [MCP server removal](https://learn.chatgpt.com/docs/mcp-server.md); `codex --help`            |
| Included in ChatGPT plans                                                                                                                                                                    | [pricing](https://learn.chatgpt.com/docs/pricing.md)                                          |

### C6.2 Design (WP-C5 owns all of it)

- **Shape:** a skill `codex-delegate` at `plugins/talos-app-mod/skills/codex-delegate/SKILL.md` (skills in a plugin load
  without its hooks) plus a bridge CLI subcommand `talos-app codex run --thread <id> --dir <abs> --sandbox
  read-only|workspace-write [--image <path>…] -- "<prompt>"`, run by the agent with Bash.
- **The wrapper** spawns, as argv: `codex exec --json --ignore-user-config -C <dir> -s <mode> -o <tmp>/last.md
  "<prompt>"`. It never passes `-c`, `--enable`, `--add-dir`, `--approve-for-me` or either `--dangerously-*` flag.
  `--ignore-user-config` keeps the user's own MCP servers and plugins (which run outside Codex's sandbox) out of the run.
  - `item.started` → `set_status working` labels, at most one per 5 s.
  - At the end: one `reply` prefixed **"Codex:"** with the last message (wrapped, below) and new image files, found by
    mtime in the run directory and Codex's generated-images folder (S8 partly answered in WP-C5: this Mac keeps them at `$CODEX_HOME/generated_images/<codex thread id>/exec-*.png`; the wrapper collects that folder; a real `$imagegen` run is still unverified).
  - Prints `{ok, summary_wrapped, files[], usage, thread_id}`: the last message already inside a `wrapExternal` block,
    so the agent never reads Codex's raw text.
- **Safety mapping:** no card for any sandbox (owner decision, WP-C5: minimal friction; the sandbox and the single `--dir` are the limit). Superseded: `workspace-write` in a folder used to get a `low` card first.
  Anything leaving the Mac: never inside Codex. The wrapper's refusals are **advisory in bypass mode** (the agent could
  call `codex` directly); the docs say so.
- **Detection:** `talos-app doctor` and `talos-app codex check` run `codex --version` and `codex login status` (the mod inventory row is not built yet); without both the skill
  and the inventory row stay hidden. **Cost:** the user's own ChatGPT plan or API key; one run per thread; 20 min timeout.
- **Computer use:** not offered until **SMOKE S9** shows `codex exec` can drive it. Otherwise the product line is: "For
  Codex computer use, start the task in the ChatGPT app." Claude Code's own computer use stays the local path
  (interactive sessions only, [computer-use](https://code.claude.com/docs/en/computer-use.md)).

---

## C7. Threads: what they are and how the agent should use them

### C7.1 The model

- A thread is a **label on messages** (SPEC 1); Main answers it unless the thread has its own session (`threadSessionMode`,
  `packages/protocol/src/thread-sessions.ts`). It decides where a message shows, and what pushes.
- Kinds: `fixed` (owner config), `agent` (made by the agent, ≤20 live, `apps/bridge/src/tools/threads.ts:6`), `system`
  (`inbox`). Notify levels: `all` · `needs_you` · `off`.

### C7.2 Rules for the agent (append to the SPEC 4.4 instructions string; WP-C4)

> Threads are topics. Reply in the thread a message came from. For work you start yourself, pick the thread whose name
> matches the topic (`list_threads`). A thread is a topic the owner will come back to for weeks: never make one for a helper, a
> single task or a one-off answer (owner, 2026-12-24). When a big project needs its own, offer it once, then `create_thread`. When a topic is finished, post a one-line wrap-up and `archive_thread` (agent threads only);
> the owner approves the card. Hook events stay in `inbox` unless the owner routed them.

### C7.3 UI gaps (WP-C4)

| Gap                                    | Evidence                                                      | Fix                                                                                                                  |
| -------------------------------------- | ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| No explanation                         | `features/threads/ThreadList.tsx` header is just "Threads"    | One dismissible line: "Threads keep topics apart. {agent} replies where you ask and files its own updates by topic." |
| Create/rename/archive only in Settings | `AgentSettingsSection.tsx:214-234`; no add button in the list | "+ New thread" at the end of the list; long-press → Rename / Archive (`config.patch`)                                |
| Agent threads appear without context   | `ThreadList.tsx:102`                                          | Pin the agent's first message as the thread's "why"                                                                  |
| Notify level hidden behind `…`         | `ThreadScreen.tsx:34-62`                                      | Bell state on each row                                                                                               |
| "Where did that go?"                   | proactive messages land silently                              | A thread with a new reply shows its number in the list                                                               |

---

## C8. Per-thread sessions (owner decision: B now, C designed for later)

### C8.1 Option B: orchestrator plus a background subagent per thread task (no code)

- The main session runs a thread's heavy task as a background subagent that inherits the bridge tools, so it replies in
  that thread and raises its own cards. One instruction line in C7.2's block: "For a multi-step task in a project
  thread, run it as a background subagent that replies in that thread."
- Limits: results return into the main context; later owner messages reach the orchestrator, which can `SendMessage` the
  running subagent; it ends with the task. The Sessions view (C4.6) shows these as `Subagent` rows.

### C8.2 Option C: a dedicated session per thread (later; `Thread.session: 'shared'|'dedicated'`)

- **Shape.** The live bridge stays the only relay socket (the hub). A dedicated thread gets a **worker**: an ordinary
  interactive session named `talos:<thread_id>`, started in the thread's folder, with no channel and no dev flag.
- **Inbound** via cross-session messaging from the main session's mod (`$.session.send({to:{sessionId}, text})`). The
  text is a pointer only (`Talos message m_… in thread <id>. Call read_inbound.`); the worker's headless `talos-app`
  gains `read_inbound {message_id}`, returning the verified frame from the Mac store with its trust label. A peer can't
  forge owner text; a held pointer only delays work.
- **Held pointers.** A receiving session holds peer messages when its permission class differs from the sender's
  ([cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging.md), "Control inbound messages").
  Start workers with `--settings '{"crossSessionInbound":"accept"}'` (documented for `-p`, **SMOKE S10** for `--bg`), or
  run hub and workers in the same mode.
- **Outbound** unchanged: headless `reply`/`attach`/`card` (SPEC 4.1).
- **Host.** `claude --bg --name talos:<id>` (supported, resumable, listed in `claude agents --json`); idle background
  sessions stop after about an hour unattached (agent-view); the hub restarts on the next message. Later: the desktop
  app's supervisor. Not the Agent SDK on a subscription login: Anthropic's terms say developers "should use API key
  authentication" and may not "offer Claude.ai login" ([legal and compliance](https://code.claude.com/docs/en/legal-and-compliance.md);
  [agent-sdk overview](https://code.claude.com/docs/en/agent-sdk/overview.md)).

| Rule                                 | Change                                                                                                                                                           |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One bridge socket; superseded = stop | Unchanged at the relay. New local rule: one worker per thread (`$TALOS_APP_HOME/workers.json`); a second start for a live thread is refused                      |
| Proactive messages                   | A worker posts only to its own thread (`TALOS_APP_WORKER_THREAD` set → headless `reply` rejects other ids); cross-topic briefs stay with the orchestrator        |
| Cards                                | Answered in the raising thread; the hub routes `card_action` to the worker by pointer                                                                            |
| Permission prompts                   | A worker without a channel can't relay. Workers run with the C3.1 ask rules and, if the mod is loaded there, its `ask` decisions become cards in its thread (P1) |
| Hook events, digests, voice          | Orchestrator                                                                                                                                                     |
- **Memory:** files only (agent folder `CLAUDE.md`, memory files, skills, `read_thread`), plus a `threads/<id>.md` brief
  the orchestrator writes at creation.
- **Orchestrator owns:** default thread, inbox, schedules and briefs, thread lifecycle, worker start/stop, voice,
  cross-topic work.
- **Cost and concurrency:** each worker has its own context and draws on the same plan limits; at most 3 live workers,
  idle stop after 30 min, per-thread switch with a cost note.

| Failure                      | Guard                                                                                                                                       |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Two sessions edit one repo   | A worker starts only in a folder nobody else claims; in a git repo it runs in its own worktree (`--worktree`) or is refused (**SMOKE S11**) |
| Worker stopped or crashed    | Seen in `claude agents --json`; next message restarts it; the thread shows "Starting a session for this thread…"                            |
| Pointer held                 | Harmless (pointer only); after 2 min the orchestrator answers with a note                                                                   |
| Two sessions act on one card | Ledger resolves once; only the routed session gets the action                                                                               |
| Runaway cost                 | Caps; idle workers stopped between turns, never mid-turn                                                                                    |

### C8.3 When to use which

| Situation                                                                           | Use              |
| ----------------------------------------------------------------------------------- | ---------------- |
| Most threads, short tasks                                                           | Shared           |
| A heavy multi-step task in a topic thread                                           | B                |
| A long-lived project with its own large context, or one that must not share context | C, after S10/S11 |

---

## C9. Gap matrix

| Wish-list item                                 | Status                                     | Evidence                                                                                                                                                                                                         | Next step                                                                                                              |
| ---------------------------------------------- | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Frontier model, never hands off to a worse one | **PARTIAL**                                | The session runs the chosen model; (live voice, which handed real work to the agent, is archived: [archived/voice.md](archived/voice.md)); the app can't show or set the model                                   | C4.4                                                                                                                   |
| Spins up cloud and local code sessions         | **PARTIAL**                                | The agent can: subagents, `claude --bg`, `claude --cloud`, `RemoteTrigger` scheduled tasks and API triggers, `claude -p` (C4.6). Talos can't see or start them                                                   | Sessions view (C4.6)                                                                                                   |
| Real-time voice with tool use                  | **ARCHIVED** (2026-11-19)                  | Removed; see `docs/archived/voice.md`. SPEC 6 is history                                                                                                                                                         | Run `scripts/smoke/wp4.md`                                                                                             |
| Codex-level computer use on local sessions     | **PARTIAL**                                | Claude computer use: interactive CLI only; Codex computer use: ChatGPT app only (C6.1)                                                                                                                           | C6; SMOKE S9                                                                                                           |
| Artifacts-quality decks, docs, design          | **DONE** (agent) / **PARTIAL** (app)       | Claude Code artifacts and `/design` (commands); Talos HTML page cards (SPEC 4.4), full-screen previews (commit 4492e31)                                                                                          | Link cards for artifact URLs                                                                                           |
| Mobile app as the UI                           | **DONE** (PWA) / **PLANNED** (native)      | SPEC 1, 8, 14                                                                                                                                                                                                    | Phase 2 wrapper                                                                                                        |
| Inline mini apps                               | **PARTIAL**                                | Cards (SPEC 8.4)                                                                                                                                                                                                 | The separate MCP Apps addendum                                                                                         |
| Webhooks                                       | **DONE**                                   | SPEC 7; Settings → Webhooks (commit 57715c6)                                                                                                                                                                     | Smoke rows WP3                                                                                                         |
| Social media across platforms                  | **PARTIAL**                                | Reading: a cross-platform research skill can pull Reddit, X, YouTube, TikTok, Instagram, HN, Polymarket and web search through third-party APIs (for example the community `last30days` skill). Posting: nothing | A draft-card flow: the agent drafts per platform as `publish` cards; it posts through an MCP connector only on PRIMARY |
| Plugins                                        | **DONE** in Claude Code / **GAP** in Talos | C1.7                                                                                                                                                                                                             | C2, C4                                                                                                                 |
| Always-on, self-organizes into threads         | **PARTIAL**                                | Threads and `create_thread` exist (SPEC 4.4); a crash waits for a key press (SPEC 4.1, 13 Q2)                                                                                                                    | C7; desktop app                                                                                                        |
| Control on mobile, web, desktop and voice      | **PARTIAL**                                | Chat everywhere the PWA runs; no Stop/Compact/model today (SPEC 4.6)                                                                                                                                             | C4; desktop app PLANNED                                                                                                |
| A VM browser that doesn't get blocked          | **OUT-OF-SCOPE** for Talos                 | —                                                                                                                                                                                                                | The agent's own browser on the Mac (real profile, real IP); screenshots in-thread                                      |

Rows from earlier research this supersedes: chat forum topics (Talos threads), chat draft buttons (Talos cards), a webhook
tunnel (Talos `/hook`). Remote Control stays a free stopgap for commands from a phone.

---

## C10. Work packages and build order

**Contract rule.** Only **WP-C0.5** edits `packages/protocol` (SPEC builder rule 2). Every other WP codes against it.

| #   | WP                                                       | Owns                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | P0                                          | Effort   |
| --- | -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | -------- |
| 0.5 | **WP-C0.5 Protocol PR** (architect, before fan-out)      | `packages/protocol/src/session.ts`, `models.ts` (`Card.kind:'permission'`), `frames.ts` (C2.5 frames, `ready` fields), `config.ts` (`permission_relay`, `permission_stepup`, `session_models`, `sessions_view`) + `config.patch` allowlist, `http.ts` (purposes `session:control`, `permission:allow`), enrollment binding with `credential_public_key`, `errors.ts` (`control_stale`, `command_changed`, `model_not_allowed`, `model_switch_denied`, `model_switch_pending`, `effort_change_pending`), fixtures; `## Requests`: `@simplewebauthn/server@14.0.3` for `apps/bridge` (already pinned for the relay; C3.6) | all                                         | 1 day    |
| 1   | **WP-C1 Permission cards**                               | bridge `src/permission/**`, `install-ask-rules`, web card variant, doctor warning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | C3.1-C3.5, C3.8                             | 2 days   |
| 2   | **WP-C2 Talos mod**                                      | `plugins/talos-app-mod/**` except `skills/`; bridge `talos_mod_*`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | C2.3, capability report, guard, C3.4 closer | 2.5 days |
| 3   | **WP-C3 Session sheet, controls, model/effort, palette** | bridge `src/session/**`, web `features/session/**`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | C4.2-C4.5                                   | 3 days   |
| 4   | **WP-C4 Threads clarity**                                | bridge instructions string, web `features/threads/**`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | C7.2, C7.3 rows 1-2                         | 1 day    |
| 5   | **WP-C5 Codex delegate**                                 | bridge CLI `codex`, `plugins/talos-app-mod/skills/codex-delegate/`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | C6.2                                        | 1.5 days |
| —   | WP-C6 Step-up by the bridge                              | bridge `src/permission/stepup.ts`, web step-up flow                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | C3.6                                        | 1.5 days |
| —   | WP-C7 Sessions view                                      | bridge `src/sessions/**`, `session_report` tool, web tab                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | C4.6                                        | 2 days   |
| —   | WP-C8 Hooks fallback + status tee                        | bridge CLI                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | C2.4                                        | 1 day    |
| —   | WP-C9 Option C workers                                   | hub routing, `read_inbound`, `workers.json`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | C8.2, after S10/S11                         | 4-5 days |
| —   | WP-C0 Copy to repo                                       | `docs/CLAUDE-CODE.md`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | below                                       | 0.5 h    |

**Recommended top 5:** WP-C0.5 + WP-C1 (the owner's original requirement, no early-access API), WP-C2, WP-C3, WP-C4,
WP-C5. WP-C1 and WP-C4 can start as soon as WP-C0.5 merges; WP-C3 after WP-C2.

**Tests.**
- Fixtures copied verbatim from the channels reference: a 5-letter id without `l`, the elision marker, `(value
  unserializable)`, `[REDACTED]`, a repeated id. One real `permission_request` recorded during smoke and committed.
- FakeClaude gains `permission_request` and `permission` methods driven by those fixtures.
- The mod: `claude plugin test` (fires events, "no session, sign-in, or network",
  [test a mod](https://code.claude.com/docs/en/plugins/mods/test.md)) and `claude plugin validate`, in CI against the
  pinned and the latest CLI, plus a weekly canary job.

**WP-C0 copy step.** `scripts/claude-code-doc.ts` copies C0-C12 and the source list from the design spec, drops its
front matter and private appendix, and refuses output that mentions the appendix or matches a private-path pattern;
`check:personal` then runs with the private denylist and the design spec named in `CHECK_PRIVATE_DOCS`.

---

## C11. SMOKE list (a real Mac session)

| Id  | Check                                                                                                                                                                                 |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S1  | The mod can `$.mcp.call` the bridge from `session.start` (retry while connecting)                                                                                                     |
| S2  | The `tool.check` guard sees model and subagent calls to `talos_mod_*`, not the mod's own                                                                                              |
| S3  | `$.turn.abort` stops a long turn, and a later channel message still starts a turn                                                                                                     |
| S4  | `$.command.run` for `model <alias>` and `effort <level>`, `$.session.compact()`: idle and busy, cache warm and cold; what `$.config.list()` shows for model and effort rows           |
| S4b | A mod's `classic.PreModelSwitch` hook can return `permissionDecision:'allow'` and skip the warm-cache confirmation; a user hook's `deny` still wins and its reason reaches the result |
| S5  | How `disable-model-invocation` and `user-invocable:false` skills appear in `$.command.list()`; what a skill's `command.run` returns                                                   |
| S6  | A `tool.call` hook on `AskUserQuestion` answers with `{result}`                                                                                                                       |
| S7  | `$.command.run({command:'resume', args})`                                                                                                                                             |
| S8  | Where `codex exec` writes `$imagegen` output                                                                                                                                          |
| S9  | Whether `codex exec` can drive computer use                                                                                                                                           |
| S10 | A `claude --bg` worker with `crossSessionInbound: accept` receives pointers and restarts after idle stop                                                                              |
| S11 | Two workers in worktrees of one repo don't collide                                                                                                                                    |
| S12 | An ask-rule prompt in bypass mode reaches a channel's relay                                                                                                                           |
| S13 | Two concurrent permission prompts produce two cards; answering one at the Mac doesn't close the other                                                                                 |
| S14 | A `claude --bg` session keeps a development channel across a supervisor restart                                                                                                       |
| S15 | Polling`claude agents --json --all` every 15 s starts no MCP servers and no second channel poller                                                                                     |

---

## C12. Open questions

1. **Ask-rule defaults (C3.1):** ship the generic list as the default, or start empty and suggest? Recommendation: ship
   it, shown as a diff the user edits before saving.
2. **Sessions view default:** off (opt-in) as specified, or on when the mod is present? Recommendation: off; it polls a
   CLI every 15 s.

---

## Sources (fetched 2026-10-29)

- Claude Code docs: [channels](https://code.claude.com/docs/en/channels.md), [channels-reference](https://code.claude.com/docs/en/channels-reference.md), [commands](https://code.claude.com/docs/en/commands.md), [skills](https://code.claude.com/docs/en/skills.md), [hooks](https://code.claude.com/docs/en/hooks.md), [statusline](https://code.claude.com/docs/en/statusline.md), [permission-modes](https://code.claude.com/docs/en/permission-modes.md), [permissions](https://code.claude.com/docs/en/permissions.md), [model-config](https://code.claude.com/docs/en/model-config.md), [remote-control](https://code.claude.com/docs/en/remote-control.md), [agent-view](https://code.claude.com/docs/en/agent-view.md), [cross-session-messaging](https://code.claude.com/docs/en/cross-session-messaging.md), [tools-reference](https://code.claude.com/docs/en/tools-reference.md), [routines](https://code.claude.com/docs/en/routines.md), [mods overview](https://code.claude.com/docs/en/plugins/mods/overview.md), [mods api](https://code.claude.com/docs/en/plugins/mods/api.md), [mods events](https://code.claude.com/docs/en/plugins/mods/events.md), [mods reference](https://code.claude.com/docs/en/plugins/mods/reference.md), [create a mod](https://code.claude.com/docs/en/plugins/mods/create.md), [test a mod](https://code.claude.com/docs/en/plugins/mods/test.md), [agent-sdk/typescript](https://code.claude.com/docs/en/agent-sdk/typescript.md), [agent-sdk overview](https://code.claude.com/docs/en/agent-sdk/overview.md), [legal and compliance](https://code.claude.com/docs/en/legal-and-compliance.md), [computer-use](https://code.claude.com/docs/en/computer-use.md).
- Local: `claude --help` and subcommand `--help` (2.1.312), including `claude plugin validate --help`; the engine-written mods type file (2.1.296).
- OpenAI: `codex --help`, `codex exec --help`, `codex mcp-server --help`, `codex plugin --help` (0.147.0); [non-interactive](https://developers.openai.com/codex/noninteractive.md), [computer use](https://learn.chatgpt.com/docs/computer-use.md), [image generation](https://learn.chatgpt.com/docs/image-generation.md), [MCP server removal](https://learn.chatgpt.com/docs/mcp-server.md), [pricing](https://learn.chatgpt.com/docs/pricing.md).
- Talos: `docs/SPEC.md`, `docs/FOLLOWUPS.md`, `packages/testkit/src/fake-claude.ts`, `apps/bridge/src/tools/threads.ts`, `apps/web/src/features/threads/*.tsx`, `apps/web/src/features/agent-config/AgentSettingsSection.tsx`.
