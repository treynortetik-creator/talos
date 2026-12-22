// The supervisor owns the installed stdio bridge. Each SDK query gets its own MCP connection to the same
// tools, so closing a query leaves the signed phone connection and the bridge's inbox alive.
import type { Options } from '@anthropic-ai/claude-agent-sdk'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { bridgeIdentity } from '../bridge-identity.ts'
import { paths } from '../config.ts'
import { processStartTime, sameStart } from '../proc-identity.ts'
import { REPO_DIR, resolveVersion } from '../version.ts'
import { lockNotLost } from './lock.ts'

type Params = ConstructorParameters<typeof StdioClientTransport>[0]
type Live = {
  client: Client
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
 * Restart pacing for a hosted bridge that dies (#733): the wait doubles from `baseMs` to `maxMs` with each death or failed
 * relaunch in a row, the count clears once a bridge has stayed up `stableMs`, and after `giveUpAfter` in a row the supervisor
 * tries only every `slowMs`, for as long as it takes: without the bridge no message from the phone can reach Main, so nobody else
 * would bring it back while the owner is away (#2409).
 */
export const BRIDGE_RESTART = { baseMs: 1000, maxMs: 60_000, stableMs: 60_000, giveUpAfter: 8, slowMs: 15 * 60_000 }

class Cancelled extends Error {
  constructor() {
    super('The bridge launch was cancelled.')
  }
}

const identityNow = async (home: string) => JSON.stringify(await bridgeIdentity(paths(home)))

export class MainBridge {
  private live?: Live
  private session?: AbortController
  private restartTimer?: ReturnType<typeof setTimeout>
  /** What a relaunch needs without a Main turn: the last launch parameters and the home whose lock proves we are the supervisor. */
  private last?: { params: Params; build: string; launch: string; home: string }
  /** Bumped by close(): a launch that sees it changed was cancelled and undoes itself. */
  private gen = 0
  private queue: Promise<void> = Promise.resolve()
  private streak = 0
  private waited = 0
  private readonly pace: typeof BRIDGE_RESTART
  private readonly lockStartOf?: (pid: number) => string | null
  private readonly makeTransport: (p: Params) => StdioClientTransport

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
    await live?.client.close()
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
   * only this launch's own client (Main's proxy session is not touched); a close() meanwhile cancels it quietly.
   */
  private async launchBridge(params: Params, launch: string, build: string, home: string, gen: number) {
    const client = new Client({ name: 'talos-supervisor', version: '1' })
    const transport = this.makeTransport(params)
    const live: Live = {
      client,
      transport,
      launch,
      identity: await identityNow(home),
      start: null,
      since: Date.now(),
      ready: false,
    }
    this.live = live
    this.last = { params, build, launch, home }
    client.onclose = () => {
      if (!live.ready || this.live !== live) return // still starting (the caller sees the error) or closed on purpose
      live.dead = true
      if (Date.now() - live.since >= this.pace.stableMs) this.streak = 0
      this.scheduleRestart('exited')
    }
    try {
      await client.connect(transport)
      live.start = transport.pid === null ? null : this.startOf(transport.pid)
      if (!live.start) throw new Error('The supervisor could not verify the bridge process.')
      if (live.identity.includes('"key":""')) live.identity = await identityNow(home) // a first start makes its key now
      if (this.gen !== gen) throw new Cancelled()
    } catch (error) {
      if (this.live === live) this.live = undefined
      await client.close().catch(() => {})
      throw this.gen !== gen ? new Cancelled() : error
    }
    live.ready = true
    return live
  }

  private scheduleRestart(why: string) {
    if (!this.last || this.restartTimer) return
    const slow = this.streak >= this.pace.giveUpAfter
    if (this.streak === this.pace.giveUpAfter)
      this.audit('main_bridge_restart_slowed', { why, attempts: String(this.streak) })
    const delay = slow ? this.pace.slowMs : Math.min(this.pace.baseMs * 2 ** this.streak, this.pace.maxMs)
    this.streak++
    this.waited = delay
    const gen = this.gen
    this.restartTimer = setTimeout(() => void this.relaunch(why, gen), delay)
    this.restartTimer.unref?.()
  }

  private relaunch(why: string, gen: number) {
    this.restartTimer = undefined
    return this.serial(async () => {
      const last = this.last
      // closed, replaced by an attach, or already relaunched while this waited its turn
      if (this.gen !== gen || !last || (this.live && !this.live.dead)) return
      if (!lockNotLost(last.home, this.lockStartOf)) {
        this.last = undefined // another supervisor owns the home now: it hosts its own bridge
        return
      }
      const waited = this.waited
      const old = this.live
      this.live = undefined
      await old?.client.close().catch(() => {})
      if (this.gen !== gen) return
      try {
        await this.launchBridge(last.params, last.launch, last.build, last.home, gen)
        this.audit('main_bridge_restarted', { why, delay_ms: String(waited) })
      } catch (error) {
        if (error instanceof Cancelled || this.gen !== gen) return
        this.audit('main_bridge_restart_failed', {
          why,
          delay_ms: String(waited),
          error: (error as Error).message.slice(0, 200),
        })
        this.scheduleRestart(why)
      }
    })
  }

  async attach(options: Options, home: string) {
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
    await this.serial(async () => {
      const live = this.live
      if (build && live?.ready && !live.dead && live.transport.pid && live.launch === launch) {
        if (live.identity === (await identityNow(home))) return
      }
      const relaunching = !!live?.dead && live.launch === launch
      const waited = this.waited
      // the old bridge goes, and so does a timer that would relaunch it; Main's session ends below with the new one
      const gen = this.gen + 1
      const before = this.last
      await this.close()
      try {
        await this.launchBridge(params, launch, build ?? '', home, gen)
      } catch (error) {
        await this.close()
        // Main cannot start without its bridge, and only the bridge can bring the phone message that would try again. So the
        // one that ran before, if any, is retried on its own (#2409). Not after a close(): that one was asked for.
        if (!(error instanceof Cancelled)) {
          this.last = before
          this.scheduleRestart('start_failed')
        }
        throw error
      }
      this.streak = relaunching ? this.streak : 0
      if (relaunching) this.audit('main_bridge_restarted', { why: 'exited', delay_ms: String(waited) })
    })
    if (!this.live) throw new Error('The bridge is not running.')
    const { client } = this.live
    this.endSession()
    const session = new AbortController()
    this.session = session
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
      return (this.live?.client ?? client).callTool(req.params, undefined, {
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
