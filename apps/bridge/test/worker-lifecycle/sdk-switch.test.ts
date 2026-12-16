// A thread changes owner between the pane engine and the SDK runner one way at a time (worker-lifecycle/switch.ts): the side that has it
// ends first and its session id is handed over, then the other starts. This is the pane engine's side, on its fake panes: a pane left
// from before a flip is adopted and ended (never both owners), a pane that ends for a thread that is the SDK's now leaves the list with
// its session id, a start waits while the SDK side still holds the thread, an id the SDK left is the pane's own, and the SDK's sessions
// count toward max_live with the panes.
import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, writeFileSync } from 'node:fs'
import { FakeWorkerHost } from '@talos-app/testkit'
import { workersJsonPath } from '../../src/worker/files.ts'
import { giveSession, takeSession } from '../../src/worker-lifecycle/index.ts'
import { peekSession } from '../../src/worker-lifecycle/switch.ts'
import { engineOf } from '../../src/worker-lifecycle/testing.ts'
import { cleanupHomes, live, setup, TRIP } from './harness.ts'
import { discardTraces } from './trace.ts'

afterEach(() => {
  discardTraces() // no golden for these: what the scenarios recorded is dropped, not left for the next file's check
  cleanupHomes()
})

const SDK = { ...TRIP, runtime: 'sdk' as const }
const S = '11111111-2222-3333-4444-999999999999'

describe('a pane left from before a flip', () => {
  it('is adopted and ended, never left running beside the SDK, and its session id is handed over when it is gone', async () => {
    const x = setup({ threads: [SDK] })
    writeFileSync(
      workersJsonPath(x.home),
      JSON.stringify({
        v: 1,
        supervisor: { pid: 1, heartbeat_at: '2026-11-10T11:59:00.000Z' },
        threads: { trip: { state: 'live', session_id: S, tmux: 't-trip', pane_pid: 5001, cwd: '/home/alex/trip' } },
      }),
    )
    const h = new FakeWorkerHost(() => 5001)
    h.pid = 5001
    h.running = true
    x.hosts.set('trip', h)
    await x.tick()
    await x.tick()
    // adopted (it is the lifecycle's to end, not nobody’s), and being ended because the thread is the SDK's now
    expect(x.m.state('trip')).toBe('stopping')
    expect(h.signals).toEqual(['SIGTERM'])
    expect(h.launches).toEqual([])
    expect(x.lifecycle.holds('trip')).toBe(true)
    expect(peekSession(x.home, 'trip')).toBeNull() // nothing is handed over while the pane still runs
    h.exit(0)
    await x.tick()
    await x.tick()
    expect(x.lifecycle.holds('trip')).toBe(false)
    expect(takeSession(x.home, 'trip')).toBe(S) // the same session id, for the SDK side
    expect(Object.keys(x.file()?.threads ?? {})).not.toContain('trip')
    expect(h.launches).toEqual([])
  })
})

describe('a flip to sdk while the pane is up', () => {
  it('ends the pane (after its turn), and only then hands the thread and its session id over; no second pane starts', async () => {
    const x = setup({ saved: () => true })
    await live(x)
    const id = x.m.entry('trip')?.session_id as string
    expect(x.lifecycle.holds('trip')).toBe(true)
    x.setThreads(() => [SDK])
    await x.tick()
    expect(x.m.state('trip')).toBe('stopping')
    expect(x.lifecycle.holds('trip')).toBe(true) // still the pane's until it has ended
    expect(peekSession(x.home, 'trip')).toBeNull()
    x.host().exit(0)
    await x.tick()
    await x.tick()
    expect(x.lifecycle.holds('trip')).toBe(false)
    expect(takeSession(x.home, 'trip')).toBe(id)
    expect(Object.keys(x.file()?.threads ?? {})).not.toContain('trip')
    expect(x.host().launches.length).toBe(1) // the one start, before the flip
  })
})

describe('a start while the SDK side holds the thread', () => {
  it('waits (held), launches nothing, and starts when the SDK side has let go — with the session id it left', async () => {
    let owns = true
    const x = setup({ saved: () => true, sdk: { owns: () => owns, live: () => 0 } })
    await x.tick()
    giveSession(x.home, 'trip', S)
    await x.m.start('trip')
    await x.tick()
    expect(x.hosts.get('trip')?.launches ?? []).toEqual([])
    expect(x.audit.some(([a, f]) => a === 'worker_start_held' && f?.why === 'sdk')).toBe(true)
    expect(peekSession(x.home, 'trip')).toBe(S) // not taken while the SDK side still has the thread
    owns = false
    await x.tick()
    await x.tick()
    expect(x.host().launches.length).toBe(1)
    expect(x.plans[0]).toMatchObject({ sessionId: S, resume: true })
    expect(existsSync(`${x.home}/workers/trip/session-handoff`)).toBe(false)
  })
})

describe('a start held for the SDK side outlives the cap hold', () => {
  it('a turn that runs for 10 minutes does not drop the owed message: the hold waits on the SDK side letting go (never the 120 s cap hold), and the start follows', async () => {
    let owns = true
    const x = setup({ saved: () => true, sdk: { owns: () => owns, live: () => 0 } })
    await x.tick()
    giveSession(x.home, 'trip', S)
    await x.m.start('trip')
    await x.tick()
    expect(x.audit.some(([a, f]) => a === 'worker_start_held' && f?.why === 'sdk')).toBe(true)
    for (let i = 0; i < 20; i++) await x.tick(30) // ten minutes
    expect(x.audit.filter(([a]) => a === 'worker_cap_dropped')).toEqual([]) // the cap hold would have handed the message to Main
    expect(x.hosts.get('trip')?.launches ?? []).toEqual([])
    owns = false
    await x.tick()
    await x.tick()
    expect(x.host().launches.length).toBe(1)
  })
})

describe('a start held for the SDK side, then for the cap', () => {
  it('gets the whole cap hold from when the SDK side lets go, said as a cap hold, and is dropped only after it', async () => {
    let owns = true
    // another thread's SDK session holds the only slot
    const x = setup({ saved: () => true, maxLive: () => 1, sdk: { owns: () => owns, live: () => 1 } })
    const heldForCap = () => x.audit.filter(([a, f]) => a === 'worker_start_held' && f?.why === 'cap')
    const dropped = () => x.audit.filter(([a]) => a === 'worker_cap_dropped')
    await x.tick()
    giveSession(x.home, 'trip', S)
    await x.m.start('trip')
    for (let i = 0; i < 10; i++) await x.tick(30) // the SDK side's turn runs five minutes
    owns = false // the SDK side let go of this thread; the slot is still another SDK session's
    await x.tick()
    await x.tick(5)
    expect(dropped()).toEqual([])
    expect(heldForCap().length).toBe(1) // said once, not at every ask
    expect(x.hosts.get('trip')?.launches ?? []).toEqual([])
    await x.tick(110)
    expect(dropped()).toEqual([])
    await x.tick(10) // past the cap hold's own 120 s
    expect(dropped().length).toBe(1)
  })
})

describe('a fresh start tapped while the SDK side still holds the thread', () => {
  it('is kept for the start that follows: it begins a new conversation, not the old one', async () => {
    let owns = true
    const x = setup({ saved: () => true, sdk: { owns: () => owns, live: () => 0 } })
    await x.tick()
    giveSession(x.home, 'trip', S)
    await x.m.start('trip', { fresh: true })
    await x.tick()
    expect(x.hosts.get('trip')?.launches ?? []).toEqual([])
    owns = false
    await x.tick()
    await x.tick()
    expect(x.host().launches.length).toBe(1)
    expect(x.plans[0]).toMatchObject({ resume: false })
  })
})

describe('the SDK’s sessions and the panes share max_live', () => {
  it('holds a pane start when an SDK session takes the only slot, and starts it when that slot is free', async () => {
    let sdkLive = 1
    const x = setup({ maxLive: () => 1, sdk: { owns: () => false, live: () => sdkLive } })
    await x.tick()
    await x.m.start('trip')
    await x.tick()
    expect(x.hosts.get('trip')?.launches ?? []).toEqual([])
    expect(x.audit.some(([a, f]) => a === 'worker_start_held' && f?.why === 'cap')).toBe(true)
    sdkLive = 0
    await x.tick()
    expect(x.host().launches.length).toBe(1)
  })

  it('starts a pane when max_live has room for it beside the SDK session', async () => {
    const x = setup({ maxLive: () => 2, sdk: { owns: () => false, live: () => 1 } })
    await x.tick()
    await x.m.start('trip')
    await x.tick()
    expect(x.host().launches.length).toBe(1)
  })

  it('parks a quiet pane when the SDK’s sessions plus the panes pass a lowered max_live', async () => {
    let max = 2
    const x = setup({ maxLive: () => max, sdk: { owns: () => false, live: () => 1 } })
    await live(x)
    expect(x.m.state('trip')).toBe('live')
    max = 1
    await x.tick(2)
    expect(x.m.state('trip')).toBe('parking')
  })
})

describe('the pane count the SDK side reads', () => {
  it('counts a pane the moment it starts (nothing published yet), a held start not at all, and a pane that has ended not any more', async () => {
    const x = setup()
    await x.tick()
    expect(x.lifecycle.liveCount()).toBe(0)
    await x.m.start('trip')
    expect(x.lifecycle.liveCount()).toBe(1)
    x.ready()
    await x.tick()
    expect(x.lifecycle.liveCount()).toBe(1)
    x.host().exit(0)
    await x.tick()
    expect(x.lifecycle.liveCount()).toBe(0)
  })
})

describe('a host that keeps reporting the pid of a pane that has exited (the real tmux host did)', () => {
  class StaleHost extends FakeWorkerHost {
    override childPid() {
      return this.pid // the old pid, whether or not the process runs
    }
  }

  it('does not hold the thread for ever: once the pane has really ended, the hand-over to the SDK runs', async () => {
    const x = setup({ saved: () => true, hosts: new Map([['trip', new StaleHost(() => 5001)]]) })
    await live(x)
    const id = x.m.entry('trip')?.session_id as string
    x.setThreads(() => [SDK])
    await x.tick()
    x.host().exit(0)
    for (let i = 0; i < 3; i++) await x.tick()
    expect(x.host().childPid()).not.toBeNull() // the stale pid is still reported
    expect(x.lifecycle.holds('trip')).toBe(false)
    expect(takeSession(x.home, 'trip')).toBe(id)
    expect(Object.keys(x.file()?.threads ?? {})).not.toContain('trip')
  })
})

it('recovers an owed SDK handoff after the pane registry write and before acknowledgement', async () => {
  const first = setup({ saved: () => true })
  await first.tick()
  giveSession(first.home, 'trip', S, true)
  const engine = engineOf(first.lifecycle)
  const publish = engine.publish.bind(engine)
  engine.publish = () => {
    publish()
    throw new Error('supervisor exited')
  }
  await expect(engine.pass()).rejects.toThrow('supervisor exited')
  expect(peekSession(first.home, 'trip')).toBe(S)
  expect(first.file()?.threads.trip?.session_id).toBe(S)
  const deadline = first.m.workers.get('trip')?.owed.until
  expect(deadline).toBeNumber()
  const next = setup({ home: first.home, saved: () => true })
  await next.tick(5)
  await next.tick()
  expect(peekSession(first.home, 'trip')).toBeNull()
  expect(next.m.workers.get('trip')?.owed.until).toBe(deadline)
  expect(next.plans).toHaveLength(1)
  expect(next.plans[0]).toMatchObject({ resume: true, sessionId: S })
})
