// The worker side of the hub socket (docs/OPTION-C.md "The hub socket"). A worker-mode bridge connects to main's live
// bridge over `$TALOS_APP_HOME/run/hub.sock`, says `hello` (thread, pid, the supervisor's nonce), and from then on hands it
// every frame it would have sent the relay. The hub validates, sends and acks. When the socket is down nothing is sent and the
// session says so (worker/transport.ts); it never opens the relay socket itself.
import { existsSync } from 'node:fs'
import { createConnection, type Socket } from 'node:net'
import { dirname } from 'node:path'
import {
  HUB_FEATURE_SCHEDULES,
  HUB_MAX_LINE_BYTES,
  HubHubLine,
  type HubHubLineT,
  newUlid,
  SECRET_TOOL_WAIT_MS,
} from '@talos-app/protocol'
import { addCallHeld, callHeldMs, callSignal } from '../call-note.ts'
import type { Logger } from '../log.ts'
import { MainNotAnsweringError, SendCancelledError } from '../transport.ts'
import {
  type HoldDeps,
  type HoldHub,
  type HoldOutcome,
  holdCapMs,
  holdForHub,
  mainVerdict,
  realHold,
} from '../worker/hub-hold.ts'

export type HubAckT = Extract<HubHubLineT, { t: 'ack' }>
/** An rpc answer; `lost` when none came (the hub closed, or did not answer in time): what was asked may or may not have happened. */
export type RpcAnswer = { ok: boolean; text: string; lost?: true }

const HELLO_TIMEOUT_MS = 5_000
export const OUT_TIMEOUT_MS = 15_000
/** A Schedules tool waits in main's schedule queue behind Chronos; give it longer than a frame ack. */
export const RPC_TIMEOUT_MS = 60_000
/** Longer for the tools that wait in main's schedule queue behind a Chronos call or a slow card write. */
/** slack_reply: main may queue behind other sends (each up to 45 s, one 429 wait up to 30 s), so it is held to SlackReply.RPC_BOUND_MS, below this. */
export const RPC_TIMEOUT_BY_TOOL: Record<string, number> = {
  slack_reply: 150_000,
  schedule_run_start: 150_000,
  schedule_run_done: 150_000,
  schedule_propose: 120_000,
  /** request_secret waits for the owner (SECRET_TOOL_WAIT_MS) and then answers "still waiting": the hub call must outlast that. */
  request_secret: SECRET_TOOL_WAIT_MS + 30_000,
}

/** What to do after an answer that never came: the action may or may not have run, and the next step differs per tool. */
function unansweredText(tool: string, why: string): string {
  const next: Record<string, string> = {
    schedule_run_start:
      "Check schedules_list for the run's state before doing anything else. Calling schedule_run_start again for a run you already claimed is safe: it answers GO.",
    schedule_run_done:
      "Check schedules_list for the run's state. Calling schedule_run_done again is safe: a run that is already closed answers that it is.",
    schedule_propose:
      "A card may be waiting in this thread: look at it, and don't propose the same thing again until you have. Use schedules_list to see the job's current state.",
    config_propose:
      "A card may be waiting in this thread: look at it, and don't propose the same thing again until you have.",
    request_secret:
      'A private card may be waiting in this thread: look at it, and ask again with the same name to keep waiting on it; a second card is not made.',
    slack_reply:
      'A card may be waiting in this thread, or the reply may already be in Slack: look before you reply again, and ask the owner if you cannot tell.',
  }
  return `${why} It may or may not have run. ${next[tool] ?? 'Check with schedules_list before trying again.'}`
}
const RECONNECT_MS = 3_000
/** A refused hello is asked again after RECONNECT_MS, then twice that, and so on up to this (a jitter of a fifth either way on each). */
export const REFUSED_RETRY_MAX_MS = 10_000
/** Down this long, the link is not coming back on its own: the session likely predates the main bridge it should reach. */
export const HUB_DOWN_STALE_MS = 120_000
/** A session that has never reached the hub is only "older than the main bridge" once its first tries have had time. */
const FIRST_TRIES_MS = 15_000

/** When the link went down, on this clock, as the owner's words should say it. */
const timeText = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')

/**
 * What a thread session says when it has no hub link. A short drop (the main bridge restarting) is worth a retry; a link down
 * since this bridge started, or for minutes, will not come back by waiting: the session is older than the main bridge, or the
 * main bridge is gone, and the session needs a restart.
 */
export function hubDownText(o: { since: number; now: number; everUp: boolean; startedAt: number }): string {
  const long = o.now - o.since > HUB_DOWN_STALE_MS || (!o.everUp && o.now - o.startedAt > FIRST_TRIES_MS)
  if (!long)
    return "The main bridge isn't reachable from this thread session (no hub socket). Nothing was done; try again shortly."
  const since = o.everUp ? `since ${timeText(o.since)}` : `since this session's bridge started (${timeText(o.since)})`
  return `The main bridge hasn't been reachable from this thread session ${since}, so waiting will not fix it. This session may be older than the main bridge (it was restarted or updated after this session started), and needs a restart: ask Main to restart this thread's session, or tell the owner. Nothing was done.`
}

export type HubClientOptions = {
  sockPath: string
  /**
   * Where the hub socket was before it moved to its own folder: used while `sockPath` is not there, so a worker updated
   * before the live bridge restarts still reaches it. For one release.
   */
  legacySockPath?: string
  threadId: string
  nonce: string
  pid?: number
  log: Logger
  /** Test seam. */
  reconnectMs?: number
  /** Test seam: what the hello advertises (default: everything this build does). `[]` plays an older worker. */
  features?: string[]
  /** Test seam: the clock the down time is measured on (default Date.now). */
  now?: () => number
  /** Test seam: how a send waits for the hub (the clock, the sleep, what counts as a restart, the cap). */
  hold?: Partial<HoldDeps>
}

export class HubClient {
  private sock: Socket | undefined
  private welcomed = false
  /** How many times the hub has welcomed this client: a new number is a new connection (a transport that learned something about the hub on the last one starts over). */
  welcomeCount = 0
  /** Called on every welcome, once the link takes frames again. */
  onWelcome?: () => void
  private buf = ''
  private waiters = new Map<string, (a: HubAckT) => void>()
  private rpcWaiters = new Map<string, { tool: string; done: (r: RpcAnswer) => void }>()
  private helloWait: ((ok: boolean) => void) | undefined
  private closed = false
  /** The hub refused a hello that carried `features` (an older hub's strict schema): say hello the old way from now on. */
  private plainHello = false
  private timer: ReturnType<typeof setTimeout> | undefined
  /** The hub's last refusal of our hello (shown in the log; a refused worker keeps retrying slowly). */
  lastRefusal: { code: string; message: string } | undefined
  /** Refusals in a row since the last welcome: the backoff's step, and what the log says once per change. */
  private refusals = 0
  private saidRefusal = ''
  private ensuring: Promise<boolean> | undefined

  private readonly startedAt: number
  /** Since when the link has been down (this bridge's start, until the first welcome); undefined while it is up. */
  private downAt: number | undefined
  private everUp = false

  constructor(private readonly o: HubClientOptions) {
    this.startedAt = this.now()
    this.downAt = this.startedAt
  }

  private now(): number {
    return this.o.now?.() ?? Date.now()
  }

  /** Since when the link to the main bridge has been down; undefined while it is up. For the session's own status. */
  get downSince(): number | undefined {
    return this.connected ? undefined : (this.downAt ?? this.startedAt)
  }

  /** The words for "no hub link", as long as it has been down. */
  downText(): string {
    return hubDownText({
      since: this.downSince ?? this.now(),
      now: this.now(),
      everUp: this.everUp,
      startedAt: this.startedAt,
    })
  }

  /** True once `close()` was called. */
  get isClosed(): boolean {
    return this.closed
  }

  /** A wait for the hub ran out with no welcome since: the next sends fail at once until the hub says welcome (hub-hold.ts). */
  private gaveUp = false
  /** The sends that wait for the hub, in the order they came (see `turn`). */
  private turns: Promise<void> = Promise.resolve()
  private turnsOpen = 0

  /**
   * Waits for the hub, for at most `capMs` (default: one call's whole budget), and says how it ended. Returns at once when the
   * hub is up. A wait that ran out is remembered, so the next one fails at once while nothing has been welcomed.
   */
  async hold(capMs?: number, signal?: AbortSignal): Promise<HoldOutcome> {
    // the hub socket is <home>/run/hub.sock (config.ts): Main's state is read from the same home
    const home = dirname(dirname(this.o.sockPath))
    const d = { ...realHold(() => mainVerdict(home, Date.now())), ...this.o.hold }
    const self = this
    const live: HoldHub = {
      get connected() {
        return self.connected
      },
      get lastRefusal() {
        return self.lastRefusal
      },
      get closed() {
        return self.closed
      },
      get gaveUp() {
        return self.gaveUp
      },
    }
    const r = await holdForHub(live, d, { ...(capMs !== undefined ? { capMs } : {}), ...(signal ? { signal } : {}) })
    if (!r.back && r.sticky) this.gaveUp = true
    return r
  }

  /**
   * Runs one send (`op` writes to the hub and waits for its answer) once the hub is there, and not before any send that came
   * earlier: sends that wait for the hub go in one line, and a later send, made after the hub is back while earlier ones are
   * still being let through, takes its place behind them. `op` is started in its turn; the next one is let through as soon as
   * `op` has written, not when it is answered. The wait is one budget per tool call (call-note.ts) and ends when the call does:
   * a send whose call ended is never written. Throws MainNotAnsweringError (nothing was sent) or SendCancelledError.
   * `afterMs`: how long `op` can still take once written (for the tool timeout margin).
   */
  async turn<T>(op: () => Promise<T>, afterMs = OUT_TIMEOUT_MS): Promise<T> {
    const signal = callSignal()
    if (signal?.aborted) throw new SendCancelledError()
    const queued = this.turnsOpen > 0
    if (!queued && this.connected) return op()
    // the same monotonic basis as the hold itself (realHold), so queue time and hold time add up on one clock
    const now = this.o.hold?.now ?? (() => performance.now())
    const queuedAt = now()
    const cap = holdCapMs(process.env, afterMs)
    const budget = cap - callHeldMs()
    const queueBudget = queued ? Math.max(0, budget) : undefined
    this.turnsOpen++
    const prev = this.turns
    let release = () => {}
    this.turns = new Promise<void>((r) => {
      release = r
    })
    let started = false
    try {
      const ready = await waitForTurn(prev, signal, queueBudget)
      const elapsed = queued ? Math.max(0, now() - queuedAt) : 0
      const queuedMs = ready ? elapsed : Math.max(elapsed, queueBudget ?? 0)
      addCallHeld(queuedMs)
      const remaining = budget - queuedMs
      if (!ready || (queuedMs > 0 && remaining <= 0)) {
        throw new MainNotAnsweringError(cap > 0 ? 'cap' : 'down', Math.max(callHeldMs(), queuedMs))
      }
      const h = await this.hold(Math.max(0, remaining), signal)
      addCallHeld(h.heldMs)
      if (!h.back) {
        if (h.why === 'cancelled') throw new SendCancelledError()
        // an earlier step of this call used the whole budget: that is the wait running out, not a refusal to wait
        const why = h.why === 'down' && cap > 0 && remaining <= 0 ? 'cap' : h.why
        throw new MainNotAnsweringError(why, Math.max(callHeldMs(), queuedMs + h.heldMs))
      }
      if (signal?.aborted) throw new SendCancelledError()
      const p = op()
      started = true
      this.turnsOpen--
      release()
      return p
    } finally {
      // a send that never started leaves the line, but only after the ones before it have had their turn
      if (!started) {
        this.turnsOpen--
        void prev.then(release)
      }
    }
  }

  get connected(): boolean {
    return this.welcomed && this.sock !== undefined && !this.sock.destroyed
  }

  /** Connects and says hello. Resolves true once welcomed, false on refusal or no hub. Keeps reconnecting after. */
  connect(): Promise<boolean> {
    if (this.closed) return Promise.resolve(false)
    if (this.connected) return Promise.resolve(true)
    return new Promise((resolve) => {
      let settled = false
      const legacy = this.o.legacySockPath
      const sock = createConnection(
        !existsSync(this.o.sockPath) && legacy && existsSync(legacy) ? legacy : this.o.sockPath,
      )
      const t = setTimeout(() => {
        finish(false)
        sock.destroy()
      }, HELLO_TIMEOUT_MS)
      const finish = (ok: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(t)
        this.helloWait = undefined
        resolve(ok)
      }
      this.helloWait = finish
      this.sock = sock
      this.buf = ''
      this.welcomed = false
      sock.setEncoding('utf8')
      sock.on('connect', () => {
        sock.write(
          `${JSON.stringify({
            t: 'hello',
            thread_id: this.o.threadId,
            pid: this.o.pid ?? process.pid,
            nonce: this.o.nonce,
            ...(this.features().length && !this.plainHello ? { features: this.features() } : {}),
          })}\n`,
        )
      })
      sock.on('data', (chunk: string) => this.onData(chunk))
      sock.on('error', () => {})
      sock.on('close', () => {
        const wasUp = this.welcomed
        this.welcomed = false
        if (wasUp) {
          this.plainHello = false // the plain hello was for that hub; the next one may be newer
          this.downAt = this.now()
          this.refusals = 0 // a later outage starts from the first step, not already backed off
          this.saidRefusal = ''
        }
        if (this.sock === sock) this.sock = undefined
        for (const w of this.waiters.values())
          w({ t: 'ack', frame_id: '', state: 'refused', code: 'hub_closed', message: 'the hub closed' })
        this.waiters.clear()
        for (const w of this.rpcWaiters.values())
          w.done({
            ok: false,
            lost: true,
            text: unansweredText(w.tool, 'The hub closed before the main bridge answered.'),
          })
        this.rpcWaiters.clear()
        finish(false)
        if (wasUp) this.o.log.warn('hub socket closed; replies are refused until it is back')
        this.scheduleReconnect()
      })
    })
  }

  /**
   * Not connected and not closed: stops waiting out the retry timer and says hello now (once at a time, bounded by at most two hello timeouts:
   * a try already in flight, then this one), so a reply or a request right after the record was repaired does not fail on the backoff. True when connected.
   */
  async ensureConnected(): Promise<boolean> {
    if (this.connected) return true
    if (this.closed) return false
    if (!this.ensuring)
      this.ensuring = (async () => {
        for (let i = 0; this.helloWait && i < 100; i++) await new Promise((r) => setTimeout(r, 50)) // a try already in flight finishes first
        if (this.connected) return true
        // cancelled only now: the in-flight try's close may have set a new timer, which must not dial a second socket beside ours
        if (this.timer) clearTimeout(this.timer)
        this.timer = undefined
        return await this.connect()
      })().finally(() => {
        this.ensuring = undefined
        if (!this.connected) this.scheduleReconnect()
      })
    return this.ensuring
  }

  private features(): string[] {
    return this.o.features ?? [HUB_FEATURE_SCHEDULES]
  }

  private scheduleReconnect() {
    if (this.closed || this.timer) return
    const base = this.o.reconnectMs ?? RECONNECT_MS
    // a refused hello may heal (the supervisor makes the record true), so it is asked again, slower each time and never at once
    const wait =
      this.refusals === 0
        ? base
        : Math.min(base * 2 ** Math.min(this.refusals - 1, 6), Math.max(base, REFUSED_RETRY_MAX_MS)) *
          (0.8 + Math.random() * 0.4)
    this.timer = setTimeout(() => {
      this.timer = undefined
      // a hello already in flight (ensureConnected's, or the last one) owns the socket: never a second one beside it
      if (this.helloWait || this.ensuring) return
      void this.connect()
    }, wait)
    this.timer.unref?.()
  }

  private onData(chunk: string) {
    this.buf += chunk
    if (this.buf.length > HUB_MAX_LINE_BYTES) {
      this.o.log.warn('hub sent an oversized line; reconnecting')
      this.sock?.destroy()
      return
    }
    let nl = this.buf.indexOf('\n')
    while (nl >= 0) {
      const line = this.buf.slice(0, nl)
      this.buf = this.buf.slice(nl + 1)
      this.onLine(line)
      nl = this.buf.indexOf('\n')
    }
  }

  private onLine(line: string) {
    let raw: unknown
    try {
      raw = JSON.parse(line)
    } catch {
      return
    }
    const m = HubHubLine.safeParse(raw)
    if (!m.success) return
    const msg = m.data
    if (msg.t === 'welcome') {
      this.welcomed = true
      this.welcomeCount++
      this.everUp = true
      this.downAt = undefined
      this.lastRefusal = undefined
      this.gaveUp = false
      if (this.refusals > 0) this.o.log.info('hub: hello accepted after refusals', { tries: this.refusals })
      this.refusals = 0
      this.saidRefusal = ''
      this.o.log.info('hub: connected as a thread session', { thread: msg.thread_id })
      this.helloWait?.(true)
      this.onWelcome?.()
    } else if (msg.t === 'refused') {
      this.lastRefusal = { code: msg.code, message: msg.message }
      if (msg.code === 'bad_frame' && this.features().length) this.plainHello = true
      this.refusals++
      const said = `${msg.code}:${msg.message}`
      if (said !== this.saidRefusal) {
        this.saidRefusal = said // one line per change, not one per try
        this.o.log.warn('hub refused this session; asking again', { code: msg.code, why: msg.message.slice(0, 120) })
      }
      this.helloWait?.(false)
      this.sock?.destroy()
    } else if (msg.t === 'controls') {
      // P1 (WP-OC5): controls for this worker's mod; nothing here runs them yet
      this.o.log.info('hub: controls line ignored (no mod in this worker)')
    } else if (msg.t === 'perm_result') {
      // answers a hook's request, never a worker's: nothing here asked for it
    } else if (msg.t === 'rpc_result') {
      const w = this.rpcWaiters.get(msg.id)
      if (w) {
        this.rpcWaiters.delete(msg.id)
        w.done({ ok: msg.ok, text: msg.text })
      }
    } else {
      const w = this.waiters.get(msg.frame_id)
      if (w) {
        this.waiters.delete(msg.frame_id)
        w(msg)
      }
    }
  }

  /** Hands one frame to the hub and waits for its ack (or a timeout, reported as `refused` with code `timeout`). */
  async out(frame: { type: string; id: string }, waitMs = OUT_TIMEOUT_MS): Promise<HubAckT> {
    if (!this.connected) await this.ensureConnected()
    const sock = this.sock
    if (!this.connected || !sock)
      return Promise.resolve({ t: 'ack', frame_id: frame.id, state: 'refused', code: 'hub_down', message: 'no hub' })
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        this.waiters.delete(frame.id)
        resolve({ t: 'ack', frame_id: frame.id, state: 'refused', code: 'timeout', message: 'the hub did not answer' })
      }, waitMs)
      this.waiters.set(frame.id, (a) => {
        clearTimeout(t)
        resolve(a)
      })
      sock.write(`${JSON.stringify({ t: 'out', frame })}\n`)
    })
  }

  /**
   * Asks main's bridge to run a Schedules tool for this thread (the hub decides the thread, not the request). Never rejects:
   * no hub, a hub too old to know `rpc`, or a slow one reads as `ok:false` in words the agent can act on, never as an empty answer.
   */
  async rpc(tool: string, args: Record<string, unknown>, timeoutMs?: number): Promise<RpcAnswer> {
    if (!this.connected) await this.ensureConnected()
    const sock = this.sock
    if (!this.connected || !sock) return Promise.resolve({ ok: false, text: this.downText() })
    const id = `rpc_${newUlid()}`
    const wait = timeoutMs ?? RPC_TIMEOUT_BY_TOOL[tool] ?? RPC_TIMEOUT_MS
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        this.rpcWaiters.delete(id)
        resolve({
          ok: false,
          lost: true,
          text: unansweredText(
            tool,
            'The main bridge did not answer in time (an older main bridge ignores this request).',
          ),
        })
      }, wait)
      this.rpcWaiters.set(id, {
        tool,
        done: (r) => {
          clearTimeout(t)
          resolve(r)
        },
      })
      sock.write(`${JSON.stringify({ t: 'rpc', id, tool, args })}\n`)
    })
  }

  /** Fire and forget (ephemeral frames). False when there is no hub. */
  fire(frame: { type: string; id: string }): boolean {
    if (!this.connected || !this.sock) return false
    this.sock.write(`${JSON.stringify({ t: 'out', frame })}\n`)
    return true
  }

  close(): void {
    this.closed = true
    if (this.timer) clearTimeout(this.timer)
    this.sock?.destroy()
    this.sock = undefined
    this.welcomed = false
  }
}

/** Resolves when `p` does, or rejects with SendCancelledError as soon as `signal` aborts. */
function waitForTurn(p: Promise<void>, signal: AbortSignal | undefined, timeoutMs?: number): Promise<boolean> {
  if (signal?.aborted) return Promise.reject(new SendCancelledError())
  return new Promise((resolve, reject) => {
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => finish(false), timeoutMs)
    const clean = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const onAbort = () => {
      clean()
      reject(new SendCancelledError())
    }
    const finish = (ready: boolean) => {
      clean()
      resolve(ready)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    void p.then(() => finish(true))
  })
}
