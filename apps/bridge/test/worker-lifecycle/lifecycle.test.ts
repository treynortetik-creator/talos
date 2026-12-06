// The interface itself: submit (idempotent, with a reason when it refuses), observe (a snapshot first, then newer ones) and detach.
// The behaviour behind it is tested by the scenario files; these are about what a host sees.
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, rmSync } from 'node:fs'
import { workersJsonPath } from '../../src/worker/files.ts'
import type { Receipt, WorkerSnapshot } from '../../src/worker-lifecycle/index.ts'
import { cleanupHomes, live, setup } from './harness.ts'
import { discardTraces } from './trace.ts'

afterEach(cleanupHomes)
afterEach(discardTraces) // these scenarios have no golden trace

/** The next snapshot the iterator has, or null when it has ended. */
async function next(it: AsyncIterator<WorkerSnapshot>): Promise<WorkerSnapshot | null> {
  const r = await it.next()
  return r.done ? null : r.value
}

describe('submit', () => {
  it('answers a start with the state after, and the same id gets the same answer and no second start', async () => {
    const x = setup()
    await x.tick() // the thread list and the login environment are read
    const a: Receipt = await x.lifecycle.submit('ask-1', 'trip', { kind: 'start' })
    expect(a).toEqual({ id: 'ask-1', status: 'accepted', state: 'starting' })
    const again = await x.lifecycle.submit('ask-1', 'trip', { kind: 'start' })
    expect(again).toBe(a)
    expect(x.host().launches).toHaveLength(1)
  })

  it('two asks with one id at once are one effect', async () => {
    const x = setup()
    await x.tick()
    const [a, b] = await Promise.all([
      x.lifecycle.submit('same', 'trip', { kind: 'restart', fresh: true }),
      x.lifecycle.submit('same', 'trip', { kind: 'restart', fresh: true }),
    ])
    expect(b).toBe(a)
    expect(x.host().launches).toHaveLength(1)
    expect(x.plans).toHaveLength(1)
  })

  it('refuses a start for a thread that is not dedicated, with the reason, and starts nothing', async () => {
    const x = setup()
    await x.tick()
    const r = await x.lifecycle.submit('ask-1', 'nobody', { kind: 'start' })
    expect(r).toEqual({ id: 'ask-1', status: 'refused', reason: 'not_dedicated', state: 'off' })
    expect(x.events()).toContain('worker_start_refused')
  })

  it('is unavailable until the first thread list has been read', async () => {
    const x = setup()
    const r = await x.lifecycle.submit('ask-1', 'trip', { kind: 'start' })
    expect(r).toEqual({ id: 'ask-1', status: 'unavailable', reason: 'no_thread_list' })
  })

  it('a park and a stop of a live session are accepted with the state they lead to', async () => {
    const x = setup()
    await live(x)
    const park = await x.lifecycle.submit('p', 'trip', { kind: 'park', why: 'owner' })
    expect(park.status).toBe('accepted')
    const stop = await x.lifecycle.submit('s', 'trip', { kind: 'stop' })
    expect(stop).toMatchObject({ status: 'accepted' })
  })
})

describe('live process group ownership', () => {
  it('sees a newly started group even when the registry cannot be written', async () => {
    const x = setup()
    await x.tick()
    const registry = workersJsonPath(x.home)
    rmSync(registry)
    mkdirSync(registry)

    await expect(x.lifecycle.submit('start-with-bad-registry', 'trip', { kind: 'start' })).rejects.toThrow()
    expect(x.host().running).toBe(true)
    const last = await next(x.lifecycle.observe()[Symbol.asyncIterator]())
    expect(last?.ownedPgids).toEqual([])
    expect(x.lifecycle.ownedPgids()).toEqual([x.host().pid])
  })
})

describe('observe', () => {
  it('gives a full snapshot first, then newer ones with a rising seq, and what the takeover check needs', async () => {
    const x = setup()
    const it = x.lifecycle.observe()[Symbol.asyncIterator]()
    await live(x)
    const first = await next(it)
    expect(first?.file.threads.trip).toBeDefined()
    expect(first?.generation).toBeGreaterThan(0)
    await x.tick(6) // the file is written again (a heartbeat), and the session is live
    const later = await next(it)
    expect(later?.seq).toBeGreaterThan(first?.seq ?? Number.POSITIVE_INFINITY)
    expect(later?.file.threads.trip?.state).toBe('live')
    expect(later?.ownedPgids).toEqual([x.host().pid])
    expect(later?.file.supervisor.workers_supported).toBe(true)
  })

  it('a reader that is slow gets the latest snapshot, not every one', async () => {
    const x = setup()
    await live(x)
    await x.tick(6)
    await x.tick(6)
    const it = x.lifecycle.observe()[Symbol.asyncIterator]()
    const got = await next(it)
    const newest = x.file()
    expect(got?.file.supervisor.heartbeat_at).toBe(newest?.supervisor.heartbeat_at)
  })

  it('a host that changes a snapshot changes nothing in the engine', async () => {
    const x = setup()
    const it = x.lifecycle.observe()[Symbol.asyncIterator]()
    await live(x)
    const first = await next(it)
    first?.file.threads.trip?.restarts.push('2026-11-10T12:00:00.000Z')
    if (first?.file.threads.trip) first.file.threads.trip.state = 'failed'
    await x.tick(6)
    const later = await next(it)
    expect(later?.file.threads.trip?.restarts).toEqual([])
    expect(later?.file.threads.trip?.state).toBe('live')
    expect(x.m.entry('trip')?.restarts).toEqual([])
  })

  it('ends when the lifecycle is detached', async () => {
    const x = setup()
    await live(x)
    const it = x.lifecycle.observe()[Symbol.asyncIterator]()
    await next(it) // the snapshot that is there
    const waiting = next(it)
    await x.lifecycle.detach()
    expect(await waiting).toBeNull()
  })
})

describe('detach', () => {
  it('lets every session run on, stops the heartbeat, and refuses what comes after', async () => {
    const x = setup()
    await live(x)
    await x.lifecycle.detach()
    expect(x.host().running).toBe(true)
    expect(x.host().signals).toEqual([])
    const before = x.file()?.supervisor.heartbeat_at
    await x.tick(10)
    expect(x.file()?.supervisor.heartbeat_at).toBe(before)
    expect(await x.lifecycle.submit('late', 'trip', { kind: 'stop' })).toEqual({
      id: 'late',
      status: 'unavailable',
      reason: 'detached',
    })
    await x.lifecycle.detach() // twice is the same as once
  })

  it('a lock check that fails for a while pauses the passes, says so once, and the next good answer takes them up again', async () => {
    let may = true
    const x = setup({ mayRun: () => may })
    await live(x)
    const before = x.file()?.supervisor.heartbeat_at
    may = false // the lock file could not be read this once, or for a few looks
    await x.tick()
    await x.tick()
    await x.tick()
    expect(x.file()?.supervisor.heartbeat_at).toBe(before)
    expect(x.events().filter((e) => e === 'workers_paused')).toHaveLength(1)
    expect(x.events()).not.toContain('workers_resumed')
    may = true
    await x.tick(6)
    expect(x.file()?.supervisor.heartbeat_at).not.toBe(before)
    expect(x.events().filter((e) => e === 'workers_resumed')).toHaveLength(1)
    expect(await x.lifecycle.submit('after', 'trip', { kind: 'park', why: 'owner' })).toMatchObject({
      status: 'accepted',
    })
  })

  it('while the lock check fails an ask is unavailable as paused, not as detached for good', async () => {
    let may = true
    const x = setup({ mayRun: () => may })
    await live(x)
    may = false
    await x.tick()
    expect(await x.lifecycle.submit('during', 'trip', { kind: 'stop' })).toEqual({
      id: 'during',
      status: 'unavailable',
      reason: 'paused',
    })
    expect(x.host().signals).toEqual([])
  })

  it('a host that may not run any more gets no further pass and nothing written, and can still detach', async () => {
    let may = true
    const x = setup({ mayRun: () => may })
    await live(x)
    const before = x.file()?.supervisor.heartbeat_at
    may = false
    await x.tick(10)
    expect(x.file()?.supervisor.heartbeat_at).toBe(before)
    expect(await x.lifecycle.submit('late', 'trip', { kind: 'stop' })).toMatchObject({ status: 'unavailable' })
    await x.lifecycle.detach()
    expect(x.host().running).toBe(true)
  })
})
