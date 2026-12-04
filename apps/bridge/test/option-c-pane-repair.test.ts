// A thread's real session is still in its pane but the supervisor's record says parked with no pane (pane_pid 0): the hub refuses the
// session's hello for want of a recorded pane, and nothing could ever type into it. The supervisor's look at the pane (a message's
// wake, or the hub's nudge after a refused hello) reads the real pane pid, checks it is this thread's launch, and writes it down;
// the session's own next hello then passes the hub's check exactly as it is. Real hub bridge, real worker-mode bridge, the real
// thread-session lifecycle on the testkit's fake port (a fake pane whose pid is this test's own process group), one fake clock.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseWorkersFile, WORKER_POINTER_TEXT } from '@talos-app/protocol'
import { FAKE_THREAD, FakeWorkerHost, fakeClock, fakeWorkerPort, t } from '@talos-app/testkit'
import { Bridge } from '../src/bridge.ts'
import { loadEnv } from '../src/config.ts'
import { pgidOf } from '../src/hub/server.ts'
import { nullLogger } from '../src/log.ts'
import { createWorkerLifecycle, type WorkerLifecycle } from '../src/worker-lifecycle/index.ts'
import { passDone } from '../src/worker-lifecycle/testing.ts'
import { type Harness, sleep, startHarness, waitFor } from './helpers.ts'

// real bridges, a real hub and a few seconds of the worker's own retry
setDefaultTimeout(t(90_000))

const NONCE = '0123456789abcdef0123456789abcdef'
const PANE = pgidOf(process.pid) as number
const SESSION = '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41'
let h: Harness | undefined
let life: WorkerLifecycle | undefined
let worker: Bridge | undefined
afterEach(async () => {
  await worker?.stop()
  worker = undefined
  await life?.detach()
  life = undefined
  await h?.stop()
  h = undefined
})

type Rig = {
  hh: Harness
  clock: ReturnType<typeof fakeClock>
  host: FakeWorkerHost
  audit: Array<[string, Record<string, string> | undefined]>
  /** The clock moves a second, the lifecycle's pass runs, and the hub's timers keep up. */
  tick(): Promise<void>
  entry(): { state: string; pane_pid: number; error?: unknown } | undefined
}

/** The record the last supervisor left: the thread parked with no pane, its launch's nonce on disk, the pane (maybe) still there. */
async function rig(o: {
  running: boolean
  proof?: boolean
  entry?: Record<string, unknown>
  nonce?: boolean
}): Promise<Rig> {
  const clock = fakeClock(new Date().toISOString())
  h = await startHarness({
    clock,
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      threads: [
        ...c.threads,
        {
          id: 'trip',
          name: 'Trip',
          kind: 'fixed',
          order: 5,
          notify: 'all',
          archived: false,
          created_at: '2026-10-28T00:00:00.000Z',
          session: 'dedicated',
        },
      ],
      dedicated: { enabled: true },
    })) as never,
  })
  const hh = h
  await waitFor(() => existsSync(join(hh.home, 'run', 'hub.sock')))
  mkdirSync(join(hh.home, 'workers', 'trip'), { recursive: true })
  if (o.nonce !== false) writeFileSync(join(hh.home, 'workers', 'trip', 'nonce'), NONCE)
  writeFileSync(
    join(hh.home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: {
        pid: 1,
        heartbeat_at: new Date(clock.now()).toISOString(),
        workers_supported: true,
        reads_control: true,
      },
      threads: {
        trip: {
          state: 'parked',
          session_id: SESSION,
          tmux: 't-trip',
          pane_pid: 0,
          cwd: hh.home,
          error: null,
          stopped_why: 'idle',
          ...o.entry,
        },
      },
    }),
  )
  const host = new FakeWorkerHost(() => 9999)
  host.pid = PANE
  host.running = o.running
  const fake = fakeWorkerPort(clock, {
    home: hh.home,
    hosts: new Map([['trip', host]]),
    threads: [{ ...FAKE_THREAD, cwd: hh.home }],
    paneProof: (pid, nonce) => o.proof !== false && pid === PANE && nonce === NONCE,
  })
  life = createWorkerLifecycle(fake.port, fake.clock)
  const lifecycle = life
  const tick = async () => {
    clock.jump(1000)
    await passDone(lifecycle)
    await new Promise((r) => setTimeout(r, 0))
  }
  return {
    hh,
    clock,
    host,
    audit: fake.audit,
    tick,
    entry: () => parseWorkersFile(readFileSync(join(hh.home, 'workers.json'), 'utf8'))?.threads.trip as never,
  }
}

async function connectWorker(hh: Harness): Promise<{ w: Bridge; first: boolean }> {
  const w = await Bridge.create({
    env: loadEnv({
      TALOS_APP_HOME: hh.home,
      TALOS_APP_RELAY_URL: hh.relay.httpUrl,
      TALOS_APP_WORKER_THREAD: 'trip',
      TALOS_APP_WORKER_NONCE: NONCE,
    }),
    logger: nullLogger,
  })
  worker = w
  return { w, first: await w.startWorker() }
}

/** Waits for `cond`, running `step` (a tick of the lifecycle, a nudge of the clock) between looks. */
async function until(cond: () => boolean, ms: number, what: string, step: () => Promise<void> | void) {
  const end = Date.now() + t(ms)
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await step()
    await sleep(10)
  }
}

const names = (r: Rig) => r.audit.map(([e]) => e)
const readInbound = async (w: Bridge) => JSON.parse((await w.callTool('read_inbound', {})).content[0]?.text ?? '{}')

describe('a real session still in its pane that the record lost track of (parked, pane_pid 0)', () => {
  // THE FIRST TEST: an ordinary message wake finds the genuine pane, takes it as it is, and the pointer lands once
  test('an owner message wakes it: the pane is taken, nothing is started, the hello passes as it is, the pointer lands once', async () => {
    const r = await rig({ running: false })
    await r.tick()
    expect(r.entry()).toMatchObject({ state: 'parked', pane_pid: 0 })
    r.host.running = true // the genuine session was in its pane all along (the first look read the pane as gone)
    await r.hh.app.sendMessage('trip', 'Find a hotel near the station')
    await until(
      () => existsSync(join(r.hh.home, 'workers', 'trip', 'wake')),
      4000,
      'the wake',
      () => r.clock.advance(50),
    )
    await until(
      () => r.host.submitted.length > 0,
      8000,
      'the pointer typed',
      () => r.tick(),
    )
    expect(r.host.launches).toHaveLength(0) // no second session, no start over the pane
    expect(readFileSync(join(r.hh.home, 'workers', 'trip', 'nonce'), 'utf8')).toBe(NONCE) // the session's nonce is still the one it holds
    expect(r.entry()).toMatchObject({ state: expect.stringMatching(/^(live|busy)$/), pane_pid: PANE })
    expect(names(r)).toContain('worker_pane_repaired')
    const { w, first } = await connectWorker(r.hh) // the real hello, with the proof exactly as it is
    expect(first).toBe(true)
    for (let i = 0; i < 5; i++) await r.tick()
    expect(r.host.submitted).toEqual([WORKER_POINTER_TEXT]) // once
    expect((await readInbound(w)).messages).toHaveLength(1)
    expect(r.hh.notes).toHaveLength(0)
  })

  test('its refused hello nudges the supervisor, which repairs the record; the retried hello is accepted and a message reaches it', async () => {
    const r = await rig({ running: true })
    // the supervisor has not looked yet (nothing at its first pass found a reason to): the session's hello comes first
    const { w, first } = await connectWorker(r.hh)
    expect(first).toBe(false) // refused: no pane is recorded
    expect(existsSync(join(r.hh.home, 'workers', 'trip', 'look'))).toBe(true)
    await until(
      () => w.hubClient?.connected === true,
      20_000,
      'the retried hello accepted',
      () => r.tick(),
    )
    expect(r.entry()).toMatchObject({ pane_pid: PANE })
    expect(r.host.launches).toHaveLength(0)
    await r.hh.app.sendMessage('trip', 'And a restaurant')
    await until(
      () => r.host.submitted.length > 0,
      8000,
      'the pointer typed',
      () => r.tick(),
    )
    expect(r.host.submitted).toEqual([WORKER_POINTER_TEXT])
    expect((await readInbound(w)).messages).toHaveLength(1)
  })

  test('a worker still waiting out its hello backoff can reply the moment the record is repaired', async () => {
    const r = await rig({ running: true })
    const { w, first } = await connectWorker(r.hh)
    expect(first).toBe(false) // refused: its next try is seconds away
    await until(
      () => r.entry()?.pane_pid === PANE,
      4000,
      'the repair',
      () => r.tick(),
    )
    expect(w.hubClient?.connected).toBe(false) // still in its backoff
    const res = await w.callTool('reply', { thread_id: 'trip', text: 'On it.' })
    expect(JSON.stringify(res)).not.toContain('nothing was sent')
    expect(w.hubClient?.connected).toBe(true)
  })

  test('a pane that is dead is not repaired: the hello stays refused', async () => {
    const r = await rig({ running: false })
    const { first } = await connectWorker(r.hh)
    expect(first).toBe(false)
    for (let i = 0; i < 3; i++) await r.tick()
    expect(r.entry()).toMatchObject({ state: 'parked', pane_pid: 0 })
    expect(names(r)).not.toContain('worker_pane_repaired')
  })

  test('a foreign pane with the same name (not this thread’s launch) is not taken', async () => {
    const r = await rig({ running: true, proof: false })
    const { first } = await connectWorker(r.hh)
    expect(first).toBe(false)
    for (let i = 0; i < 3; i++) await r.tick()
    expect(r.entry()).toMatchObject({ state: 'parked', pane_pid: 0 })
    expect(r.audit.find(([e]) => e === 'worker_pane_repair_refused')?.[1]).toMatchObject({ thread: 'trip' })
  })

  test('with no nonce on record for its launch nothing is proved, and the pane is left alone', async () => {
    const r = await rig({ running: true, nonce: false })
    await r.tick()
    expect(r.entry()).toMatchObject({ state: 'parked', pane_pid: 0 })
    expect(r.audit.find(([e]) => e === 'worker_pane_repair_refused')?.[1]?.why).toContain('no nonce')
  })

  test('a session the owner stopped stays stopped: never repaired, though the hub still nudges', async () => {
    const r = await rig({ running: true, entry: { stopped_why: 'owner' } })
    const { first } = await connectWorker(r.hh)
    expect(first).toBe(false)
    for (let i = 0; i < 3; i++) await r.tick()
    expect(r.entry()).toMatchObject({ state: 'parked', pane_pid: 0 })
    expect(names(r)).not.toContain('worker_pane_repaired')
  })
})
