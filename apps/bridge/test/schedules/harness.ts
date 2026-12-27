// Harness for the Schedules bridge tests (docs/SCHEDULES.md S9, WP-S1). The seam under test is the REAL bridge (live,
// in process, on an injected clock) talking to Chronos, with FakeRelay
// and FakeApp at the far end and `FakeAgent` standing in for the Claude session. Chronos's own clock follows the
// bridge's injected clock through `chronosNow`, so a 60 s loop, a midnight and a restart are real Chronos decisions.
import { setDefaultTimeout } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate as yieldToIo } from 'node:timers/promises'
import {
  type ChronosChangeT,
  type ChronosDraftT,
  newUlid,
  type SchedulerAdapter,
  type ScheduleT,
} from '@talos-app/protocol'
import { type FakeClock, FakeScheduler, fakeClock, fakeProgram, t, waitScale } from '@talos-app/testkit'
import type { Notification } from '../../src/notify.ts'
import { type AdapterMeta, ChronosAdapter, exposedEtag } from '../../src/schedules/chronos-adapter.ts'
import { advanceSteps, HARNESS_START_MS, type Harness, sleep, startHarness, tempHome, waitFor } from '../helpers.ts'
import { ChronosBox, MON_0700_EDT, TZ } from './chronos-box.ts'

/**
 * Real Chronos processes and minutes of injected time: bun's 5 s per test is too tight. Bun applies the default per test FILE,
 * so every file calls this at its top (this module is evaluated once per run, not once per file).
 */
export function longTimeouts() {
  setDefaultTimeout(t(60_000))
}
longTimeouts()

export { CHRONOS_SRC, ChronosBox, draft, MON_0700_EDT, REPO, TZ } from './chronos-box.ts'

/** A signed request frame as FakeApp returns it. */
export type Req = { id: string; request_id: string }

export type SchedHarness = Harness & {
  clock: FakeClock
  box: ChronosBox
  /** The in-memory Chronos of a start without `real` (a start with it has the box's). */
  chronos: FakeScheduler
  /** The jobs as Chronos has them now. */
  jobs(): ScheduleT[]
  /** A change made through Chronos behind the bridge's back. */
  change(c: ChronosChangeT): Promise<void>
  agent: FakeAgent
  /** Advances the injected clock (bridge and Chronos) and lets sockets breathe. */
  /** Moves the fake clock by `ms`. By default it ends with one runner tick at the final time (`catchUp: false` skips it: the capture step pins every step). */
  advance(ms: number, opts?: { catchUp?: boolean }): Promise<void>
  noteKinds(): string[]
  /** Notifications of one kind, in order. */
  notesOf(kind: string): Notification[]
  /** The files the schedule service watches now (the driven watcher; empty with `scheduleWatch: 'real'` or `false`). */
  watched(): string[]
  /** Reports a change to every watched file, as fs.watch would, then waits for the refresh it starts. */
  filesChanged(): Promise<void>
}

/**
 * A new box with the starting config and jobs a test asked for. The same start (time, config, jobs) is built through real
 * Chronos once per process and copied after that: the files are what Chronos wrote, byte for byte.
 */
const templates = new Map<string, ChronosBox>()
function freshBox(
  now: string,
  o: { sessionRunner?: 'talos' | 'hook'; approvalRequired?: boolean; jobs?: ChronosDraftT[] },
): ChronosBox {
  const settings = { sessionRunner: o.sessionRunner ?? 'talos', approvalRequired: o.approvalRequired ?? true }
  const key = JSON.stringify([now, settings, o.jobs ?? []])
  // The new box first: making it is what sweeps the temp folders of the files before this one (testTempDir, when a run shares
  // one process), the template's among them. Checked after that, a template that went with them is built again; checked
  // before, it was still there and was gone by the copy (a new file's first box failed with ENOENT).
  const box = new ChronosBox(now)
  let template = templates.get(key)
  if (!template || !existsSync(template.home)) {
    template = new ChronosBox(now)
    template.configure(settings)
    // made at midnight, before their times that day: a time that came before the job was made is not caught up
    const day = new Date(now).toLocaleDateString('en-CA', { timeZone: TZ })
    for (const j of o.jobs ?? []) template.create(j, `${day}T00:00`)
    templates.set(key, template)
  }
  return box.copyHomeFrom(template)
}

/**
 * Chronos in memory: the testkit's FakeScheduler, which passes the real one's contract suite, on the injected clock and with what the
 * bridge's sidecar knows of a job. The box's `chronos` only answers discovery. A start with `real` runs the real CLI instead.
 */
async function inMemory(
  clock: FakeClock,
  box: ChronosBox,
  o: { sessionRunner?: 'talos' | 'hook'; approvalRequired?: boolean; jobs?: ChronosDraftT[]; chronos?: FakeScheduler },
) {
  const { sessionRunner = 'talos', approvalRequired = true } = o
  const chronos = o.chronos ?? new FakeScheduler({ tz: TZ, now: clock.now(), sessionRunner, approvalRequired })
  for (const j of o.jobs ?? []) await chronos.seed(structuredClone(j))
  chronos.calls.length = 0
  const version = {
    api: 1,
    chronos: '0.5.0',
    session_runner: sessionRunner,
    approval_required: approvalRequired,
    features: ['times', 'meta', 'memory'],
  }
  fakeProgram(box.bin, `#!/bin/sh\necho '${JSON.stringify(version)}'\n`)
  const wrap = (real: SchedulerAdapter): SchedulerAdapter => {
    if (!(real instanceof ChronosAdapter)) return real // discovery found none
    const meta = (real as unknown as { o: { meta?: AdapterMeta } }).o.meta
    // as the real adapter: the revision a change carries also covers the result thread, which only the sidecar holds
    const shown = (id: string, etag: string) => exposedEtag(etag, meta?.threadOf(id) ?? null)
    const raw = (c: ChronosChangeT): ChronosChangeT => {
      if (c.op !== 'update' && c.op !== 'delete') return c
      const job = chronos['jobs'].get(c.id)
      const etag = job && chronos['schedule'](job).etag
      return { ...c, base_etag: etag && shown(c.id, etag) === c.base_etag ? etag : `sha256:${'0'.repeat(64)}` }
    }
    const known = (s: ScheduleT): ScheduleT => ({
      ...s,
      etag: shown(s.id, s.etag),
      thread_id: (meta?.threadOf(s.id) ?? null) as ScheduleT['thread_id'],
      ...(meta?.memoryOf?.(s.id) ? { memory: true } : {}),
    })
    const over = {
      async snapshot() {
        const s = await chronos.snapshot()
        return { ...s, schedules: s.schedules.map(known) }
      },
      async detail(id: string, run: string | null) {
        const d = await chronos.detail(id, run)
        return d && { ...d, detail: { ...d.detail, schedule: known(d.detail.schedule) } }
      },
      async validate(c: ChronosChangeT) {
        const v = await chronos.validate(raw(c))
        return v.ok && 'base_etag' in c
          ? { ...v, normalized: { ...v.normalized, base_etag: c.base_etag } as ChronosChangeT }
          : v
      },
      apply: (c: ChronosChangeT, etag: string | null) => chronos.apply(raw(c), etag),
    }
    return new Proxy(chronos, {
      get(target, key) {
        const v = Reflect.get(key in over ? over : target, key, target)
        if (typeof v !== 'function') return v
        return (...a: unknown[]) => {
          chronos.setNow(clock.now())
          return v.apply(target, a)
        }
      },
    })
  }
  return { chronos, wrap }
}

/**
 * The schedule service's file watch, driven by the test: it records what is watched and reports a change only when the test
 * says so. A real fs.watch answers in 0.1-15 s on a loaded Mac, or never, and every answer starts a refresh that runs real
 * Chronos at a moment no test chose. One smoke test keeps the real watch (`scheduleWatch: 'real'`).
 */
function drivenWatch() {
  const open = new Map<number, { path: string; onChange: () => void }>()
  let n = 0
  return {
    watchFn: (path: string, onChange: () => void) => {
      const id = n++
      open.set(id, { path, onChange })
      return { close: () => void open.delete(id) }
    },
    paths: () => [...open.values()].map((w) => w.path),
    fire: () => {
      for (const w of [...open.values()]) w.onChange()
    },
  }
}

/** The schedule loops' wait to arm (ms before the testkit's x3). */
const SCHED_ARMED_MS = 15_000
/** The longest startSched can wait: startHarness's, then the schedule loops arming (15 s at x3). */
export const SCHED_START_MS = HARNESS_START_MS + SCHED_ARMED_MS * waitScale()

export async function startSched(
  opts: {
    now?: string
    jobs?: ChronosDraftT[]
    sessionRunner?: 'talos' | 'hook'
    approvalRequired?: boolean
    env?: Record<string, string>
    startBridge?: boolean
    home?: string
    box?: ChronosBox
    instance?: string
    headless?: boolean
    /** Edits the starting config.json (trust mode, say) before the bridge reads it. */
    config?: NonNullable<Parameters<typeof startHarness>[0]>['config']
    /** Runs the real Chronos CLI (a process per call, about 50 ms each). The default when `box` is given. */
    real?: boolean
    /** The in-memory Chronos of an earlier start, for a bridge that restarts on it. */
    chronos?: FakeScheduler
    /** Test seam: wraps the scheduler adapter the bridge discovered. */
    wrapAdapter?: NonNullable<import('../../src/bridge-options.ts').BridgeOptions['wrapSchedulerAdapter']>
    /** The heartbeat runner's test seams (wake, work gate, time scale, crash hooks, the `gh` path). */
    heartbeat?: NonNullable<import('../../src/bridge-options.ts').BridgeOptions['heartbeat']>
    /** Discovery's budget for `chronos api version` (ms); a test that stalls it passes a short one. */
    discoveryTimeoutMs?: number
    /** Chronos's clock when it should NOT follow the injected clock (the capture step pins it per step). */
    chronosNow?: () => string
    /**
     * The service's file watch: driven by the test (default; see drivenWatch), `'real'` for a real fs.watch (the smoke test),
     * or `false` for none (the capture step, so its output is deterministic).
     */
    scheduleWatch?: boolean | 'real'
    /** Test seam: the service's watch, when a test wants its own (one that never fires, say). */
    scheduleWatchFn?: (path: string, onChange: () => void) => { close(): void }
    relay?: Parameters<typeof startHarness>[0] extends infer O ? (O extends { relay?: infer R } ? R : never) : never
  } = {},
): Promise<SchedHarness> {
  const now = opts.now ?? MON_0700_EDT
  const clock = fakeClock(now)
  const real = opts.real ?? opts.box !== undefined
  const box = opts.box ?? (real ? freshBox(now, opts) : new ChronosBox(now))
  const memory = real ? undefined : await inMemory(clock, box, opts)
  const driven = drivenWatch()
  const watchFn =
    opts.scheduleWatchFn ?? (opts.scheduleWatch === 'real' || opts.scheduleWatch === false ? undefined : driven.watchFn)
  const h = await startHarness({
    clock,
    ...(opts.home ? { home: opts.home } : {}),
    ...(opts.relay ? { relay: opts.relay } : {}),
    ...(opts.config ? { config: opts.config } : {}),
    ...(opts.startBridge !== undefined ? { startBridge: opts.startBridge } : {}),
    // Every Chronos call (claim, finish, list) is killed at the product's 15 s; on a starved box that is a lost slot the frozen clock
    // never offers again, so the limit scales with the time factor. A test that sets its own keeps it.
    env: {
      TALOS_APP_CHRONOS_BIN: box.bin,
      TALOS_APP_CHRONOS_CONFIG: box.configFile,
      TALOS_APP_SCHEDULER_TIMEOUT_S: String(t(15)),
      ...opts.env,
    },
    bridge: {
      chronosNow: opts.chronosNow ?? (() => new Date(clock.now()).toISOString()),
      // the driven watch is a fake and costs nothing; 'real' opens a real one. Only `false` turns the service's watch off
      scheduleWatch: opts.scheduleWatch !== false,
      ...(watchFn ? { scheduleWatchFn: watchFn } : {}),
      instance: opts.instance ?? `bi_${newUlid().slice(-10)}`,
      ...(opts.headless ? { headless: true } : {}),
      ...(opts.heartbeat ? { heartbeat: opts.heartbeat } : {}),
      wrapSchedulerAdapter: (a) => {
        const b = memory ? memory.wrap(a) : a
        return opts.wrapAdapter?.(b) ?? b
      },
      // The product's 5 s per `api version` call, scaled by the machine's time factor: a starved CI box can take longer than 5 s to
      // start the fake Chronos, and an unanswered discovery here means no job ever runs.
      discoveryTimeoutMs: opts.discoveryTimeoutMs ?? DISCOVERY_MS,
    },
  })
  // the bridge batches the relay's post-`ready` replay behind a settle timer; on the injected clock it needs a nudge.
  // startHarness returned only once the bridge's socket was authed, which runs onReady in the same tick, so the timer
  // is armed and this one advance closes it. Then wait for the schedule loops to be on the clock: start() spawns real
  // Chronos and arms after its first tick, and an advance before that fires nothing.
  if (opts.startBridge !== false) {
    clock.advance(300)
    const svc = h.bridge.ctx.schedules
    if (svc?.hasStarted) await waitFor(() => svc.armed, SCHED_ARMED_MS, 'the schedule loops to arm')
  }
  // FakeApp stamps real time; the bridge runs on the injected clock, so signed frames carry the injected `now` (the
  // bridge checks `ts` against its own clock). A test that wants an exact `ts` (staleness) passes `keep_ts: true`.
  const app = h.app as unknown as { sign: (f: Record<string, unknown>) => Promise<Record<string, unknown>> }
  const realSign = app.sign.bind(h.app)
  app.sign = (f) => {
    const { keep_ts, ...rest } = f
    return realSign(keep_ts ? rest : { ...rest, ts: new Date(clock.now()).toISOString() })
  }
  // spawning real Chronos is slower on a busy CI box than the testkit's 3 s default for "a frame arrives"
  for (const target of [h.app, h.relay] as Array<{
    expectFrame: (...a: never[]) => Promise<unknown>
  }>) {
    const raw = target.expectFrame.bind(target) as (
      t: string,
      p?: unknown,
      o?: Record<string, unknown>,
    ) => Promise<unknown>
    target.expectFrame = ((t: string, p?: unknown, o?: Record<string, unknown>) =>
      raw(t, p, { timeoutMs: 10_000, ...o })) as never
  }
  // what is queued ends while the socket is up: a frame that still waits for its ack would hold the bridge's own stop for 3 s
  const stop = h.stop.bind(h)
  h.stop = async () => {
    await Promise.race([h.bridge?.ctx.schedules?.idle().catch(() => {}), sleep(t(500))])
    await stop()
  }
  const agent = new FakeAgent(h)
  const sh: SchedHarness = Object.assign(h, {
    clock,
    box,
    chronos: memory?.chronos as FakeScheduler,
    jobs() {
      const m = memory?.chronos
      if (!m) return box.api<{ schedules: ScheduleT[] }>(['snapshot']).schedules
      m.setNow(clock.now())
      return [...m['jobs'].values()].map((j) => m['schedule'](j))
    },
    async change(c: ChronosChangeT) {
      if (!memory) return void box.change(c as never)
      const v = await memory.chronos.validate(c)
      if (!v.ok) throw new Error(JSON.stringify(v.errors))
      const a = await memory.chronos.apply(v.normalized, v.expectedEtag)
      if (!a.ok) throw new Error(a.message)
    },
    agent,
    async advance(ms: number, o: { catchUp?: boolean } = {}) {
      box.now = new Date(clock.now() + ms).toISOString()
      const client = h.bridge.client
      // Step under the pong watchdog. A relay round trip refreshes lastRx before the next step
      // if the clock has passed the ping interval without the bridge reading a frame.
      for (let left = ms; left > 0; left -= 40_000) {
        clock.advance(Math.min(40_000, left))
        if (client?.connected && client.silentForMs > 25_000) await relayRoundTrip(h)
        else if (!client) await yieldToIo()
      }
      // The runner loop skips a timer that fires while its previous tick still runs, and a 40 s step fires ~150 timers in
      // under 2 s of real time. A tick that began before a slot and ended after the last step leaves no tick at the final
      // time, and the slot is never offered. So: let a running tick finish, then run one tick at exactly this time. The
      // clock is not moved. (The schedule queue is the service's own public seam; the product code is unchanged.)
      const svc = h.bridge.ctx.schedules
      if (svc?.armed && o.catchUp !== false) {
        await svc.idle()
        await svc.enqueue(() => svc.runnerTick())
        await svc.idle()
      }
    },
    watched: driven.paths,
    async filesChanged() {
      driven.fire()
      // the service waits 300 ms (real time) after a change before it refreshes, so a burst of writes is one refresh: wait
      // until that timer has run (it is the service's own, on the real clock, so it cannot be advanced), then for the refresh
      const svc = h.bridge.ctx.schedules
      await waitFor(
        () => !(svc as unknown as { pokeTimer?: unknown } | undefined)?.pokeTimer,
        t(4000),
        'the refresh timer',
      )
      await svc?.idle()
    },
    noteKinds: () => h.notes.map((n) => n.meta.kind ?? ''),
    notesOf: (kind: string) => h.notes.filter((n) => n.meta.kind === kind),
  })
  return sh
}

/** Waits for the bridge to read a relay frame and for its earlier socket writes to reach the relay. */
export async function relayRoundTrip(h: Harness) {
  const nonce = newUlid()
  h.relay.sendToBridge({ type: 'ping', nonce }, { durable: false })
  await h.relay.expectFrame('pong', (f) => f.nonce === nonce, { direction: 'from_bridge' })
}

/** Runs the observation window on the injected clock, then waits for queued work and its frames. */
export async function settleSchedules(h: SchedHarness, ms: number) {
  const svc = h.bridge.ctx.schedules
  await svc?.idle()
  h.clock.advance(ms)
  await svc?.idle()
  await relayRoundTrip(h)
}

/** Restarts the bridge half of a harness in place: same Chronos, same home (sidecar, ledger), a new instance id. */
export async function restartBridge(h: SchedHarness, instance = `bi_${newUlid().slice(-10)}`): Promise<SchedHarness> {
  await h.stop()
  const next = await startSched({
    ...(h.chronos ? { chronos: h.chronos } : { box: h.box }),
    home: h.home,
    now: new Date(h.clock.now()).toISOString(),
    instance,
  })
  return next
}

/**
 * Stands in for the Claude session on a `schedule_run` notification: the same steps S6.2 tells the real agent to take,
 * through the real tools. `subAgentPrompts` is what it would hand the Agent tool (standing rules first, then the job).
 */
export class FakeAgent {
  readonly subAgentPrompts: string[] = []
  readonly log: string[] = []
  constructor(private readonly h: Harness) {}

  /** The text after step 3 of a schedule_run notification: the guard (if any) then the job. */
  static subAgentPrompt(content: string): string {
    const i = content.indexOf('--- standing rules (guard) ---')
    const j = content.indexOf('--- job ---')
    if (i >= 0) return content.slice(i)
    return content.slice(j)
  }

  async start(runId: string) {
    const r = await this.h.bridge.callTool('schedule_run_start', { run_id: runId })
    this.log.push(`start:${r.content[0]?.text}`)
    return r.content[0]?.text ?? ''
  }

  async done(runId: string, ok: boolean, summary: string, report?: string) {
    const r = await this.h.bridge.callTool('schedule_run_done', {
      run_id: runId,
      ok,
      summary,
      ...(report !== undefined ? { report } : {}),
    })
    this.log.push(`done:${r.content[0]?.text}`)
    return r.content[0]?.text ?? ''
  }

  /** The whole happy path for one notification. Returns the tool answers. */
  async run(note: Notification, opts: { ok?: boolean; summary?: string; report?: string } = {}) {
    const runId = note.meta.run_id as string
    const started = await this.start(runId)
    if (!started.startsWith('GO')) return { started, done: '' }
    this.subAgentPrompts.push(FakeAgent.subAgentPrompt(note.content))
    const thread = note.meta.thread_id as string
    await this.h.bridge.callTool('reply', { thread_id: thread, text: opts.summary ?? 'Digest posted.' })
    const done = await this.done(runId, opts.ok ?? true, opts.summary ?? 'Digest posted.', opts.report)
    return { started, done }
  }
}

/** Waits until a `schedule_run` notification (optionally for one job) has arrived. */
// The first run can wait for the service's discovery, which on the frozen clock is never asked again once it says "unanswered": its call
// limit (DISCOVERY_MS) stretches like every wait, and the wait for the first run outlasts the whole discovery (twice the call limit).
export const DISCOVERY_MS = t(5000) * waitScale()
export async function nextRun(
  h: SchedHarness,
  id?: string,
  ms = 8000 + (2 * DISCOVERY_MS) / waitScale(),
): Promise<Notification> {
  let found: Notification | undefined
  await waitFor(
    () => {
      found = h.notes.find((n) => n.meta.kind === 'schedule_run' && (!id || n.meta.schedule_id === id))
      return Boolean(found)
    },
    ms,
    `a schedule_run notification for ${id ?? 'any job'} (have ${h.noteKinds().join(',')}; ${h.bridge.ctx.schedules?.discoveryNote() ?? 'no schedule service'})`,
  )
  return found as Notification
}

export const readSidecar = (h: Harness) => {
  try {
    return JSON.parse(readFileSync(join(h.home, 'schedules-meta.json'), 'utf8')) as Record<string, unknown>
  } catch {
    return undefined
  }
}

export { advanceSteps, sleep, tempHome, waitFor }

/** What a bridge that was killed leaves in its home (instances/<id>.json, a pid that is no longer running): its claims may be closed. */
export function leaveDeadInstance(home: string, instance: string) {
  const dir = join(home, 'instances')
  mkdirSync(dir, { recursive: true })
  const pid = Bun.spawnSync(['true']).pid // exited and reaped, so not running
  writeFileSync(
    join(dir, `${instance}.json`),
    JSON.stringify({ instance, pid, started_at: 'Mon Jan  1 00:00:00 2024' }),
  )
}
