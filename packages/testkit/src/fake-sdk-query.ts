// A fake Agent SDK `query()` for the bridge's sdk-thread runner: the same shape the runner uses of the real one (apps/bridge/src/
// sdk-thread/port.ts SdkQueryFn), with no process and no model. It models what the runner depends on and nothing else:
//  - the prompt stream: every user message the runner yields is recorded in `inputs`; the first one makes the child say `init`
//    (the session id as the real init message carries it: the resumed id, the id asked for, or a fresh one);
//  - a `result` message per turn, which the TEST ends with `finishTurn()` (a turn lasts until the test says so);
//  - `interrupt()` (counted; with `interruptEndsTurn` it also ends the turn with a result, as the real one does), `close()`;
//  - a child exit (`exit(code, signal)`: the iterator throws the error the SDK throws when its child dies) and a plain error (`fail`);
//  - `backgroundTasks(id?)`, as the real query answers it: the child keeps the root's foreground commands and subagents it said (a Bash,
//    PowerShell, Agent or Task call, not `run_in_background`, with no tool result yet); a move of one says a placeholder tool result for it
//    and answers true, an id that matches none (unknown, closed, a subagent's) answers false, no id moves them all, and a start with
//    `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS` in its env throws. Every call is recorded in `moves`. A move also says the SDK's
//    `background_tasks_changed` list (the moved commands that still run); `endBackground(id)` ends one the way the CLI reports it.
// The scripted kit (claude-sdk-kit.ts: stream builders, `script` turns, canUseTool drivers) plays on this same child: a start's
// `abortController` and `includePartialMessages` are honoured, and a `script` turn is played when its user message arrives.
// Types are structural (no import of the SDK): testkit never depends on it.
import { readFileSync } from 'node:fs'

export type FakeSdkMessage = { type: string; subtype?: string; session_id?: string; [k: string]: unknown }

export type FakeSdkOptions = {
  /** Say `init` when the first user message arrives (default true). */
  autoInit?: boolean
  /** An interrupt ends the running turn with a result, as the real one does (default true). */
  interruptEndsTurn?: boolean
  /** The session id a start with neither `resume` nor `sessionId` gets. */
  freshId?: () => string
  /** `initializationResult()` rejects with this (a child that cannot start). */
  initFails?: string
  /** The claude version `initializationResult()` reports. */
  claudeVersion?: string
  /** The account `initializationResult()` reports (default: a paid claude.ai login, as the owner's Max login reads); null: none is reported. */
  account?: Record<string, unknown> | null
  /** `interrupt()` never answers (a wedged child). */
  interruptNever?: boolean
  /** `stopTask()`: absent answers at once; 'throw' rejects; 'hang' never answers; 'none' leaves the method off (an old SDK). */
  stopTask?: 'throw' | 'hang' | 'none'
  /**
   * `backgroundTasks()`: absent follows the real SDK (see the header); `{ refuse: n }` answers false to the first n calls whatever the
   * tool, as a CLI that has not registered the task yet does; 'throw' rejects; 'hang' never answers; 'none' leaves the method off.
   */
  backgroundTasks?: 'none' | 'throw' | 'hang' | { refuse?: number }
  /** `initializationResult()` never answers (a child that hangs while it starts). */
  initNever?: boolean
  /**
   * MCP servers that never connect. As the CLI does on a resume (`MCP_CONNECTION_NONBLOCKING=0` in the start's env), a child whose
   * `--mcp-config` file names one of them never answers `initializationResult()`; with the variable absent or not `0` it starts.
   */
  hungMcp?: string[]
  /** How the child reads the `--mcp-config` file (default: the real file system; null: unreadable). Only the file's keys are used. */
  readMcpFile?: (path: string) => string | null
  /** The commands the session lists: in the init message (`slash_commands`) and from `supportedCommands()`. Absent: none listed. */
  commands?: Array<{ name: string; description?: string; argumentHint?: string }>
  /** The MCP servers the session has (`mcpServerStatus()`); `toggleMcpServer()` flips one between `disabled` and `connected`. Absent: none. */
  mcp?: Array<{ name: string; status: string; config?: unknown; scope?: string; tools?: Array<{ name: string }> }>
  /** The sign-in page `mcpAuthenticate()` hands back, and how long (ms, on the real clock) each sign-in call takes. Absent: no page. */
  signIn?: { authUrl?: string; callMs?: number }
  /** What `setMcpServers()` does: answer with these errors (by server name), never answer (a wedged call), or throw. Absent: answers with no errors. */
  setMcpServers?: { errors: Record<string, string> } | 'hang' | 'throw'
  /** What `getContextUsage()` answers (the numbers of the session's own `/context`). Absent: the call fails, as on a child that cannot answer it. */
  contextUsage?:
    | { totalTokens: number; maxTokens: number; rawMaxTokens: number; percentage: number; model?: string }
    | (() => unknown)
  /** Results name the prompt uuids the turn answered (default true, as the real CLI does with replay off); false: a CLI that never does. */
  echo?: boolean
  /** Scripted turns: the Nth user message plays `script[N]` (after init). A turn with no `result` step stays open until `finishTurn()`. */
  script?: ScriptStep[][]
}

/** One step of a scripted turn: a message the child says, a `canUseTool` request, a hold until the test releases it, or the child's end. */
export type ScriptStep =
  | FakeSdkMessage
  | { ask: { tool: string; input?: Record<string, unknown>; toolUseID?: string } }
  | { hold: string }
  | { exit: number | null; signal?: string }
  | { end: true }

/** What the runner's `canUseTool` answered one `ask` step with (or the error it threw, or that there was no callback). */
export type AskOutcome = {
  tool: string
  input: Record<string, unknown>
  toolUseID: string
  /** The signal handed to `canUseTool` was already aborted when the answer came back. */
  abortedWhenAnswered: boolean
  result?: unknown
  error?: string
}

/** What the real SDK throws out of an iterator whose `abortController` was aborted. */
export class FakeAbortError extends Error {
  constructor() {
    super('Claude Code process aborted by user')
    this.name = 'AbortError'
  }
}

/** What the SDK reports for the owner's own paid login (the probe's v6 reading of a Max login). */
export const PAID_LOGIN = {
  apiProvider: 'firstParty',
  subscriptionType: 'Claude Ultra',
  tokenSource: 'claude.ai',
  apiKeySource: 'none',
}

/** The tool names the CLI can move to the background. */
const MOVABLE = new Set(['Bash', 'PowerShell', 'Agent', 'Task'])
/** The keys of `mcpServers` in the file `extraArgs['mcp-config']` names (never a value). */
function mcpNamesOf(options: Record<string, unknown>, read?: (path: string) => string | null): string[] | null {
  const path = (options.extraArgs as Record<string, unknown> | undefined)?.['mcp-config']
  if (typeof path !== 'string') return null
  try {
    const text = read ? read(path) : readFileSync(path, 'utf8')
    if (text === null) return null
    const servers = (JSON.parse(text) as { mcpServers?: unknown } | null)?.mcpServers
    return servers && typeof servers === 'object' ? Object.keys(servers) : null
  } catch {
    return null
  }
}

export class FakeSdkChild {
  readonly inputs: unknown[] = []
  readonly permissionModes: string[] = []
  async setPermissionMode(mode: string) {
    this.permissionModes.push(mode)
  }
  interrupts = 0
  closed = false
  /** The prompt stream ended (the runner ended its input). */
  inputEnded = false
  /** Messages the child has said, in order. */
  readonly said: FakeSdkMessage[] = []
  private out: FakeSdkMessage[] = []
  private waiting: Array<{ resolve: (r: IteratorResult<FakeSdkMessage>) => void; reject: (e: Error) => void }> = []
  private done = false
  private failure: Error | null = null
  private inited = false
  private open = false
  readonly sessionId: string
  /** The `abortController` the start was given fired. */
  aborted = false
  /** Every `ask` step's outcome, in order. */
  readonly asks: AskOutcome[] = []
  private readonly partial: boolean
  /** The server names in the `--mcp-config` file the start was given (null: no file, or one that could not be read). Names only. */
  readonly mcpServersInFile: string[] | null
  private turns = 0
  /** Priority messages the child has read and not folded into a turn yet (uuids): it runs each as its own turn after the one that runs. */
  private unfolded: string[] = []
  /** The uuids the turn that runs answers: its result names them (`user_message_uuids`), as the real CLI's does with replay off. */
  private answered: string[] = []
  private holds = new Map<string, { released: boolean; wake: Array<() => void> }>()
  private aborts: Array<() => void> = []

  constructor(
    readonly index: number,
    prompt: unknown,
    readonly options: Record<string, unknown>,
    private readonly o: FakeSdkOptions,
    fresh: () => string,
  ) {
    this.sessionId =
      (typeof options.resume === 'string' && options.resume) ||
      (typeof options.sessionId === 'string' && options.sessionId) ||
      fresh()
    this.partial = options.includePartialMessages === true
    this.mcpServersInFile = mcpNamesOf(options, o.readMcpFile)
    this.stopTask =
      o.stopTask === 'none'
        ? undefined
        : async (taskId: string) => {
            this.stoppedTasks.push(taskId)
            if (o.stopTask === 'throw') throw new Error('the task could not be stopped')
            if (o.stopTask === 'hang') return new Promise<void>(() => {})
          }
    this.backgroundTasks = o.backgroundTasks === 'none' ? undefined : (id?: string) => this.moveToBackground(id)
    const ac = options.abortController as AbortController | undefined
    if (ac) {
      const onAbort = () => {
        this.aborted = true
        for (const w of this.aborts.splice(0)) w()
        this.fail(new FakeAbortError())
      }
      if (ac.signal.aborted) onAbort()
      else ac.signal.addEventListener('abort', onAbort, { once: true })
    }
    void this.readPrompt(prompt)
  }

  /** The `canUseTool` the start was given, if any. */
  get canUseTool():
    | ((tool: string, input: Record<string, unknown>, o: Record<string, unknown>) => Promise<unknown>)
    | undefined {
    const f = this.options.canUseTool
    return typeof f === 'function' ? (f as never) : undefined
  }

  /** Lets a script's `{ hold: label }` go on (a hold released before it is reached does not wait). */
  release(label: string): void {
    const h = this.holds.get(label) ?? { released: false, wake: [] }
    h.released = true
    this.holds.set(label, h)
    for (const w of h.wake.splice(0)) w()
  }

  private async play(steps: ScriptStep[]): Promise<void> {
    for (const step of steps) {
      if (this.aborted || this.done) return
      // a message has a `type`; the other steps never do (the message type's index signature hides that from the compiler)
      if ('type' in step && typeof step.type === 'string') {
        this.say({ session_id: this.sessionId, ...(step as FakeSdkMessage) })
        continue
      }
      const other = step as Exclude<ScriptStep, FakeSdkMessage>
      if ('ask' in other) await this.ask(other.ask)
      else if ('hold' in other) await this.hold(other.hold)
      else if ('exit' in other) this.exit(other.exit, other.signal ?? null)
      else this.end()
    }
  }

  private hold(label: string): Promise<void> {
    const h = this.holds.get(label) ?? { released: false, wake: [] }
    this.holds.set(label, h)
    if (h.released || this.aborted) return Promise.resolve()
    return new Promise((resolve) => {
      h.wake.push(resolve)
      this.aborts.push(resolve)
    })
  }

  private async ask(a: { tool: string; input?: Record<string, unknown>; toolUseID?: string }): Promise<void> {
    const input = a.input ?? {}
    const toolUseID = a.toolUseID ?? `toolu_${this.asks.length + 1}`
    const out: AskOutcome = { tool: a.tool, input, toolUseID, abortedWhenAnswered: false }
    const f = this.canUseTool
    if (!f) {
      out.error = 'the start gave no canUseTool'
      this.asks.push(out)
      return
    }
    const ac = this.options.abortController as AbortController | undefined
    const signal = ac?.signal ?? new AbortController().signal
    try {
      out.result = await f(a.tool, input, { signal, toolUseID, requestId: toolUseID })
    } catch (e) {
      out.error = e instanceof Error ? e.message : String(e)
    }
    out.abortedWhenAnswered = signal.aborted
    this.asks.push(out)
  }

  private async readPrompt(prompt: unknown): Promise<void> {
    if (!prompt || typeof (prompt as AsyncIterable<unknown>)[Symbol.asyncIterator] !== 'function') return
    try {
      for await (const m of prompt as AsyncIterable<unknown>) {
        this.inputs.push(m)
        const u = (m as { priority?: unknown; uuid?: unknown }).uuid
        if (typeof u === 'string') {
          if ((m as { priority?: unknown }).priority !== undefined && this.open) this.unfolded.push(u)
          else this.answered.push(u) // a prompt that starts a turn is answered by it
        }
        this.open = true
        if (!this.inited && this.o.autoInit !== false) this.init()
        const turn = this.o.script?.[this.turns++]
        if (turn) void this.play(turn)
      }
    } catch {
      // a prompt that throws ends the child
    }
    this.inputEnded = true
  }

  /** Says the init message (the session id the child runs). */
  init(sessionId: string = this.sessionId): void {
    this.inited = true
    this.say({
      type: 'system',
      subtype: 'init',
      session_id: sessionId,
      ...(this.o.commands ? { slash_commands: this.o.commands.map((c) => c.name) } : {}),
    })
  }

  say(m: FakeSdkMessage): void {
    // the real child sends streamed events only when the start asked for them
    // a malformed envelope (null) is passed through as is: the runner must ignore it
    if (m?.type === 'stream_event' && !this.partial) return
    if (m?.type === 'result') {
      this.open = false
      this.foreground.clear() // a foreground command never outlives its turn
    }
    this.said.push(m)
    this.trackForeground(m)
    if (this.done) return
    const w = this.waiting.shift()
    if (w) w.resolve({ value: m, done: false })
    else this.out.push(m)
  }

  assistant(text: string): void {
    this.say({
      type: 'assistant',
      parent_tool_use_id: null,
      session_id: this.sessionId,
      message: { role: 'assistant', content: [{ type: 'text', text }] },
    })
  }

  /** The turn that runs takes a priority message in (at a tool boundary): its result will name the uuid. */
  fold(uuid: string): void {
    this.unfolded = this.unfolded.filter((u) => u !== uuid)
    this.answered.push(uuid)
  }

  /**
   * Ends the turn that is running: one result message, naming the prompt uuids the turn answered. A priority message the turn did not
   * fold in is run by the child as its own turn right after (the turn is open again; the next `finishTurn` ends it), as the real CLI does.
   */
  finishTurn(
    over: { is_error?: boolean; subtype?: string; permission_denials?: unknown[]; num_turns?: number } = {},
  ): void {
    this.open = false
    const answered = this.o.echo === false ? this.answered.splice(0).slice(0, 0) : this.answered.splice(0)
    this.say({
      type: 'result',
      subtype: over.subtype ?? 'success',
      is_error: over.is_error ?? false,
      session_id: this.sessionId,
      ...(answered.length > 0 ? { user_message_uuids: answered } : {}),
      ...(over.permission_denials ? { permission_denials: over.permission_denials } : {}),
      ...(over.num_turns !== undefined ? { num_turns: over.num_turns } : {}),
    })
    const next = this.unfolded.shift() // after any result: the CLI still holds the message it queued
    if (next !== undefined) {
      this.answered.push(next) // (fold() already filtered it from `unfolded`)
      this.open = true
    }
  }

  /** A turn is on (a user message came in and no result followed). */
  get turnOpen(): boolean {
    return this.open
  }

  /** The child dies: the iterator throws what the SDK throws, then ends. */
  exit(code: number | null, signal: string | null = null): void {
    this.fail(
      new Error(
        signal ? `Claude Code process terminated by signal ${signal}` : `Claude Code process exited with code ${code}`,
      ),
    )
  }

  /** A stream error. */
  fail(e: Error): void {
    if (this.done) return
    this.done = true
    const w = this.waiting.shift()
    if (w) w.reject(e)
    else this.failure = e
    for (const rest of this.waiting.splice(0)) rest.resolve({ value: undefined, done: true })
  }

  /** The child ends cleanly. */
  end(): void {
    if (this.done) return
    this.done = true
    for (const w of this.waiting.splice(0)) w.resolve({ value: undefined, done: true })
  }

  // ---- what the runner calls ----
  async interrupt(): Promise<undefined> {
    this.interrupts++
    if (this.o.interruptNever) return new Promise<undefined>(() => {})
    if (this.o.interruptEndsTurn !== false && this.open) this.finishTurn({ subtype: 'error_during_execution' })
    return undefined
  }

  /** Every `backgroundTasks()` call's tool call id, in order (`undefined`: the call named none and moves every foreground tool). */
  readonly moves: Array<string | undefined> = []
  readonly backgroundTasks: ((toolUseId?: string) => Promise<boolean>) | undefined
  /** The root's foreground commands and subagents the child said and has no result for (what the real CLI can still move). */
  private readonly foreground = new Set<string>()
  private refused = 0

  private trackForeground(m: FakeSdkMessage): void {
    if (m?.parent_tool_use_id != null) return // a subagent's own tool: not movable by id
    const content = (m?.message as { content?: unknown } | undefined)?.content
    if (!Array.isArray(content)) return
    for (const b of content as Array<Record<string, unknown> | null>) {
      if (m.type === 'assistant' && b?.type === 'tool_use' && typeof b.id === 'string') {
        const input = (b.input ?? {}) as Record<string, unknown>
        if (MOVABLE.has(String(b.name)) && input.run_in_background !== true) this.foreground.add(b.id)
      }
      if (m.type === 'user' && b?.type === 'tool_result' && typeof b.tool_use_id === 'string')
        this.foreground.delete(b.tool_use_id)
    }
  }

  private async moveToBackground(id?: string): Promise<boolean> {
    this.moves.push(id)
    const how = this.o.backgroundTasks
    if (how === 'hang') return new Promise<boolean>(() => {})
    if (
      how === 'throw' ||
      (this.options.env as Record<string, string> | undefined)?.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS
    )
      throw new Error('Background tasks are disabled')
    if (typeof how === 'object' && this.refused < (how.refuse ?? 0)) {
      this.refused++
      return false
    }
    const ids = id === undefined ? [...this.foreground] : this.foreground.has(id) ? [id] : []
    for (const t of ids) {
      this.foreground.delete(t)
      this.background.add(t)
      // the CLI answers the call that was waiting with a placeholder, so the turn goes on while the task runs
      this.say({
        type: 'user',
        parent_tool_use_id: null,
        session_id: this.sessionId,
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: t, content: 'This command now runs in the background.' }],
        },
      })
    }
    if (ids.length > 0) this.levelFrame()
    return ids.length > 0
  }

  /** The commands moved to the background that still run (the CLI lists them in `background_tasks_changed`). */
  private readonly background = new Set<string>()

  private levelFrame(): void {
    this.say({
      type: 'system',
      subtype: 'background_tasks_changed',
      session_id: this.sessionId,
      tasks: [...this.background].map((task_id) => ({
        task_id,
        task_type: 'local_bash',
        description: 'a moved command',
      })),
    })
  }

  /** A moved command ends: its notification, and the list without it. */
  endBackground(toolUseId: string): void {
    if (!this.background.delete(toolUseId)) return
    this.say({
      type: 'system',
      subtype: 'task_notification',
      session_id: this.sessionId,
      task_id: toolUseId,
      status: 'completed',
    })
    this.levelFrame()
  }

  /** Every task id `stopTask()` was asked to stop. The method is absent (undefined) when the option says 'none'. */
  readonly stoppedTasks: string[] = []
  readonly stopTask: ((taskId: string) => Promise<void>) | undefined

  async supportedCommands(): Promise<Array<{ name: string; description: string; argumentHint: string }>> {
    return (this.o.commands ?? []).map((c) => ({ description: '', argumentHint: '', ...c }))
  }

  /** The `toggleMcpServer(name, enabled)` calls, in order. */
  readonly toggles: Array<[string, boolean]> = []
  /** The sign-in calls, in order (`authenticate:<name>`, `submit:<name>`, `reconnect:<name>`): what was asked, never what was sent. */
  readonly signInCalls: string[] = []
  private mcpServers:
    | Array<{ name: string; status: string; config?: unknown; scope?: string; tools?: Array<{ name: string }> }>
    | undefined
  private servers() {
    if (!this.mcpServers) {
      this.mcpServers = (this.o.mcp ?? []).map((m) => ({ ...m }))
      this.takeServers(this.options.mcpServers as Record<string, unknown> | undefined)
    }
    return this.mcpServers
  }

  /** The names `takeServers` put in the list (what a later `setMcpServers()` may take out again). */
  private taken = new Set<string>()
  /** The servers named in `options.mcpServers` / `setMcpServers()` join the status list (not talos-app's in-process one). As the real
   * session: a web address with no headers answers `needs-auth` until a sign-in + `reconnectMcpServer()`, any other is `connected`.
   * `replace`: a `setMcpServers()` set is the whole set, so a server it no longer names leaves the list (one already there keeps its status). */
  private takeServers(set: Record<string, unknown> | undefined, replace = false) {
    const list = this.mcpServers
    // an explicit `mcp` list is the whole status: nothing joins it
    if (!list || !set || this.o.mcp) return
    if (replace)
      for (const name of [...this.taken])
        if (!(name in set)) {
          this.taken.delete(name)
          const at = list.findIndex((m) => m.name === name)
          if (at >= 0) list.splice(at, 1)
        }
    for (const [name, c] of Object.entries(set)) {
      const cfg = c as { type?: string; headers?: Record<string, string> }
      if (cfg.type === 'sdk' || list.some((m) => m.name === name)) continue
      const bare = cfg.type === 'http' && Object.keys(cfg.headers ?? {}).length === 0
      list.push({ name, status: bare ? 'needs-auth' : 'connected' })
      this.taken.add(name)
    }
  }

  async mcpServerStatus(): Promise<
    Array<{ name: string; status: string; config?: unknown; scope?: string; tools?: Array<{ name: string }> }>
  > {
    return this.servers().map((m) => ({ ...m }))
  }

  private async signInCall(note: string): Promise<void> {
    this.signInCalls.push(note)
    const ms = this.o.signIn?.callMs ?? 0
    if (ms > 0) await new Promise<void>((r) => setTimeout(r, ms))
  }
  /** As the real call: the sign-in page of a server that needs one. */
  async mcpAuthenticate(name: string): Promise<unknown> {
    await this.signInCall(`authenticate:${name}`)
    return { requiresUserAction: true, authUrl: this.o.signIn?.authUrl }
  }
  async mcpSubmitOAuthCallbackUrl(name: string, _callbackUrl: string): Promise<unknown> {
    await this.signInCall(`submit:${name}`)
    return {}
  }

  /** As the real call: it throws for a server the session does not have. */
  async toggleMcpServer(name: string, enabled: boolean): Promise<void> {
    const server = this.servers().find((m) => m.name === name)
    if (!server) throw new Error(`No MCP server found with name: ${name}`)
    this.toggles.push([name, enabled])
    server.status = enabled ? 'connected' : 'disabled'
  }

  /** The `setModel(model)` calls, in order (`undefined` is the default model). */
  readonly models: Array<string | undefined> = []
  /** The `applyFlagSettings(settings)` calls, in order. */
  readonly flagSettings: Array<Record<string, unknown>> = []

  /** As the real call: a closed session refuses it. */
  async setModel(model?: string): Promise<void> {
    if (this.closed) throw new Error('Query closed')
    this.models.push(model)
  }

  async applyFlagSettings(settings: Record<string, unknown>): Promise<void> {
    if (this.closed) throw new Error('Query closed')
    this.flagSettings.push(settings)
  }

  /** The `reconnectMcpServer(name)` and `mcpClearAuth(name)` calls, in order. */
  readonly reconnects: string[] = []
  readonly clearAuths: string[] = []

  /** As the real call: it throws for a server the session does not have. A reconnect of a server that was signed in to leaves it connected. */
  async reconnectMcpServer(name: string): Promise<void> {
    if (!this.servers().some((m) => m.name === name)) throw new Error(`No MCP server found with name: ${name}`)
    this.reconnects.push(name)
    await this.signInCall(`reconnect:${name}`)
    const server = this.servers().find((m) => m.name === name)
    if (server) server.status = 'connected'
  }

  async mcpClearAuth(name: string): Promise<unknown> {
    if (!this.servers().some((m) => m.name === name)) throw new Error(`No MCP server found with name: ${name}`)
    this.clearAuths.push(name)
    return {}
  }

  /** The `setMcpServers(servers)` calls, in order (the sets as given). */
  readonly mcpSets: Array<Record<string, unknown>> = []

  async setMcpServers(servers: Record<string, unknown>) {
    this.mcpSets.push(servers)
    this.servers()
    const removed = [...this.taken].filter((n) => !(n in servers))
    this.takeServers(servers, true)
    const how = this.o.setMcpServers
    if (how === 'hang') return new Promise<never>(() => {})
    if (how === 'throw') throw new Error('the set failed with a header Authorization: Bearer sk-example-secret')
    return { added: Object.keys(servers), removed, errors: how?.errors ?? {} }
  }

  /** The `getContextUsage(opts)` calls' options, in order. */
  readonly contextAsks: Array<{ detail?: 'summary' | 'full' } | undefined> = []

  async getContextUsage(opts?: { detail?: 'summary' | 'full' }) {
    this.contextAsks.push(opts)
    const u = this.o.contextUsage
    if (!u) throw new Error('no context usage scripted')
    if (typeof u === 'function') return (await u()) as never // a test's own answer: it may throw, reject, hang or say nonsense
    return { categories: [], model: 'fake-model', ...u }
  }

  close(): void {
    this.closed = true
    this.end()
  }

  async initializationResult(): Promise<Record<string, unknown>> {
    if (this.o.initNever) return new Promise<Record<string, unknown>>(() => {})
    const env = this.options.env as Record<string, string | undefined> | undefined
    if (env?.MCP_CONNECTION_NONBLOCKING === '0' && this.mcpServersInFile?.some((n) => this.o.hungMcp?.includes(n)))
      return new Promise<Record<string, unknown>>(() => {})
    if (this.o.initFails) throw new Error(this.o.initFails)
    const account = this.o.account === undefined ? PAID_LOGIN : this.o.account
    return { claude_code_version: this.o.claudeVersion ?? '0.0.0-fake', ...(account ? { account } : {}) }
  }

  next(): Promise<IteratorResult<FakeSdkMessage>> {
    const m = this.out.shift()
    if (m) return Promise.resolve({ value: m, done: false })
    if (this.failure) {
      const e = this.failure
      this.failure = null
      return Promise.reject(e)
    }
    if (this.done) return Promise.resolve({ value: undefined, done: true })
    return new Promise((resolve, reject) => this.waiting.push({ resolve, reject }))
  }

  async return(): Promise<IteratorResult<FakeSdkMessage>> {
    this.end()
    return { value: undefined, done: true }
  }

  [Symbol.asyncIterator](): this {
    return this
  }
}

export type FakeSdk = {
  /** The function the runner takes as its `queryFn`. */
  queryFn: (p: { prompt: unknown; options?: Record<string, unknown> }) => FakeSdkChild
  /** Every child started, oldest first. */
  children: FakeSdkChild[]
  last(): FakeSdkChild
}

export function fakeSdkQuery(o: FakeSdkOptions = {}): FakeSdk {
  const children: FakeSdkChild[] = []
  let n = 0
  const fresh =
    o.freshId ??
    (() => {
      n++
      return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
    })
  return {
    children,
    queryFn: (p) => {
      // the real SDK (0.3.299) throws at once when `sandbox` comes with a settings FILE PATH (a settings value that is not a JSON
      // object text); a test that passes both must fail as the real thing does
      const st = p.options?.settings
      if (
        p.options?.sandbox !== undefined &&
        typeof st === 'string' &&
        !(st.trim().startsWith('{') && st.trim().endsWith('}'))
      )
        throw new Error(
          'Cannot use both a settings file path and the sandbox option. Include the sandbox configuration in your settings file instead.',
        )
      const c = new FakeSdkChild(children.length, p.prompt, p.options ?? {}, o, fresh)
      children.push(c)
      return c
    },
    last: () => {
      const c = children[children.length - 1]
      if (!c) throw new Error('no fake child started yet')
      return c
    },
  }
}
