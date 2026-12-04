// The look at a thread's pane (worker-lifecycle/worker-repair.ts): an entry the supervisor holds as parked or failed whose pane is in
// fact the thread's own running session is made true (live, with the pane's pid) instead of being started over. On the lifecycle on a
// fake pane and a fake clock, apart from the golden-traced scenarios (no trace here: these are new behaviour, not the old engine's).
import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { WORKER_FILES, WORKER_POINTER_TEXT } from '@talos-app/protocol'
import { FakeWorkerHost as FakeHost } from '@talos-app/testkit'
import { workerDir, workersJsonPath, writeWake } from '../../src/worker/files.ts'
import { cleanupHomes, setup, TRIP } from './harness.ts'
import { discardTraces } from './trace.ts'

// no golden for these scenarios: what the harness recorded is dropped, so the next file's golden check never sees it
afterEach(() => {
  discardTraces()
  cleanupHomes()
})

const NONCE = 'abcdef0123456789abcdef0123456789'
const PANE = 5001

/** What the last supervisor left: the thread resting as `state`, no pane recorded, its launch's nonce on disk. */
function prior(x: ReturnType<typeof setup>, over: Record<string, unknown> = {}, nonce: string | null = NONCE) {
  writeFileSync(
    workersJsonPath(x.home),
    JSON.stringify({
      v: 1,
      supervisor: { pid: 1, heartbeat_at: '2026-11-10T11:59:00.000Z' },
      threads: {
        trip: {
          state: 'parked',
          session_id: '11111111-2222-3333-4444-999999999999',
          tmux: 't-trip',
          pane_pid: 0,
          cwd: '/home/alex/trip',
          stopped_why: 'idle',
          ...over,
        },
      },
    }),
  )
  mkdirSync(workerDir(x.home, 'trip'), { recursive: true })
  if (nonce) writeFileSync(join(workerDir(x.home, 'trip'), WORKER_FILES.nonce), nonce)
}

/** A pane in tmux: running with this pid, and as the real host does, refusing a start over a pane that is alive. */
function pane(running: boolean, pid = PANE) {
  const h = new FakeHost(() => 9001)
  h.pid = pid
  h.running = running
  const start = h.start.bind(h)
  h.start = async (l) => {
    if (h.running) throw new Error('session t-trip already runs')
    return start(l)
  }
  return h
}

const proof = (pid: number, nonce: string) => (pid === PANE || pid === 5002) && nonce === NONCE
const pointerWake = (x: ReturnType<typeof setup>) =>
  writeWake(x.home, {
    v: 1,
    thread_id: 'trip',
    message_ids: ['m_01HZZZZZZZZZZZZZZZZZZZZZZZ'],
    at: new Date(x.wall()).toISOString(),
    reason: 'message',
    action: 'pointer',
  })
const fileEntry = (x: ReturnType<typeof setup>) => x.file()?.threads.trip
const nonceOnDisk = (x: ReturnType<typeof setup>) => {
  try {
    return readFileSync(join(workerDir(x.home, 'trip'), WORKER_FILES.nonce), 'utf8')
  } catch {
    return null // released
  }
}

describe('startup: the entries the last supervisor left resting', () => {
  it('a parked entry whose pane is the thread’s own running session is made live with the pane’s pid, and nothing is started', async () => {
    const x = setup({ paneProof: proof })
    prior(x)
    const h = pane(true)
    x.hosts.set('trip', h)
    await x.tick()
    expect(x.m.state('trip')).toBe('live')
    expect(fileEntry(x)).toMatchObject({ state: 'live', pane_pid: PANE, error: null })
    expect(h.launches).toHaveLength(0)
    expect(x.m.ownedPgids()).toEqual([PANE])
    expect(x.audit.find(([e]) => e === 'worker_pane_repaired')?.[1]).toEqual({
      thread: 'trip',
      pid: String(PANE),
      from: 'parked',
      look: 'adopt',
    })
  })

  it('a failed entry likewise', async () => {
    const x = setup({ paneProof: proof })
    prior(x, { state: 'failed', error: { code: 'needs_mac', at: '2026-11-10T11:00:00.000Z' }, stopped_why: null })
    x.hosts.set('trip', pane(true))
    await x.tick()
    expect(fileEntry(x)).toMatchObject({ state: 'live', pane_pid: PANE, error: null })
  })

  it('a pane that is not running (dead, or gone) is not repaired', async () => {
    const x = setup({ paneProof: proof })
    prior(x)
    x.hosts.set('trip', pane(false))
    await x.tick()
    expect(fileEntry(x)).toMatchObject({ state: 'parked', pane_pid: 0 })
    expect(x.events()).not.toContain('worker_pane_repaired')
  })

  it('a pane that is not this thread’s launch (the nonce is not in it) is not adopted', async () => {
    const x = setup({ paneProof: () => false })
    prior(x)
    x.hosts.set('trip', pane(true))
    await x.tick()
    expect(fileEntry(x)).toMatchObject({ state: 'parked', pane_pid: 0 })
    expect(x.audit.find(([e]) => e === 'worker_pane_repair_refused')?.[1]).toMatchObject({
      thread: 'trip',
      look: 'adopt',
    })
  })

  it('an entry the owner stopped is never repaired', async () => {
    const x = setup({ paneProof: proof })
    prior(x, { stopped_why: 'owner' })
    x.hosts.set('trip', pane(true))
    await x.tick()
    expect(fileEntry(x)).toMatchObject({ state: 'parked', pane_pid: 0 })
    expect(x.events()).not.toContain('worker_pane_repaired')
  })

  it('an entry that is off is never repaired', async () => {
    const x = setup({ paneProof: proof })
    prior(x, { state: 'off', stopped_why: null })
    x.hosts.set('trip', pane(true))
    await x.tick()
    expect(fileEntry(x)).toMatchObject({ state: 'off', pane_pid: 0 })
  })

  it('with no nonce on record the pane is left alone, and the audit line says why', async () => {
    const x = setup({ paneProof: proof })
    prior(x, {}, null)
    x.hosts.set('trip', pane(true))
    await x.tick()
    expect(fileEntry(x)).toMatchObject({ state: 'parked', pane_pid: 0 })
    expect(x.audit.find(([e]) => e === 'worker_pane_repair_refused')?.[1]?.why).toContain('no nonce')
  })
})

describe('an ordinary message wake on an entry that lost its pane', () => {
  it('today: the start clears the nonce the real session holds, and the session is never typed into (the failure this look prevents)', async () => {
    const x = setup() // the port offers no proof: the look never runs, as before this change
    prior(x)
    const h = pane(true)
    x.hosts.set('trip', h)
    await x.tick()
    pointerWake(x)
    await x.tick()
    await x.tick()
    expect(nonceOnDisk(x)).not.toBe(NONCE) // a new nonce was written for the start, then released: the real session can never say hello again
    expect(x.m.state('trip')).toBe('failed') // the start over the live pane was refused, and the pointer with it
    expect(h.submitted).toEqual([])
  })

  it('with the look: the pane is taken before any start; the pointer is typed once; the nonce is the one the session holds', async () => {
    const x = setup({ paneProof: proof })
    prior(x)
    const h = pane(false) // not running at startup: the first look reads it as gone
    x.hosts.set('trip', h)
    await x.tick()
    expect(fileEntry(x)).toMatchObject({ state: 'parked' })
    h.running = true
    pointerWake(x)
    await x.tick()
    await x.tick()
    await x.tick()
    expect(h.launches).toHaveLength(0)
    expect(nonceOnDisk(x)).toBe(NONCE)
    expect(fileEntry(x)).toMatchObject({ pane_pid: PANE })
    expect(['live', 'busy']).toContain(x.m.state('trip'))
    expect(h.submitted).toEqual([WORKER_POINTER_TEXT]) // exactly once
    expect(x.audit.find(([e]) => e === 'worker_pane_repaired')?.[1]).toMatchObject({ look: 'wake' })
  })

  it('a foreign pane of the same name: not taken; the start is tried as before and its refusal is the entry’s', async () => {
    const x = setup({ paneProof: () => false })
    prior(x)
    const h = pane(false)
    x.hosts.set('trip', h)
    await x.tick()
    h.running = true
    pointerWake(x)
    await x.tick()
    await x.tick()
    expect(x.events()).not.toContain('worker_pane_repaired')
    expect(x.events()).toContain('worker_pane_repair_refused')
    expect(h.submitted).toEqual([])
  })

  it('an owner-stopped entry is not looked at: the wake is a start, as before', async () => {
    const x = setup({ paneProof: proof })
    prior(x, { stopped_why: 'owner' })
    const h = pane(false)
    x.hosts.set('trip', h)
    await x.tick()
    h.running = true
    pointerWake(x)
    await x.tick()
    await x.tick()
    expect(x.events()).not.toContain('worker_pane_repaired')
    expect(x.events()).not.toContain('worker_pane_repair_refused')
  })
})

describe('a pointer that arrives while the entry is failed', () => {
  const failed = { state: 'failed', error: { code: 'start_failed', at: '2026-11-10T11:00:00.000Z' }, stopped_why: null }

  it('is kept and typed once when the look finds the thread’s own live pane', async () => {
    const x = setup({ paneProof: proof })
    prior(x, failed)
    const h = pane(false)
    x.hosts.set('trip', h)
    await x.tick()
    h.running = true
    pointerWake(x)
    await x.tick()
    await x.tick()
    await x.tick()
    expect(['live', 'busy']).toContain(x.m.state('trip'))
    expect(h.submitted).toEqual([WORKER_POINTER_TEXT])
  })

  it('is dropped, as today, when there is no pane to find', async () => {
    const x = setup({ paneProof: proof })
    prior(x, failed)
    const h = pane(false)
    x.hosts.set('trip', h)
    await x.tick()
    pointerWake(x)
    await x.tick()
    await x.tick()
    expect(x.m.state('trip')).toBe('failed')
    expect(h.launches).toHaveLength(0)
    expect(h.submitted).toEqual([])
    expect((fileEntry(x) as Record<string, unknown>).pointer_owed_until).toBeUndefined()
  })
})

describe('the hub’s nudge (workers/<id>/look)', () => {
  const nudge = (x: ReturnType<typeof setup>) => writeFileSync(join(workerDir(x.home, 'trip'), 'look'), '{"v":1}\n')

  it('makes the supervisor look at that thread’s pane, and is taken once', async () => {
    const x = setup({ paneProof: proof })
    prior(x)
    const h = pane(false)
    x.hosts.set('trip', h)
    await x.tick()
    h.running = true
    nudge(x)
    await x.tick()
    expect(fileEntry(x)).toMatchObject({ state: 'live', pane_pid: PANE })
    expect(existsSync(join(workerDir(x.home, 'trip'), 'look'))).toBe(false)
    expect(x.audit.find(([e]) => e === 'worker_pane_repaired')?.[1]).toMatchObject({ look: 'nudge' })
    expect(h.launches).toHaveLength(0)
  })

  it('does nothing for an owner-stopped entry, a dead pane, or a pane that is not the thread’s own', async () => {
    for (const [over, running, ok] of [
      [{ stopped_why: 'owner' }, true, true],
      [{}, false, true],
      [{}, true, false],
    ] as const) {
      const x = setup({ paneProof: ok ? proof : () => false })
      prior(x, over)
      const h = pane(false)
      x.hosts.set('trip', h)
      await x.tick()
      h.running = running
      nudge(x)
      await x.tick()
      expect(fileEntry(x)).toMatchObject({ state: 'parked', pane_pid: 0 })
      expect(h.launches).toHaveLength(0)
      expect(x.events()).not.toContain('worker_pane_repaired')
      cleanupHomes()
    }
  })
})

describe('a repaired session is the owner’s live session, not an idle one', () => {
  const LONG_AGO = '2020-01-01T00:00:00.000Z'
  const old = { last_active_at: LONG_AGO, last_turn_at: LONG_AGO }

  it('found at startup with an old last_active_at (parked for idle): it survives the next ticks, nothing is signalled', async () => {
    const x = setup({ paneProof: proof })
    prior(x, old)
    const h = pane(true)
    x.hosts.set('trip', h)
    for (let i = 0; i < 4; i++) await x.tick()
    expect(['live', 'busy']).toContain(x.m.state('trip'))
    expect(h.signals).toEqual([])
    expect(fileEntry(x)).toMatchObject({ pane_pid: PANE })
  })

  it('repaired by the nudge, likewise', async () => {
    const x = setup({ paneProof: proof })
    prior(x, old)
    const h = pane(false)
    x.hosts.set('trip', h)
    await x.tick()
    h.running = true
    writeFileSync(join(workerDir(x.home, 'trip'), 'look'), '{"v":1}\n')
    for (let i = 0; i < 4; i++) await x.tick()
    expect(['live', 'busy']).toContain(x.m.state('trip'))
    expect(h.signals).toEqual([])
  })
})

describe('one session per folder holds for a repair too', () => {
  it('a pane whose folder another live session holds is not taken, and one line says so', async () => {
    const x = setup({ paneProof: proof, threads: [TRIP, { ...TRIP, id: 'old' }] })
    prior(x)
    const file = JSON.parse(readFileSync(workersJsonPath(x.home), 'utf8'))
    file.threads.old = { ...file.threads.trip, state: 'live', tmux: 't-old', pane_pid: 5002 }
    writeFileSync(workersJsonPath(x.home), JSON.stringify(file))
    const other = pane(true, 5002)
    x.hosts.set('old', other)
    x.hosts.set('trip', pane(true))
    await x.tick()
    expect(x.m.state('old')).toBe('live')
    expect(fileEntry(x)).toMatchObject({ state: 'parked', pane_pid: 0 })
    const said = x.audit.filter(([e]) => e === 'worker_pane_repair_refused')
    expect(said).toHaveLength(1)
    expect(said[0]?.[1]?.why).toContain('works in this folder')
  })
})

describe('each check of the look is needed', () => {
  it('the recorded tmux session must be the thread’s own name', async () => {
    const x = setup({ paneProof: proof })
    prior(x, { tmux: 't-other' })
    x.hosts.set('trip', pane(true))
    await x.tick()
    expect(fileEntry(x)).toMatchObject({ state: 'parked', pane_pid: 0 })
    expect(x.events()).not.toContain('worker_pane_repaired')
  })

  it('the pid the host attaches to must be the one probed', async () => {
    const x = setup({ paneProof: proof })
    prior(x)
    const h = pane(true)
    h.attachIfRunning = async () => 7777
    x.hosts.set('trip', h)
    await x.tick()
    expect(fileEntry(x)).toMatchObject({ state: 'parked', pane_pid: 0 })
    expect(x.audit.find(([e]) => e === 'worker_pane_repair_refused')?.[1]?.why).toContain('changed')
  })

  it('a start the owner asks for takes the thread’s own live pane too (the look runs before the start)', async () => {
    const x = setup({ paneProof: proof })
    prior(x)
    const h = pane(false)
    x.hosts.set('trip', h)
    await x.tick()
    h.running = true
    await x.m.start('trip')
    expect(['live', 'busy']).toContain(x.m.state('trip'))
    expect(h.launches).toHaveLength(0)
    expect(x.audit.find(([e]) => e === 'worker_pane_repaired')?.[1]).toMatchObject({ look: 'start' })
  })
})
