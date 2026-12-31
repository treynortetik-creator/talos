// The supervisor owns the installed stdio bridge. Each SDK query gets its own MCP connection to the same
// tools, so closing a query leaves the signed phone connection and the bridge's inbox alive.
import { randomUUID } from 'node:crypto'
import type { Options } from '@anthropic-ai/claude-agent-sdk'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { bridgeIdentity } from '../bridge-identity.ts'
import { FIRST_REQUEST_META, MAIN_CHANGED_METHOD, MAIN_SESSION_META } from '../call-note.ts'
import { paths } from '../config.ts'
import { processStartTime, sameStart } from '../proc-identity.ts'
import { REPO_DIR, resolveVersion } from '../version.ts'
import { lockNotLost } from './lock.ts'
import { supervisorNotices } from './wake-notices.ts'

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false // our own child: there is no "not allowed" here
  }
}

type Params = ConstructorParameters<typeof StdioClientTransport>[0]
type Live = {
  client: Client
  replyChanged: (owner: string) => void
  transport: StdioClientTransport
  launch: string
  /** The key id and relay address the bridge started with (ids only): a join that changes them leaves it signing with the old ones. */
  identity: string
  start: string | null
  /** Set when the bridge process went away on its own; the entry stays only so the next attach knows to relaunch. */
  dead?: boolean
  /** False while the process is still starting: an exit then is the launch failing, not the bridge dying. */
  ready: boolean
  since: number
}

/**
 * Restart pacing for a hosted bridge that dies (#733) or whose first launch fails: the wait doubles from `baseMs` to `maxMs`
 * with each death or failed launch in a row, the count clears once a bridge has stayed up `stableMs`, and after `giveUpAfter`
 * in a row the supervisor tries only every `slowMs`, for as long as it takes: without the bridge no message from the phone can
 * reach Main, so nobody else would bring it back while the owner is away (#2409).
 */
export const BRIDGE_RESTART = { baseMs: 1000, maxMs: 60_000, stableMs: 60_000, giveUpAfter: 8, slowMs: 15 * 60_000 }

/** The read is a look into a local file: a bridge that takes longer is stuck, and Main is told to read for itself. */
const FIRST_READ_MS = 5_000

export class Cancelled extends Error {
  constructor() {
    super('The bridge launch was cancelled.')
  }
}

/** `work`, or a Cancelled as soon as the owner's Stop comes. The work itself goes on: whoever started it undoes it. */
async function unlessStopped<T>(stop: AbortSignal, work: Promise<T>): Promise<T> {
  const stopped = Promise.withResolvers<never>()
  const onStop = () => stopped.reject(new Cancelled())
  if (stop.aborted) onStop()
  else stop.addEventListener('abort', onStop, { once: true })
  try {
    return await Promise.race([work, stopped.promise])
  } finally {
    stop.removeEventListener('abort', onStop)
  }
}

const identityNow = async (home: string) => JSON.stringify(await bridgeIdentity(paths(home)))

export class MainBridge {
  private live?: Live
  onWake?: () => void
  readonly replyChanged = (owner: string) => {
    if (this.up) this.live?.replyChanged(owner)
  }
  private session?: AbortController
  /** Names the Main session that reads the inbox: one per start of Main; a relaunched bridge keeps it. */
  mainSession = ''
  private restartTimer?: ReturnType<typeof setTimeout>
  /**
   * What a relaunch needs without a Main turn: the last launch parameters and the home whose lock proves we are the supervisor.
   * `ran`: a bridge came up with these parameters once.
   */
  private last?: { params: Params; launch: string; home: string; ran: boolean }
  /** Bumped by close(): a launch that sees it changed was cancelled and undoes itself. */
  private gen = 0
  private queue: Promise<void> = Promise.resolve()
  /** Aborted by cancelStart() and then replaced: what runs or waits under it is over, what comes later is not. */
  private stopping = new AbortController()
  /** Starts of Main in attach() now, waiting their turn or launching. */
  private starts = 0
  /** The end of a launch that was undone: its process can take seconds to go, and close() waits for it. */
  private undoing: Promise<void> = Promise.resolve()
  private streak = 0
  private waited = 0
  private readonly pace: typeof BRIDGE_RESTART
  private readonly lockStartOf?: (pid: number) => string | null
  private readonly makeTransport: (p: Params) => StdioClientTransport
  /** Asked right before a relaunch of its own: false puts it off to the next try (a bridge that starts ends the one that runs). */
  mayRelaunch?: () => boolean
  private waitSaid = false

  constructor(
    private readonly build = () => resolveVersion(REPO_DIR).commit,
    private readonly startOf = processStartTime,
    private readonly audit: (event: string, fields?: Record<string, string>) => void = () => {},
    opts: Partial<typeof BRIDGE_RESTART> & {
      makeTransport?: (p: Params) => StdioClientTransport
      /** How the supervisor lock's start time is read (a test replaces `ps`); default: the real one. */
      lockStartOf?: (pid: number) => string | null
    } = {},
  ) {
    this.pace = { ...BRIDGE_RESTART, ...opts }
    this.makeTransport = opts.makeTransport ?? ((p) => new StdioClientTransport(p))
    this.lockStartOf = opts.lockStartOf
  }

  owns(pid: number) {
    const live = this.live
    return !!live?.start && live.transport.pid === pid && sameStart(live.start, this.startOf(pid))
  }

  /**
   * `owns` for the look every second, without starting `ps`: the pid is of a child this process started and verified, the transport
   * drops it when the child ends, and a signal test sees a dead one before that.
   */
  runs(pid: number) {
    const live = this.live
    return !!live?.start && !live.dead && live.transport.pid === pid && alive(pid)
  }

  /** A bridge runs now. */
  get up() {
    return !!this.live?.ready && !this.live.dead
  }

  /**
   * What waits for Main, read here to start the turn `uuid` with it (main-first-request.ts): the text `read_inbound` would give, or ''
   * when Main has to read it itself. Rejects when no bridge of ours runs or it did not answer in time: it may have been taken then.
   */
  async readFirst(uuid: string): Promise<string> {
    const session = this.session
    if (!session || !this.live || !this.up) throw new Error('no bridge')
    const _meta = { [MAIN_SESSION_META]: this.mainSession, [FIRST_REQUEST_META]: uuid }
    const r = await this.live.client.callTool({ name: 'read_inbound', arguments: {}, _meta }, undefined, {
      signal: session.signal,
      timeout: FIRST_READ_MS,
    })
    const [block] = Array.isArray(r.content) ? r.content : []
    return r.isError !== true && block?.type === 'text' && typeof block.text === 'string' ? block.text : ''
  }

  private telling = false
  /**
   * Main's turn began or ended (`run/main-sdk-live` says which): the bridge looks now, not at its next pass. Told once the step at hand is
   * over, so an end that starts the next turn at once is not shown as a rest. Told to nobody, the pass still finds it.
   */
  mainChanged() {
    if (this.telling) return
    this.telling = true
    setImmediate(() => {
      this.telling = false
      if (this.up) void this.live?.client.notification({ method: MAIN_CHANGED_METHOD } as never).catch(() => {})
    })
  }

  endSession() {
    this.session?.abort()
    this.session = undefined
  }

  async close() {
    this.gen++ // every launch or relaunch in flight sees this and undoes itself
    this.endSession()
    clearTimeout(this.restartTimer)
    this.restartTimer = undefined
    this.last = undefined
    const live = this.live
    this.live = undefined
    await Promise.all([live?.client.close(), this.undoing])
  }

  /**
   * The owner's Stop (#2436): a start of Main in attach() ends at once, and so does the launch it runs or waits behind, which can
   * hang for a minute. Main is not started, but the bridge is the phone's way to this Mac, so it is launched again on its own soon.
   * With no start of Main here nobody waits, and a relaunch in progress goes on.
   */
  cancelStart() {
    if (!this.starts) return
    this.stopping.abort()
    this.stopping = new AbortController()
  }

  /**
   * close() for the owner's Restart, where a start of Main follows: what a relaunch needs is kept, so that a start that fails is
   * still retried on its own (#2409) and the tap never leaves less than there was before it.
   */
  async closeForRestart() {
    const last = this.last
    const closed = this.close() // clears `last` before its first wait
    this.last = last
    await closed
  }

  /** After closeForRestart(): the start is over. When it brought no bridge (it failed or waits before attach()), the old one is retried. */
  retryIfDown() {
    if (!this.live) this.scheduleRestart('owner_restart')
  }

  /** One launch or relaunch at a time: a second caller waits for the first and then looks at what is true. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn)
    this.queue = run.then(
      () => {},
      () => {},
    )
    return run
  }

  /**
   * Starts the stdio bridge and keeps a watch on its process: an exit we did not ask for schedules a relaunch. Failure closes
   * only this launch's own client (Main's proxy session is not touched); a close() or the owner's Stop meanwhile cancels it quietly.
   */
  private async launchBridge(params: Params, launch: string, home: string, gen: number, stop: AbortSignal) {
    const identity = await identityNow(home)
    if (this.gen !== gen || stop.aborted) throw new Cancelled() // nothing was started yet
    const client = new Client({ name: 'talos-supervisor', version: '1' })
    const transport = this.makeTransport(params)
    const live: Live = {
      client,
      replyChanged: supervisorNotices(client, () => {
        if (this.live === live && this.up) this.onWake?.()
      }),
      transport,
      launch,
      identity,
      start: null,
      since: Date.now(),
      ready: false,
    }
    this.live = live
    client.onclose = () => {
      if (!live.ready || this.live !== live) return // still starting (the caller sees the error) or closed on purpose
      live.dead = true
      if (Date.now() - live.since >= this.pace.stableMs) this.streak = 0
      this.scheduleRestart('exited')
    }
    try {
      await unlessStopped(stop, client.connect(transport))
      live.start = transport.pid === null ? null : this.startOf(transport.pid)
      if (!live.start) throw new Error('The supervisor could not verify the bridge process.')
      if (live.identity.includes('"key":""')) live.identity = await identityNow(home) // a first start makes its key now
      if (this.gen !== gen) throw new Cancelled()
    } catch (error) {
      if (this.live === live) this.live = undefined
      this.undoing = client.close().catch(() => {})
      await this.undoing
      throw this.gen !== gen ? new Cancelled() : error
    }
    live.ready = true
    this.last = { params, launch, home, ran: true }
    return live
  }

  /** After a launch the owner's Stop cancelled: tried again soon. It did not fail, so it neither counts nor waits like a failure. */
  private restartSoon(why: string) {
    if (!this.last || this.restartTimer) return
    this.relaunchIn(this.pace.baseMs, why)
  }

  private scheduleRestart(why: string) {
    if (!this.last || this.restartTimer) return
    const slow = this.streak >= this.pace.giveUpAfter
    if (this.streak === this.pace.giveUpAfter)
      this.audit('main_bridge_restart_slowed', { why, attempts: String(this.streak) })
    const delay = slow ? this.pace.slowMs : Math.min(this.pace.baseMs * 2 ** this.streak, this.pace.maxMs)
    this.streak++
    this.relaunchIn(delay, why)
  }

  private relaunchIn(delay: number, why: string) {
    this.waited = delay
    const gen = this.gen
    this.restartTimer = setTimeout(() => void this.relaunch(why, gen), delay)
    this.restartTimer.unref?.()
  }

  private relaunch(why: string, gen: number) {
    this.restartTimer = undefined
    return this.serial(async () => {
      const stop = this.stopping.signal
      const last = this.last
      // closed, replaced by an attach, or already relaunched while this waited its turn
      if (this.gen !== gen || !last || (this.live && !this.live.dead)) return
      if (!lockNotLost(last.home, this.lockStartOf)) {
        this.last = undefined // another supervisor owns the home now: it hosts its own bridge
        return
      }
      if (this.mayRelaunch?.() === false) {
        if (!this.waitSaid) this.audit('main_bridge_restart_waits', { why })
        this.waitSaid = true
        this.relaunchIn(this.pace.maxMs, why) // a wait is no failed try: it neither counts nor slows the next look
        return
      }
      this.waitSaid = false
      const waited = this.waited
      const old = this.live
      this.live = undefined
      await old?.client.close().catch(() => {})
      if (this.gen !== gen) return
      try {
        await this.launchBridge(last.params, last.launch, last.home, gen, stop)
        this.audit('main_bridge_restarted', { why, delay_ms: String(waited) })
      } catch (error) {
        if (this.gen !== gen) return
        if (error instanceof Cancelled) return this.restartSoon(why)
        this.audit('main_bridge_restart_failed', {
          why,
          delay_ms: String(waited),
          error: (error as Error).message.slice(0, 200),
        })
        this.scheduleRestart(why)
      }
    })
  }

  /** `stopped`: the owner's Stop came before this call, so it ends at once like one a cancelStart() finds waiting. */
  async attach(options: Options, home: string, stopped = false) {
    const entry = options.mcpServers?.['talos-app']
    // An explicit MCP file carries the owner's launch policy. It stays with the SDK.
    if (!entry || !('command' in entry) || !lockNotLost(home, this.lockStartOf)) return this.close()
    const env: Record<string, string> = {}
    for (const [key, value] of Object.entries(options.env ?? {})) if (value !== undefined) env[key] = value
    const params = {
      command: entry.command,
      args: [...(entry.args ?? []), '--supervisor-host'],
      env: { ...env, ...entry.env },
      cwd: options.cwd,
    }
    const build = this.build()
    const launch = JSON.stringify([params, build])
    const own = { params, launch, home, ran: false }
    const stop = this.stopping.signal
    const asked = this.gen
    this.starts++
    const turn = this.serial(async () => {
      if (stop.aborted) {
        // stopped before its turn: Main gets nothing, and a home with no bridge at all still gets one for the phone. Not after a
        // close() or another start since: that one decided what is hosted.
        if (this.gen === asked && !this.live) {
          this.last ??= own
          this.restartSoon('start_stopped')
        }
        throw new Cancelled()
      }
      const live = this.live
      if (build && live?.ready && !live.dead && live.transport.pid && live.launch === launch) {
        if (live.identity === (await identityNow(home))) return
      }
      const relaunching = !!live?.dead && live.launch === launch
      const waited = this.waited
      // the old bridge goes, and so does a timer that would relaunch it; Main's session ends below with the new one
      const gen = this.gen + 1
      const before = this.last?.ran ? this.last : undefined
      const closed = this.close()
      this.last = before ?? own // what a close() for a Restart keeps while this launch runs
      await closed
      try {
        await this.launchBridge(params, launch, home, gen, stop)
      } catch (error) {
        // A close() meanwhile was asked for: it decided what is retried. launchBridge has undone its own launch.
        if (this.gen !== gen) throw error
        const ended = this.close()
        // Main cannot start without its bridge, and only the bridge can bring the phone message that would try again. So it is
        // retried on its own: the one that ran before (#2409), or this one when none ever ran (the first start after the Mac
        // restarts, with nobody there). After the owner's Stop that is soon and not a failure.
        this.last = before ?? own
        if (error instanceof Cancelled) this.restartSoon('start_stopped')
        else this.scheduleRestart('start_failed')
        await ended
        throw error
      }
      this.streak = relaunching ? this.streak : 0
      if (relaunching) this.audit('main_bridge_restarted', { why: 'exited', delay_ms: String(waited) })
    })
    if (stopped) this.cancelStart()
    try {
      await unlessStopped(stop, turn)
    } finally {
      this.starts--
    }
    if (!this.live) throw new Error('The bridge is not running.')
    const { client } = this.live
    this.endSession()
    const session = new AbortController()
    this.session = session
    this.mainSession = randomUUID()
    const instructions = client.getInstructions()
    const instance = new McpServer(client.getServerVersion() ?? { name: 'talos-app', version: '1' }, {
      capabilities: { tools: {} },
      ...(instructions ? { instructions } : {}),
    })
    instance.server.setRequestHandler(ListToolsRequestSchema, (req, extra) =>
      (this.live?.client ?? client).listTools(req.params, { signal: AbortSignal.any([session.signal, extra.signal]) }),
    )
    instance.server.setRequestHandler(CallToolRequestSchema, (req, extra) => {
      session.signal.throwIfAborted()
      const token = req.params._meta?.progressToken
      const { [FIRST_REQUEST_META]: _, ...meta } = req.params._meta ?? {} // only this process says that, never a caller
      const params = { ...req.params, _meta: { ...meta, [MAIN_SESSION_META]: this.mainSession } }
      return (this.live?.client ?? client).callTool(params, undefined, {
        signal: AbortSignal.any([session.signal, extra.signal]),
        timeout: 2_147_483_647, // caller cancellation and the query lifetime bound the call
        ...(token === undefined
          ? {}
          : {
              onprogress: (p) => {
                void extra
                  .sendNotification({ method: 'notifications/progress', params: { ...p, progressToken: token } })
                  .catch(() => {})
              },
            }),
      })
    })
    options.mcpServers = { ...options.mcpServers, 'talos-app': { type: 'sdk', name: 'talos-app', instance } }
  }
}
