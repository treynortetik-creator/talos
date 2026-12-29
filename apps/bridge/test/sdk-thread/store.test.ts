// workers.json with an `sdk` entry (src/sdk-thread/store.ts, protocol WorkerEntry.runtime): written one thread at a time, read by the
// hub's own parser, and tolerated by a reader that has never heard of the kind.
import { describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { WorkerEntry } from '@talos-app/protocol'
import { fileSdkStore, sdkThreadIds, sdkWorkersPath } from '../../src/sdk-thread/store.ts'
import { workersJsonPath } from '../../src/worker/files.ts'
import { testTempDir } from '../temp-dirs.ts'

const home = () => {
  return realpathSync(testTempDir('talos-sdkstore-'))
}

const SID = '11111111-2222-3333-4444-555555555555'
const entry = (over: Record<string, unknown> = {}) => ({
  state: 'parked',
  session_id: SID,
  previous_ids: [],
  tmux: 't-trip',
  pane_pid: 0,
  cwd: '/nohome/alex/trip',
  model: 'inherit',
  started_at: null,
  last_turn_at: null,
  parked_at: null,
  restarts: [],
  error: null,
  ...over,
})

describe('the entries of runtime sdk, in sdk-workers.json', () => {
  it('are written one thread at a time to the runner’s own file (0600), read back with their own fields, and workers.json is never created or touched', () => {
    const h = home()
    const s = fileSdkStore(h)
    expect(s.load()).toEqual({})
    const e = WorkerEntry.parse(entry({ state: 'busy', runtime: 'sdk' }))
    expect(s.save('trip', { entry: e, owed: true, start: null })).toBe(true)
    expect(s.save('work', { entry: { ...e, tmux: 't-work' }, owed: false, start: null })).toBe(true)
    expect(existsSync(workersJsonPath(h))).toBe(false)
    expect(statSync(sdkWorkersPath(h)).mode & 0o777).toBe(0o600)
    const raw = JSON.parse(readFileSync(sdkWorkersPath(h), 'utf8'))
    expect(raw.v).toBe(1)
    expect(raw.threads.trip).toMatchObject({ runtime: 'sdk', state: 'busy', sdk_owed: true })
    expect(raw.threads.work.sdk_owed).toBeUndefined()
    expect(Object.keys(raw.threads).sort()).toEqual(['trip', 'work'])
    const back = s.load()
    expect(back.trip?.entry).toMatchObject({ runtime: 'sdk', state: 'busy', session_id: SID })
    expect(back.trip?.owed).toBe(true)
    expect(back.work?.owed).toBe(false)
    expect(sdkThreadIds(h).sort()).toEqual(['trip', 'work'])
  })
})

describe('a registry that cannot be read is never written over', () => {
  it('reports a torn file, refuses to save or delete, and leaves its bytes as they are', () => {
    const h = home()
    const s = fileSdkStore(h)
    expect(s.unreadable?.()).toEqual({ torn: false, ids: [] })
    mkdirSync(h, { recursive: true })
    writeFileSync(sdkWorkersPath(h), '{"v":1,"threads":{"trip":')
    expect(s.unreadable?.()).toEqual({ torn: true, ids: [] })
    expect(s.save('work', { entry: WorkerEntry.parse(entry({ runtime: 'sdk' })), owed: false, start: null })).toBe(
      false,
    )
    expect(s.delete('trip')).toBe(false)
    expect(readFileSync(sdkWorkersPath(h), 'utf8')).toBe('{"v":1,"threads":{"trip":')
  })

  it('holds only the thread whose own entry does not parse: it is kept as it is while the others are saved and read', () => {
    const h = home()
    mkdirSync(h, { recursive: true })
    writeFileSync(sdkWorkersPath(h), JSON.stringify({ v: 1, threads: { bad: { state: 'nonsense' }, trip: entry() } }))
    const s = fileSdkStore(h)
    expect(s.unreadable?.()).toEqual({ torn: false, ids: ['bad'] })
    expect(s.save('bad', { entry: WorkerEntry.parse(entry({ runtime: 'sdk' })), owed: false, start: null })).toBe(false)
    expect(
      s.save('trip', { entry: WorkerEntry.parse(entry({ runtime: 'sdk', state: 'live' })), owed: false, start: null }),
    ).toBe(true)
    const raw = JSON.parse(readFileSync(sdkWorkersPath(h), 'utf8'))
    expect(raw.threads.bad).toEqual({ state: 'nonsense' })
    expect(raw.threads.trip.state).toBe('live')
  })
})
