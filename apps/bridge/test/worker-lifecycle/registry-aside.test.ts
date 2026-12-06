// What a Mac set aside under `unreadable_threads` in workers.json (workers-unreadable.ts) is to the supervisor: carried through adoption
// and every publish exactly as read, never started, and read by the hub as unavailable; and an unreadable_threads that is not an object
// leaves the file alone. On the lifecycle on a fake pane and a fake clock. No golden trace here (new behaviour).
import { afterEach, describe, expect, it } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { readWorkersFile, WORKERS_UNREADABLE_KEY, type WorkerThread } from '@talos-app/protocol'
import { FakeWorkerHost as FakeHost } from '@talos-app/testkit'
import { workersJsonPath, writeControl, writeWake } from '../../src/worker/files.ts'
import { cleanupHomes, setup, TRIP } from './harness.ts'
import { discardTraces } from './trace.ts'

afterEach(() => {
  discardTraces()
  cleanupHomes()
})

const SESSION = '11111111-2222-3333-4444-999999999999'
const parked = {
  state: 'parked',
  session_id: SESSION,
  tmux: 't-trip',
  pane_pid: 0,
  cwd: '/home/alex/trip',
  stopped_why: 'idle',
}
const HEAD = { v: 1, supervisor: { pid: 1, heartbeat_at: '2026-11-10T11:59:00.000Z' } }
const seed = (x: ReturnType<typeof setup>, rest: Record<string, unknown> = {}) =>
  writeFileSync(workersJsonPath(x.home), JSON.stringify({ ...HEAD, threads: { trip: parked }, ...rest }))

describe('what a Mac set aside under unreadable_threads', () => {
  const ASIDE = { other: '{"state":"from_a_newer_mac","z":1,"a":[2]}', 'weird#': '"a string"' }
  const OTHER: WorkerThread = { ...TRIP, id: 'other', cwd: '/home/alex/other' }
  const asideOf = (text: string) => (JSON.parse(text) as Record<string, unknown>)[WORKERS_UNREADABLE_KEY]

  it('is carried through adoption and every publish exactly as read, the hub reads it as unavailable, and nothing starts for it', async () => {
    const x = setup({ threads: [TRIP, OTHER] })
    seed(x, { [WORKERS_UNREADABLE_KEY]: ASIDE })
    await x.tick()
    expect(asideOf(readFileSync(workersJsonPath(x.home), 'utf8'))).toEqual(ASIDE)
    expect(x.m.entry('trip')?.session_id).toBe(SESSION)
    await x.m.start('other')
    writeWake(x.home, {
      v: 1,
      thread_id: 'other',
      message_ids: ['m_01HZZZZZZZZZZZZZZZZZZZZZZZ'],
      at: new Date(x.wall()).toISOString(),
      reason: 'message',
      action: 'pointer',
    })
    await x.tick()
    expect(x.hosts.has('other')).toBe(false)
    expect(x.m.state('other')).toBe('off')
    await x.m.start('trip') // a real change, so the file is written again
    x.ready()
    await x.tick(6)
    const text = readFileSync(workersJsonPath(x.home), 'utf8')
    expect(x.file()?.threads.trip?.state).toBe('live')
    expect(asideOf(text)).toEqual(ASIDE)
    expect(Object.keys(asideOf(text) as object)).toEqual(Object.keys(ASIDE)) // the same order too
    expect(readWorkersFile(text)?.unavailable).toContain('other')
    expect(Object.keys(readWorkersFile(text)?.threads ?? {})).not.toContain('other')
  })
  const control = (x: ReturnType<typeof setup>, action: 'resume' | 'restart' | 'fresh') =>
    writeControl(x.home, {
      v: 1,
      thread_id: 'trip',
      message_ids: [],
      at: new Date(x.wall()).toISOString(),
      reason: 'control',
      action,
    })
  const entryOf = (x: ReturnType<typeof setup>) =>
    (JSON.parse(readFileSync(workersJsonPath(x.home), 'utf8')) as { threads: { trip: unknown } }).threads.trip
  const dupe = (entry: Record<string, unknown>) => {
    const x = setup()
    writeFileSync(
      workersJsonPath(x.home),
      JSON.stringify({ ...HEAD, threads: { trip: entry }, [WORKERS_UNREADABLE_KEY]: { trip: '{"state":"x"}' } }),
    )
    return x
  }
  const failedClaim = {
    ...parked,
    state: 'failed',
    error: {
      code: 'folder_claimed',
      detail: 'the session of other works in /home/alex/trip',
      at: '2026-11-10T11:58:00.000Z',
    },
  }
  it('a thread in both threads and unreadable_threads that failed folder_claimed is not re-checked or cleared, and is written back as read', async () => {
    const x = dupe(failedClaim)
    await x.tick()
    await x.tick(6)
    expect(entryOf(x)).toEqual(failedClaim)
    expect(x.events()).not.toContain('worker_folder_free')
    expect(x.m.state('trip')).toBe('off') // no session of its own is held for it
    expect(readWorkersFile(readFileSync(workersJsonPath(x.home), 'utf8'))?.unavailable).toContain('trip')
  })
  it('one that is recorded as running is not probed, attached, parked or restarted, and a resume, restart or fresh wake changes nothing', async () => {
    const live = { ...parked, state: 'live', pane_pid: 5001, tmux: 't-trip' }
    const x = dupe(live)
    const h = new FakeHost(() => 5001)
    h.pid = 5001
    h.running = true
    x.hosts.set('trip', h)
    await x.tick()
    for (const action of ['resume', 'restart', 'fresh'] as const) {
      control(x, action)
      await x.tick(6)
    }
    await x.m.restart('trip')
    await x.tick(6)
    expect(h.signals).toEqual([]) // never parked or killed
    expect(h.launches).toEqual([])
    expect(x.events()).not.toContain('worker_adopted')
    expect(x.events().filter((e) => e === 'worker_start_refused').length).toBeGreaterThanOrEqual(3)
    expect(entryOf(x)).toEqual(live)
  })
  it('a resume or restart wake for a thread set aside is refused and nothing changes', async () => {
    const x = setup({ threads: [TRIP] })
    seed(x, { [WORKERS_UNREADABLE_KEY]: { trip: '{"state":"x"}' } })
    await x.tick()
    for (const action of ['resume', 'restart', 'fresh'] as const) {
      control(x, action)
      await x.tick(21) // the wake reader lets a control in at most every WAKE_MIN_GAP_MS (20 s)
      expect(x.hosts.size).toBe(0)
    }
    expect(x.m.state('trip')).toBe('off')
    expect(x.events().filter((e) => e === 'worker_start_refused')).toHaveLength(3)
    expect(asideOf(readFileSync(workersJsonPath(x.home), 'utf8'))).toEqual({ trip: '{"state":"x"}' })
  })
  it('an unreadable_threads that is not an object is not written over', async () => {
    const x = setup()
    const text = JSON.stringify({ ...HEAD, threads: { trip: parked }, [WORKERS_UNREADABLE_KEY]: ['x'] })
    writeFileSync(workersJsonPath(x.home), text)
    await x.tick()
    await x.tick(6)
    expect(readFileSync(workersJsonPath(x.home), 'utf8')).toBe(text)
    expect(x.hosts.size).toBe(0)
  })
  it('keeps the original set-aside keys, order and values when publishing', async () => {
    const x = setup()
    const path = workersJsonPath(x.home)
    const base = JSON.stringify({ ...HEAD, threads: { trip: parked } })
    const aside = String.raw`{"10":1.0,"2":{"future":"a brace } and a quote \""},"other":1e+2}`
    const original = `${base.slice(0, -1)},"unreadable_threads":${aside},"nested":{"unreadable_threads":{"decoy":true}}}`
    writeFileSync(path, original)
    await x.tick()
    await x.tick(6)
    const published = readFileSync(path, 'utf8')
    expect(published).not.toBe(original)
    expect(published).toContain(`"unreadable_threads": ${aside}`)
  })

  it('does not rewrite a registry containing invalid UTF-8', async () => {
    const x = setup()
    const path = workersJsonPath(x.home)
    const base = JSON.stringify({ ...HEAD, threads: { trip: parked } })
    const original = Buffer.concat([
      Buffer.from(`${base.slice(0, -1)},"unreadable_threads":{"other":"`),
      Buffer.from([0xff]),
      Buffer.from('"}}'),
    ])
    writeFileSync(path, original)
    await x.tick()
    await x.tick(6)
    expect(readFileSync(path)).toEqual(original)
    expect(x.hosts.size).toBe(0)
  })

  it('a file with none has none written', async () => {
    const x = setup()
    seed(x)
    await x.tick()
    expect(JSON.parse(readFileSync(workersJsonPath(x.home), 'utf8'))).not.toHaveProperty(WORKERS_UNREADABLE_KEY)
  })
})
