// workers.json with an `sdk` entry (src/sdk-thread/store.ts, protocol WorkerEntry.runtime): written one thread at a time, read by the
// hub's own parser, and tolerated by a reader that has never heard of the kind.
import { afterEach, describe, expect, it } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  parseWorkersFile,
  readWorkersFile,
  ThreadId,
  WorkerEntry,
  type WorkerEntryT,
  WorkersFile,
} from '@talos-app/protocol'
import { z } from 'zod'
import { fileSdkStore, sdkThreadIds, sdkWorkersPath } from '../../src/sdk-thread/store.ts'
import { WorkersReader, workersJsonPath } from '../../src/worker/files.ts'
import { buildWorkersFile, writeWorkersFile } from '../../src/worker-lifecycle/workers-file.ts'

const dirs: string[] = []
const home = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'talos-sdkstore-')))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const SID = '11111111-2222-3333-4444-555555555555'
const entry = (over: Record<string, unknown> = {}) => ({
  state: 'parked',
  session_id: SID,
  previous_ids: [],
  tmux: 't-trip',
  pane_pid: 0,
  cwd: '/home/alex/trip',
  model: 'inherit',
  started_at: null,
  last_turn_at: null,
  parked_at: null,
  restarts: [],
  error: null,
  ...over,
})
const file = (threads: Record<string, unknown>) => ({
  v: 1,
  supervisor: { pid: 7, heartbeat_at: '2026-10-28T15:00:00.000Z', workers_supported: true },
  threads,
})
/** config.json with these threads on the SDK: the reader overlays the runner's file for them and for no other. */
const config = (h: string, sdk: string[], cli: string[] = []) => {
  mkdirSync(h, { recursive: true })
  const t = (id: string, runtime?: string) => ({ id, name: id, session: 'dedicated', ...(runtime ? { runtime } : {}) })
  writeFileSync(
    join(h, 'config.json'),
    JSON.stringify({
      default_thread: 'general',
      dedicated: { enabled: true },
      threads: [...sdk.map((i) => t(i, 'sdk')), ...cli.map((i) => t(i))],
    }),
  )
}
const put = (h: string, f: unknown) => {
  mkdirSync(dirname(workersJsonPath(h)), { recursive: true })
  writeFileSync(workersJsonPath(h), JSON.stringify(f))
}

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

  it('are never touched when the supervisor rewrites workers.json, and the supervisor’s entries are never read as sdk ones', () => {
    const h = home()
    const s = fileSdkStore(h)
    s.save('trip', { entry: WorkerEntry.parse(entry({ runtime: 'sdk' })), owed: false, start: null })
    const before = readFileSync(sdkWorkersPath(h), 'utf8')
    for (let n = 0; n < 3; n++)
      writeWorkersFile(
        h,
        buildWorkersFile({
          pid: 77 + n,
          nowMs: Date.parse('2026-10-28T15:00:00Z'),
          mainPanePid: 9,
          threads: { pane: { ...entry({ state: 'live' }), tmux: 't-pane' } as never },
        }),
      )
    expect(readFileSync(sdkWorkersPath(h), 'utf8')).toBe(before)
    expect(Object.keys(s.load())).toEqual(['trip'])
    // and the other way: a save leaves workers.json byte for byte
    const bytes = readFileSync(workersJsonPath(h), 'utf8')
    s.save('work', {
      entry: WorkerEntry.parse(entry({ runtime: 'sdk', tmux: 't-work' })),
      owed: false,
      start: null,
    })
    expect(readFileSync(workersJsonPath(h), 'utf8')).toBe(bytes)
  })

  it('skip an entry that cannot be read and a thread id that is not one; a torn file reads as none', () => {
    const h = home()
    mkdirSync(h, { recursive: true })
    writeFileSync(sdkWorkersPath(h), JSON.stringify({ v: 1, threads: { odd: { state: 'nonsense' }, trip: entry() } }))
    expect(Object.keys(fileSdkStore(h).load())).toEqual(['trip'])
    expect(fileSdkStore(h).load().trip?.entry.runtime).toBe('sdk')
    expect(fileSdkStore(h).save('../escape', { entry: WorkerEntry.parse(entry()), owed: false, start: null })).toBe(
      false,
    )
    writeFileSync(sdkWorkersPath(h), 'not json')
    expect(fileSdkStore(h).load()).toEqual({})
  })
})

describe('the hub’s reader of both files', () => {
  it('reads sdk entries beside the recorded supervisor’s entries', () => {
    const h = home()
    config(h, ['trip', 'work'])
    const s = fileSdkStore(h)
    s.save('trip', {
      entry: WorkerEntry.parse(entry({ state: 'live', runtime: 'sdk' })),
      owed: false,
      start: null,
    })
    const r = new WorkersReader(h)
    expect(r.read()).toBeNull()
    writeWorkersFile(
      h,
      buildWorkersFile({
        pid: 7,
        nowMs: Date.now(),
        mainPanePid: 9,
        threads: { pane: { ...entry({ state: 'live' }), tmux: 't-pane' } as never },
      }),
    )
    const both = r.read()
    expect(Object.keys(both?.threads ?? {}).sort()).toEqual(['pane', 'trip'])
    expect(both?.threads.pane?.runtime).toBeUndefined()
    expect(both?.supervisor.pid).toBe(7)
    // a change to either file is seen
    s.save('work', {
      entry: WorkerEntry.parse(entry({ runtime: 'sdk', tmux: 't-work' })),
      owed: false,
      start: null,
    })
    expect(Object.keys(r.read()?.threads ?? {}).sort()).toEqual(['pane', 'trip', 'work'])
    writeFileSync(workersJsonPath(h), '{')
    expect(r.read()).toBeNull()
    rmSync(workersJsonPath(h))
    expect(r.read()).toBeNull()
  })
})

describe('an older reader of workers.json', () => {
  // the reader before this change: the same schema without the `runtime` key
  const OldEntry = WorkerEntry.omit({ runtime: true })

  it('ignores the kind: the entry reads as it always did, the key stripped', () => {
    const old = OldEntry.parse(entry({ state: 'live', runtime: 'sdk' }))
    expect('runtime' in old).toBe(false)
    expect(old.session_id).toBe(SID)
    expect(old.state).toBe('live')
  })

  it('takes the whole file with an sdk entry in it, and the entries beside it unchanged', () => {
    const f = file({ pane: entry({ tmux: 't-pane' }), trip: entry({ state: 'busy', runtime: 'sdk' }) })
    const OldFile = WorkersFile.extend({ threads: z.record(ThreadId, OldEntry) })
    const parsed = OldFile.safeParse(f)
    expect(parsed.success).toBe(true)
    expect(Object.keys(parsed.success ? parsed.data.threads : {})).toEqual(['pane', 'trip'])
    // and the current reader, entry by entry, as the hub reads it
    const r = readWorkersFile(JSON.stringify(f))
    expect(r).not.toBeNull()
  })

  it('is not undone by a kind this build does not know: that entry reads as a pane, the file stays readable', () => {
    const e = WorkerEntry.parse(entry({ runtime: 'future-kind' }))
    expect(e.runtime).toBeUndefined()
  })
})

describe('the reader overlays the runner’s file only while config says sdk', () => {
  const sdkEntry = (over: Record<string, unknown> = {}) =>
    WorkerEntry.parse(entry({ state: 'live', runtime: 'sdk', pane_pid: 99, ...over }))

  it('ignores the former SDK session of a shared or archived thread', () => {
    const h = home()
    fileSdkStore(h).save('trip', { entry: sdkEntry(), owed: false, start: null })
    for (const fields of [{ session: 'shared' }, { session: 'dedicated', archived: true }]) {
      writeFileSync(
        join(h, 'config.json'),
        JSON.stringify({
          default_thread: 'general',
          dedicated: { enabled: true },
          threads: [{ id: 'trip', runtime: 'sdk', ...fields }],
        }),
      )
      expect(new WorkersReader(h).read()?.threads.trip).toBeUndefined()
    }
  })

  it('does not read an entry left for a thread that is a pane’s again (config says cli), and reads it again when config says sdk', () => {
    const h = home()
    fileSdkStore(h).save('trip', { entry: sdkEntry(), owed: false, start: null })
    put(h, file({ trip: entry({ state: 'parked' }) }))
    config(h, [], ['trip'])
    const r = new WorkersReader(h)
    expect(r.read()?.threads.trip?.state).toBe('parked') // the supervisor's own entry, not the stale sdk one
    expect(r.read()?.threads.trip?.pane_pid).toBe(0)
    config(h, ['trip'])
    expect(r.read()?.threads.trip?.state).toBe('live')
    expect(r.read()?.threads.trip?.runtime).toBe('sdk')
  })

  it('reads no sdk entry at all when config.json cannot be read', () => {
    const h = home()
    fileSdkStore(h).save('trip', { entry: sdkEntry(), owed: false, start: null })
    expect(new WorkersReader(h).read()).toBeNull()
  })

  it('makes the sdk threads unavailable, not parked, when the runner’s file is torn', () => {
    const h = home()
    config(h, ['trip', 'work'], ['pane'])
    put(h, file({ pane: entry({ state: 'live' }) }))
    writeFileSync(sdkWorkersPath(h), '{"v":1,"threads":{"trip":')
    const read = new WorkersReader(h).read()
    expect(read?.unavailable.sort()).toEqual(['trip', 'work'])
    expect(Object.keys(read?.threads ?? {})).toEqual(['pane'])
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

  it('deletes one thread’s entry and leaves the others (and a delete of an absent one is fine)', () => {
    const h = home()
    const s = fileSdkStore(h)
    expect(s.delete('trip')).toBe(true)
    s.save('trip', { entry: WorkerEntry.parse(entry({ runtime: 'sdk' })), owed: false, start: null })
    s.save('work', { entry: WorkerEntry.parse(entry({ runtime: 'sdk', tmux: 't-work' })), owed: false, start: null })
    expect(s.delete('trip')).toBe(true)
    expect(Object.keys(s.load())).toEqual(['work'])
    expect(s.delete('trip')).toBe(true)
  })
})
