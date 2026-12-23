// A thread's own session is up and connected to the hub (it said hello), but the supervisor's workers.json says something the hub
// can tell is stale: an entry the Mac set aside, or a stop nobody asked for. The owner's next message and the thread's scheduled
// job then reach that session, waking it, and do not go to main. Where the file says something that is not stale (failed, a stale
// heartbeat, a stop the owner or an update asked for, the governor, the cap, the idle limit) main answers as it always did.
// A scheduled run that its session cannot take is main's, as before. Real hub bridge and real worker-mode bridges over the
// FakeRelay, a workers.json written the way the supervisor writes it.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { newUlid, WakeFile, WORKERS_UNREADABLE_KEY } from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import { Bridge } from '../src/bridge.ts'
import { loadEnv } from '../src/config.ts'
import { pgidOf } from '../src/hub/server.ts'
import { createLogger, nullLogger } from '../src/log.ts'
import { advanceSteps, type Harness, sleep, startHarness, waitFor } from './helpers.ts'

// real bridges and minutes of injected time: what a start and the waits below take on a loaded machine
setDefaultTimeout(t(60_000))

const NONCE = 'test-nonce-0123456789abcdef'
const MIN = 60_000
let h: Harness | undefined
let logLines: string[] = []
const workers: Bridge[] = []
afterEach(async () => {
  for (const w of workers.splice(0)) await w.stop()
  if (h) (h.bridge.ctx as { schedules?: unknown }).schedules = undefined // the stand-in of asSessionJob is no service to stop
  await h?.stop()
  h = undefined
})

const thread = (id: string, name: string) => ({
  id,
  name,
  kind: 'fixed',
  order: 5,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
  session: 'dedicated',
})

async function hub(clock?: ReturnType<typeof fakeClock>): Promise<Harness> {
  logLines = []
  h = await startHarness({
    ...(clock ? { clock } : {}),
    bridge: { logger: createLogger(null, 'info', (l) => logLines.push(l)) },
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      threads: [...c.threads, thread('trip', 'Trip')],
      dedicated: { enabled: true },
    })) as never,
  })
  await waitFor(() => existsSync(join(h?.home as string, 'run', 'hub.sock')))
  return h
}

type Opts = { stale?: boolean; aside?: boolean; now?: number; pad?: number }
function workersText(home: string, state: string, extra: Record<string, unknown>, o: Opts) {
  const at = new Date((o.now ?? Date.now()) - (o.stale ? 60_000 : 0)).toISOString()
  return `${JSON.stringify({
    v: 1,
    supervisor: { pid: 1, heartbeat_at: at, workers_supported: true, reads_control: true },
    threads: {
      trip: {
        state,
        session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
        tmux: 't-trip',
        pane_pid: pgidOf(process.pid) as number,
        cwd: home,
        ...extra,
      },
    },
    ...(o.aside ? { [WORKERS_UNREADABLE_KEY]: { trip: '{"state":"from_a_newer_mac"}' } } : {}),
  })}${' '.repeat(o.pad ?? 0)}\n`
}
function writeWorkers(home: string, state: string, extra: Record<string, unknown> = {}, o: Opts = {}) {
  writeFileSync(join(home, 'workers.json'), workersText(home, state, extra, o))
  mkdirSync(join(home, 'workers', 'trip'), { recursive: true })
  writeFileSync(join(home, 'workers', 'trip', 'nonce'), NONCE)
}

/** The cards that offer the owner "Have Main take it" for an owner message nobody could answer (it is no longer given to main on its own). */
const offerCards = (hh: Harness) =>
  hh.relay.frames.filter(
    (r) =>
      r.direction === 'from_bridge' &&
      r.frame.type === 'card.create' &&
      typeof (r.frame.card.payload as { thread_offer?: unknown } | undefined)?.thread_offer === 'object',
  )
const gotOffer = (hh: Harness) => waitFor(() => offerCards(hh).length > 0, 4000, 'the offer card')

async function connectWorker(hh: Harness): Promise<Bridge> {
  const w = await Bridge.create({
    env: loadEnv({
      TALOS_APP_HOME: hh.home,
      TALOS_APP_RELAY_URL: hh.relay.httpUrl,
      TALOS_APP_WORKER_THREAD: 'trip',
      TALOS_APP_WORKER_NONCE: NONCE,
    }),
    logger: nullLogger,
  })
  workers.push(w)
  expect(await w.startWorker(), JSON.stringify(w.hubClient?.lastRefusal)).toBe(true)
  return w
}

/** The thread session's MCP process gets SIGTERM and Claude Code starts a new one: the old connection closes, a new hello follows. */
async function restartWorker(hh: Harness, old: Bridge): Promise<Bridge> {
  await old.stop()
  workers.splice(workers.indexOf(old), 1)
  await waitFor(() => !hh.bridge.hub?.connectedThreads().includes('trip'), 3000, 'the old connection to close')
  const fresh = await connectWorker(hh)
  expect(hh.bridge.hub?.connectedThreads()).toEqual(['trip'])
  return fresh
}

const scheduleRun = (id: string) => ({
  content: 'Run the weekly report',
  meta: {
    kind: 'schedule_run',
    trust: 'owner',
    thread_id: 'trip',
    schedule_id: id,
    run_id: `r_${newUlid()}`,
    message_id: `m_${newUlid()}`,
  },
})

/** The schedules service saying the job is a plain session job. */
function asSessionJob(hh: Harness) {
  ;(hh.bridge.ctx as { schedules?: unknown }).schedules = {
    sessionOnly: () => true,
    stop: () => {},
    idle: async () => {},
    childrenEnded: async () => {},
  }
}

const wakePath = (hh: Harness) => join(hh.home, 'workers', 'trip', 'wake')
/** Waits for a wake file on an injected clock: it is nudged, so the inbound settle window can end. */
const waitForWake = (hh: Harness, clock: ReturnType<typeof fakeClock>) =>
  waitFor(
    () => {
      clock.advance(50)
      return existsSync(wakePath(hh))
    },
    4000,
    'the wake',
  )
const hubLiveLines = () => logLines.filter((l) => l.includes('worker_route_hub_live')).length
const readInbound = async (w: Bridge) => JSON.parse((await w.callTool('read_inbound', {})).content[0]?.text ?? '{}')

describe('a thread session that reconnected to the hub (its MCP process restarted)', () => {
  for (const state of ['live', 'busy'] as const) {
    test(`${state}: an owner message goes to it, not to main`, async () => {
      const hh = await hub()
      writeWorkers(hh.home, state)
      const w = await restartWorker(hh, await connectWorker(hh))
      const sent = await hh.app.sendMessage('trip', 'Find a hotel near the station')
      await waitFor(() => existsSync(wakePath(hh)), 4000, 'the thread session is woken')
      const wake = WakeFile.parse(JSON.parse(readFileSync(wakePath(hh), 'utf8')))
      expect(wake.message_ids).toEqual([sent.client_msg_id as string])
      await sleep(100) // timing-ok: negative window: nothing may reach main
      expect(hh.notes).toHaveLength(0)
      expect((await readInbound(w)).messages).toHaveLength(1)
    })

    test(`${state}: a scheduled job of the thread goes to its session, not to main`, async () => {
      const hh = await hub()
      writeWorkers(hh.home, state)
      asSessionJob(hh)
      const w = await restartWorker(hh, await connectWorker(hh))
      await hh.bridge.router?.route(scheduleRun('s1') as never)
      await waitFor(() => existsSync(wakePath(hh)), 4000, 'the thread session is woken')
      expect(hh.notes).toHaveLength(0)
      const r = await readInbound(w)
      expect(r.messages).toHaveLength(1)
      expect(r.messages[0].meta.kind).toBe('schedule_run')
    })
  }
})

// the hub knows the session is there; the supervisor's word about it is the kind that goes stale
describe('a verified session is connected and workers.json says a stale thing', () => {
  const stale: [string, () => { state: string; extra?: Record<string, unknown>; o?: Opts }][] = [
    ['a set-aside entry (unreadable_threads)', () => ({ state: 'live', o: { aside: true } })],
    ['stopping with no reason recorded', () => ({ state: 'stopping' })],
    ['stopping after a crash', () => ({ state: 'stopping', extra: { stopped_why: 'crash' } })],
    ['stopping after an interruption', () => ({ state: 'stopping', extra: { stopped_why: 'interrupted' } })],
    [
      'stopping for a reason this build does not know',
      () => ({ state: 'stopping', extra: { stopped_why: 'from_newer' } }),
    ],
  ]
  for (const [name, mk] of stale) {
    test(`${name}: an owner message wakes the session, not main, with one audit line`, async () => {
      const hh = await hub()
      const c = mk()
      writeWorkers(hh.home, 'live')
      const w = await connectWorker(hh)
      writeWorkers(hh.home, c.state, c.extra, c.o)
      const sent = await hh.app.sendMessage('trip', 'Find a hotel near the station')
      await waitFor(() => existsSync(wakePath(hh)) || hh.notes.length > 0, 4000, 'a route')
      expect(hh.notes.map((n) => n.meta.routed)).toEqual([])
      expect(WakeFile.parse(JSON.parse(readFileSync(wakePath(hh), 'utf8'))).message_ids).toEqual([
        sent.client_msg_id as string,
      ])
      await hh.app.sendMessage('trip', 'And a restaurant')
      await sleep(100) // timing-ok: the second message is routed too
      expect(hubLiveLines()).toBe(1) // said once for the cause, not once per message
      expect((await readInbound(w)).messages.length).toBeGreaterThan(0)
    })

    test(`${name}: a scheduled job goes to its session, not to main`, async () => {
      const hh = await hub()
      const c = mk()
      writeWorkers(hh.home, 'live')
      asSessionJob(hh)
      await connectWorker(hh)
      writeWorkers(hh.home, c.state, c.extra, c.o)
      await hh.bridge.router?.route(scheduleRun('s2') as never)
      await waitFor(() => existsSync(wakePath(hh)), 4000, 'the session is woken for the run')
      expect(hh.notes).toEqual([])
    })
  }
})

// what the hub is NOT believed about: these are main's, as on main, with a session connected
describe('a verified session is connected but the supervisor says it is going away or failed', () => {
  const going: [string, Record<string, unknown>, Opts][] = [
    ['a stop for the owner', { stopped_why: 'owner' }, {}],
    ['a stop for the usage governor', { stopped_why: 'governor' }, {}],
    ['a stop for the live cap', { stopped_why: 'cap' }, {}],
    ['a stop for the idle limit', { stopped_why: 'idle' }, {}],
  ]
  for (const [name, extra, o] of going)
    test(`stopping: ${name} is offered to the owner (not given to main), the session is not woken or restarted`, async () => {
      const hh = await hub()
      writeWorkers(hh.home, 'live')
      await connectWorker(hh)
      writeWorkers(hh.home, 'stopping', extra, o)
      await hh.app.sendMessage('trip', 'Find a hotel')
      await gotOffer(hh)
      expect(hh.notes).toHaveLength(0)
      expect(existsSync(wakePath(hh))).toBe(false)
      expect(hubLiveLines()).toBe(0)
    })

  test('an update restart: the owner message waits a minute first (thread-offer-hold.test.ts): no card yet, nothing for main', async () => {
    const hh = await hub()
    writeWorkers(hh.home, 'live')
    await connectWorker(hh)
    writeWorkers(hh.home, 'stopping', { stopped_why: 'restart' })
    await hh.app.sendMessage('trip', 'Find a hotel')
    await waitFor(() => existsSync(wakePath(hh)), 4000, 'the held message is named in the thread wake')
    expect(hh.notes).toHaveLength(0)
    expect(hubLiveLines()).toBe(0)
  })

  test('failed (any reason) with a session connected is offered to the owner, not given to main', async () => {
    const hh = await hub()
    writeWorkers(hh.home, 'live')
    await connectWorker(hh)
    writeWorkers(hh.home, 'failed', { error: { code: 'start_failed', at: new Date().toISOString() } })
    await hh.app.sendMessage('trip', 'Find a hotel')
    await gotOffer(hh)
    expect(hh.notes).toHaveLength(0)
    expect(hubLiveLines()).toBe(0)
  })

  test('a stale supervisor heartbeat with a session connected is offered to the owner, not given to main', async () => {
    const hh = await hub()
    writeWorkers(hh.home, 'live')
    await connectWorker(hh)
    writeWorkers(hh.home, 'live', {}, { stale: true })
    await hh.app.sendMessage('trip', 'Find a hotel')
    await gotOffer(hh)
    expect(hh.notes).toHaveLength(0)
  })

  test('no session connected: a set-aside entry is still offered to the owner, not given to main', async () => {
    const hh = await hub()
    writeWorkers(hh.home, 'live', {}, { aside: true })
    await hh.app.sendMessage('trip', 'Find a hotel')
    await gotOffer(hh)
    expect(hh.notes).toHaveLength(0)
  })

  test('a scheduled job whose session is failed runs in main, as before', async () => {
    const hh = await hub()
    writeWorkers(hh.home, 'live')
    asSessionJob(hh)
    await connectWorker(hh)
    writeWorkers(hh.home, 'failed', { error: { code: 'start_failed', at: new Date().toISOString() } })
    await hh.bridge.router?.route(scheduleRun('s3') as never)
    await hh.waitNotes(1)
    expect(hh.notes[0]?.meta).toMatchObject({ routed: 'fallback' })
  })

  test('a fallback logs one structured line with the binding and the specific reason, and no message text', async () => {
    const hh = await hub()
    writeWorkers(hh.home, 'live')
    asSessionJob(hh)
    await connectWorker(hh)
    writeWorkers(hh.home, 'stopping', { stopped_why: 'governor' })
    await hh.bridge.router?.route(scheduleRun('s4') as never)
    await hh.waitNotes(1)
    const lines = logLines.filter((l) => l.includes('thread_fallback_binding'))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('"why":"stopping_governor"')
    expect(lines[0]).toContain('"thread":"trip"')
    expect(lines[0]).toContain('"session":"6f1c2a9e"')
    expect(lines[0]).toContain('"hub_connected":true')
    expect(lines[0]).not.toContain('weekly report')
    expect(lines[0]).not.toContain(NONCE)
  })
})

describe('a verified hello', () => {
  test('workers.json is read again at the hello, even if its time and size are what they were', async () => {
    const hh = await hub()
    const router = hh.bridge.router as unknown as { decide(n: unknown): { to: string } }
    const owner = {
      content: 'x',
      meta: { kind: 'text', trust: 'owner', thread_id: 'trip', message_id: `m_${newUlid()}` },
    }
    const now = Date.now()
    writeWorkers(hh.home, 'live', {}, { now })
    const w = await connectWorker(hh)
    const p = join(hh.home, 'workers.json')
    writeFileSync(p, workersText(hh.home, 'stopping', { stopped_why: 'owner' }, { now }))
    expect(router.decide(owner).to).toBe('fallback') // read and cached: an owner stop is going away
    const before = statSync(p)
    const crash = workersText(hh.home, 'stopping', { stopped_why: 'crash' }, { now })
    expect(crash.length).toBe(before.size) // same size, and the time is put back: only a fresh read tells
    writeFileSync(p, crash)
    utimesSync(p, before.atimeMs / 1000, before.mtimeMs / 1000)
    expect(statSync(p).mtimeMs).toBe(before.mtimeMs) // the file looks untouched to a reader that keys on time and size
    expect(router.decide(owner).to).toBe('fallback') // the cache is what the bridge believes until something says otherwise
    await restartWorker(hh, w)
    expect(router.decide(owner).to).toBe('worker') // the hello dropped it: a crash is not a stop the owner asked for
  })

  // The second-death rule: one wake for a session that died with the message waiting, the owner is offered the message (parked, not sent to main) at the second death, even when every
  // resumed session says hello again (a hello must not give the message a new life).
  test('a session that dies four times, saying hello each time, wakes once; the owner is offered the message at the second death', async () => {
    const clock = fakeClock(new Date().toISOString())
    const hh = await hub(clock)
    const set = (state: string, extra: Record<string, unknown> = {}) =>
      writeWorkers(hh.home, state, extra, { now: clock.now() })
    const hop = async (to: number) => {
      for (let l = to; l > 0; l -= 10_000) {
        await advanceSteps(clock, Math.min(10_000, l), 10_000)
        set(state, extra)
      }
    }
    let state = 'busy'
    let extra: Record<string, unknown> = {}
    set(state)
    await hh.app.sendMessage('trip', 'Book it')
    await waitForWake(hh, clock)
    await hop(MIN)
    unlinkSync(wakePath(hh))
    const seen: string[] = []
    for (let k = 1; k <= 4; k++) {
      state = 'parked'
      extra = { stopped_why: 'crash', pane_pid: 0 }
      set(state, extra)
      await hop(MIN)
      await sleep(150) // timing-ok: the router's tick runs on real time too
      seen.push(`${k}:wake=${existsSync(wakePath(hh))} main=${hh.notes.length}`)
      if (existsSync(wakePath(hh))) unlinkSync(wakePath(hh))
      state = 'live'
      extra = {}
      set(state)
      const w = await connectWorker(hh) // the resumed session says hello
      await hop(10_000)
      await w.stop()
      workers.splice(workers.indexOf(w), 1)
      await waitFor(() => !hh.bridge.hub?.connectedThreads().includes('trip'), 3000, 'the connection to close')
      if (existsSync(wakePath(hh))) unlinkSync(wakePath(hh))
    }
    // the second death parks it for the owner (main=0: nothing is given to main on its own); no further wake for the same recovery
    expect(seen).toEqual(['1:wake=true main=0', '2:wake=false main=0', '3:wake=false main=0', '4:wake=false main=0'])
    expect(offerCards(hh)).toHaveLength(1)
  })

  test('a schedule nobody claims before the deadline reaches Main and the log says claim_deadline_passed, with the wait', async () => {
    const clock = fakeClock(new Date().toISOString())
    const hh = await hub(clock)
    writeWorkers(hh.home, 'busy', {}, { now: clock.now() })
    asSessionJob(hh)
    await hh.bridge.router?.route(scheduleRun('s5') as never)
    for (let t = 0; t < 12 * MIN && hh.notes.length === 0; t += 10_000) {
      await advanceSteps(clock, 10_000, 10_000)
      writeWorkers(hh.home, 'busy', {}, { now: clock.now() })
      await sleep(5) // timing-ok: the router's deadline callback runs off the timer
    }
    await hh.waitNotes(1)
    const lines = logLines.filter((l) => l.includes('thread_fallback_binding'))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('"why":"claim_deadline_passed"')
    expect(lines[0]).toMatch(/"waited_ms":\d{6,}/)
    expect(lines[0]).not.toContain('"why":"no_schedules_feature"')
  })

  test('a busy session is not woken again every minute', async () => {
    const clock = fakeClock(new Date().toISOString())
    const hh = await hub(clock)
    writeWorkers(hh.home, 'busy', {}, { now: clock.now() })
    await connectWorker(hh)
    await hh.app.sendMessage('trip', 'Book it')
    await waitForWake(hh, clock)
    unlinkSync(wakePath(hh))
    for (let i = 0; i < 5; i++) {
      for (let l = MIN; l > 0; l -= 10_000) {
        await advanceSteps(clock, 10_000, 10_000)
        writeWorkers(hh.home, 'busy', {}, { now: clock.now() })
      }
      await sleep(50) // timing-ok: the router's tick runs on real time too
    }
    expect(existsSync(wakePath(hh))).toBe(false) // five minutes, no second wake (the claim deadline is ten)
    expect(hh.notes).toEqual([])
  })
})
