// How the supervisor reads workers.json when it starts (worker-lifecycle/worker-registry.ts): only a file that is confirmed missing
// begins an empty list; one that is there but cannot be read (no permission, torn, newer) freezes it with nothing written over it,
// the owner is told once, it is read again each beat and adopted when it reads. On the lifecycle on a fake pane and a fake clock. No golden trace here (new behaviour).
import { afterEach, describe, expect, it } from 'bun:test'
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { WORKER_TIMING, WORKERS_UNREADABLE_NOTICE } from '@talos-app/protocol'
import { workersJsonPath } from '../../src/worker/files.ts'
import { readNotices } from '../../src/worker-lifecycle/worker-notices.ts'
import { cleanupHomes, setup } from './harness.ts'
import { discardTraces } from './trace.ts'

afterEach(() => {
  discardTraces()
  cleanupHomes()
})

const SESSION = '11111111-2222-3333-4444-999999999999'
const SAID = WORKERS_UNREADABLE_NOTICE.file.text // the shared line (workers-unreadable.ts), as the Mac says it
const parked = (over: Record<string, unknown> = {}) => ({
  state: 'parked',
  session_id: SESSION,
  tmux: 't-trip',
  pane_pid: 0,
  cwd: '/home/alex/trip',
  stopped_why: 'idle',
  ...over,
})
const HEAD = { v: 1, supervisor: { pid: 1, heartbeat_at: '2026-11-10T11:59:00.000Z' } }
const seed = (x: ReturnType<typeof setup>, rest: Record<string, unknown> = {}, threads: Record<string, unknown> = {}) =>
  writeFileSync(workersJsonPath(x.home), JSON.stringify({ ...HEAD, threads: { trip: parked(), ...threads }, ...rest }))
/** Same file, same place: a replacement (a write by the supervisor) would change the inode, the size or the time. */
const stamp = (x: ReturnType<typeof setup>) => {
  const s = statSync(workersJsonPath(x.home))
  return `${s.ino}:${s.size}:${s.mtimeMs}`
}
/** A file the running user really cannot read (a test run as root, or on a system that ignores modes, cannot make one). */
const canDenyRead = (x: ReturnType<typeof setup>) => {
  chmodSync(workersJsonPath(x.home), 0o000)
  try {
    readFileSync(workersJsonPath(x.home))
    chmodSync(workersJsonPath(x.home), 0o600)
    return false
  } catch {
    return true
  }
}
/** The owner's default thread is known (the update line's way to the owner) and an update restart is off. */
const quiet = (o: Parameters<typeof setup>[0] = {}) => setup({ updates: { on: () => false }, ...o })
/** Running as root, a file cannot be made unreadable: the test that needs one is skipped (shown as skipped), not passed. */
const asRoot = (process.getuid?.() ?? 1) === 0
const said = (x: ReturnType<typeof setup>) => x.posts.filter(([, text]) => text === SAID)

describe('a workers.json this process cannot read', () => {
  it('freezes immediately but says nothing if the next beat can read the file', async () => {
    const x = quiet()
    const torn = '{"v": 1, "threads": {"trip": {"sta'
    writeFileSync(workersJsonPath(x.home), torn)
    await x.tick()
    await x.m.start('trip')
    expect(readFileSync(workersJsonPath(x.home), 'utf8')).toBe(torn)
    expect(x.hosts.size).toBe(0)
    expect(x.events()).toContain('workers_file_unreadable')
    expect(said(x)).toEqual([])
    seed(x)
    await x.tick()
    expect(x.m.entry('trip')?.session_id).toBe(SESSION)
    expect(said(x)).toEqual([])
  })

  // skip: as root a chmod 000 file is still readable, so this machine cannot make the unreadable case
  it.skipIf(asRoot)(
    'keeps the saved sessions: nothing is written, started or stopped, the owner is told once, and it is adopted when it reads',
    async () => {
      const x = quiet()
      seed(x)
      const before = readFileSync(workersJsonPath(x.home), 'utf8')
      expect(canDenyRead(x)).toBe(true)
      const was = stamp(x)
      await x.tick()
      await x.m.start('trip')
      await x.tick(6) // past a publish interval
      await x.tick(6)
      expect(stamp(x)).toBe(was) // never replaced, though the folder would allow it
      expect(x.hosts.size).toBe(0)
      expect(x.events()).toContain('worker_start_refused')
      expect(x.events().filter((e) => e === 'workers_file_unreadable')).toHaveLength(1)
      expect(said(x)).toEqual([['general', SAID]])
      chmodSync(workersJsonPath(x.home), 0o600)
      await x.tick()
      expect(x.events()).toContain('workers_file_readable')
      expect(x.m.state('trip')).toBe('parked')
      expect(x.m.entry('trip')?.session_id).toBe(SESSION)
      expect(x.file()?.threads.trip?.session_id).toBe(SESSION)
      expect(said(x)).toHaveLength(1) // not said again, and nothing said on recovery
      expect(before).toContain(SESSION)
      await x.m.start('trip')
      expect(x.m.state('trip')).toBe('starting')
    },
  )
  it('torn JSON stays frozen with its bytes, is read again each beat, and is adopted once it is whole', async () => {
    const x = quiet()
    writeFileSync(workersJsonPath(x.home), '{"v": 1, "threads": {"trip": {"sta')
    await x.tick()
    await x.tick(6)
    await x.m.start('trip')
    expect(readFileSync(workersJsonPath(x.home), 'utf8')).toBe('{"v": 1, "threads": {"trip": {"sta')
    expect(x.hosts.size).toBe(0)
    expect(said(x)).toHaveLength(1)
    seed(x)
    await x.tick()
    expect(x.m.state('trip')).toBe('parked')
    expect(x.m.entry('trip')?.session_id).toBe(SESSION)
    expect(x.file()?.threads.trip?.session_id).toBe(SESSION)
  })
  it('a post that failed is tried again; a restart while still frozen says nothing more; a read that works forgets it, so a later freeze says it again', async () => {
    const torn = '{"v": 1, "threads": {"trip": {"sta'
    let outcome: 'failed' | 'sent' = 'failed'
    let attempts = 0
    const x = quiet({
      postOutcome: () => {
        attempts++
        return outcome
      },
    })
    writeFileSync(workersJsonPath(x.home), torn)
    await x.tick()
    expect(attempts).toBe(0)
    await x.tick()
    expect(attempts).toBe(1)
    expect(said(x)).toEqual([]) // refused by the relay: nothing sent
    outcome = 'sent'
    await x.tick(WORKER_TIMING.notice_retry_s)
    expect(attempts).toBe(2)
    expect(said(x)).toEqual([['general', SAID]])
    await x.tick(WORKER_TIMING.notice_retry_s)
    expect(said(x)).toHaveLength(1)
    // a new process on the same home, still frozen: no second line
    const y = quiet({ home: x.home })
    await y.tick()
    await y.tick(WORKER_TIMING.notice_retry_s)
    expect(said(y)).toEqual([])
    expect(readNotices(x.home, 'general')[WORKERS_UNREADABLE_NOTICE.file.id]?.open).toBe(true)
    // the file reads: the record goes, and the next freeze is told again
    seed(y)
    await y.tick()
    expect(readNotices(x.home, 'general')[WORKERS_UNREADABLE_NOTICE.file.id]).toBeUndefined()
    writeFileSync(workersJsonPath(x.home), torn)
    const z = quiet({ home: x.home })
    await z.tick()
    expect(said(z)).toEqual([])
    await z.tick()
    expect(said(z)).toEqual([['general', SAID]])
    // the owner fixes it and a new process reads it at once (it never froze): the record goes then too, so the next break is told
    seed(z)
    const b = quiet({ home: x.home })
    await b.tick()
    expect(readNotices(x.home, 'general')[WORKERS_UNREADABLE_NOTICE.file.id]).toBeUndefined()
    writeFileSync(workersJsonPath(x.home), torn)
    const c = quiet({ home: x.home })
    await c.tick()
    expect(said(c)).toEqual([])
    await c.tick()
    expect(said(c)).toEqual([['general', SAID]])
  })
  it('a newer file (v 2) is not written over', async () => {
    const x = quiet()
    const text = JSON.stringify({ ...HEAD, v: 2, threads: {} })
    writeFileSync(workersJsonPath(x.home), text)
    await x.tick()
    await x.tick(6)
    expect(readFileSync(workersJsonPath(x.home), 'utf8')).toBe(text)
    expect(said(x)).toHaveLength(1)
  })
  it('a zero-byte file reads as missing at a start: an empty list, written on the first beat, nothing said', async () => {
    const x = quiet()
    writeFileSync(workersJsonPath(x.home), '')
    await x.tick()
    expect(x.file()?.threads).toEqual({})
    expect(x.posts).toEqual([])
    expect(x.events()).not.toContain('workers_file_unreadable')
  })
  it('frozen, then truncated to zero bytes: one empty beat stays frozen, the second reads as missing and is written', async () => {
    const x = quiet()
    writeFileSync(workersJsonPath(x.home), '{"v": 1, "threads": {"trip": {"sta')
    await x.tick()
    writeFileSync(workersJsonPath(x.home), '') // an editor that truncates and then writes is here for a moment
    await x.tick()
    expect(readFileSync(workersJsonPath(x.home), 'utf8')).toBe('')
    expect(x.events()).not.toContain('workers_file_readable')
    await x.tick()
    expect(x.events()).toContain('workers_file_readable')
    expect(x.file()?.threads).toEqual({})
  })
  it('frozen, empty on one beat, then torn: the count starts again, so two empty beats apart do not unfreeze it', async () => {
    const x = quiet()
    const torn = '{"v": 1, "threads": {"trip": {"sta'
    writeFileSync(workersJsonPath(x.home), torn)
    await x.tick()
    writeFileSync(workersJsonPath(x.home), '')
    await x.tick()
    writeFileSync(workersJsonPath(x.home), torn)
    await x.tick()
    writeFileSync(workersJsonPath(x.home), '')
    await x.tick()
    expect(readFileSync(workersJsonPath(x.home), 'utf8')).toBe('')
    expect(x.events()).not.toContain('workers_file_readable')
  })
  it('a file that is confirmed missing begins an empty list: it is created on the first beat, with nothing said', async () => {
    const x = quiet()
    expect(existsSync(workersJsonPath(x.home))).toBe(false)
    await x.tick()
    expect(x.file()?.threads).toEqual({})
    expect(x.posts).toEqual([])
    expect(x.events()).not.toContain('workers_file_unreadable')
  })
})
