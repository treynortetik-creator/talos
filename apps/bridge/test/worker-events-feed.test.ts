// The bridge's reader of worker-events.jsonl (router/worker-events-feed.ts): each new exited or turn_ended line handed to the stop
// watch once, from a cursor kept in kv. Lines are written here as the supervisor's event-log.ts writes them.
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs'
import { appendFileSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type StoppedEvent, WORKER_EVENTS_CURSOR_KEY, WorkerEventsFeed } from '../src/router/worker-events-feed.ts'
import {
  type LoggedWorkerEvent,
  readWorkerEvents,
  WORKER_EVENTS_AHEAD_MS,
  WORKER_EVENTS_READ_CAP,
  WorkerEventsReader,
} from '../src/worker-lifecycle/index.ts'

const FILE = 'worker-events.jsonl'
const tmps: string[] = []
afterEach(() => {
  for (const d of tmps.splice(0)) rmSync(d, { recursive: true, force: true })
})

type Kv = { get(k: string): string | undefined; set(k: string, v: string): unknown }
function setup(kv: Kv = new Map<string, string>()) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'wevents-')))
  tmps.push(home)
  const got: StoppedEvent[] = []
  const warns: Array<[string, Record<string, unknown> | undefined]> = []
  const make = () =>
    new WorkerEventsFeed({
      home,
      kvGet: (k) => kv.get(k),
      kvSet: (k, v) => kv.set(k, v),
      onEvent: (e) => got.push(e),
      warn: (m, f) => warns.push([m, f]),
    })
  return { home, kv, got, warns, feed: make(), make }
}

const ended = (thread = 'trip') => ({
  kind: 'turn_ended',
  at: '2031-03-10T12:00:00.000Z',
  thread,
  sessionId: 's-1',
  transcriptPath: null,
})
const exited = (thread = 'trip') => ({
  kind: 'exited',
  at: '2031-03-10T12:00:00.000Z',
  thread,
  sessionId: 's-1',
  pid: 4242,
  code: 1,
  signal: null,
  hostLost: false,
  asked: null,
  transcriptPath: null,
})
const line = (generation: number, seq: number, e: object) => `${JSON.stringify({ v: 1, generation, seq, ...e })}\n`
const put = (home: string, text: string, file = FILE) => appendFileSync(join(home, file), text, { mode: 0o600 })

describe('the worker events feed', () => {
  test('a turn_ended and an exited line each reach onWorkerStopped once, without generation or seq', () => {
    const x = setup()
    x.feed.tick() // first start: an empty log, the cursor at its end
    put(x.home, line(1, 1, ended()) + line(1, 2, exited('b')))
    x.feed.tick()
    expect(x.got).toEqual([ended(), exited('b')] as StoppedEvent[])
    x.feed.tick()
    x.feed.tick()
    expect(x.got).toHaveLength(2)
  })

  test('a first start with no cursor begins at the end: old history is never replayed', () => {
    const x = setup()
    put(x.home, line(1, 1, ended()) + line(1, 2, ended()))
    x.feed.tick()
    expect(x.got).toEqual([])
    expect(JSON.parse(x.kv.get(WORKER_EVENTS_CURSOR_KEY) ?? '')).toEqual({ generation: 1, seq: 2 })
    put(x.home, line(1, 3, exited()))
    x.feed.tick()
    expect(x.got.map((e) => e.kind)).toEqual(['exited'])
  })

  test('a bridge restart reads from the kept cursor: nothing replayed, nothing missed', () => {
    const x = setup()
    x.feed.tick()
    put(x.home, line(1, 1, ended()))
    x.feed.tick()
    expect(x.got).toHaveLength(1)
    put(x.home, line(1, 2, exited())) // written while the bridge was down
    x.make().tick() // a new feed, the same kv
    expect(x.got.map((e) => e.kind)).toEqual(['turn_ended', 'exited'])
  })

  test('a roll to .1 between two ticks loses nothing', () => {
    const x = setup()
    x.feed.tick()
    put(x.home, line(1, 1, ended('a')))
    x.feed.tick()
    put(x.home, line(1, 2, ended('b')))
    renameSync(join(x.home, FILE), join(x.home, `${FILE}.1`)) // the supervisor's roll
    put(x.home, line(1, 3, ended('c')))
    x.feed.tick()
    expect(x.got.map((e) => e.thread)).toEqual(['a', 'b', 'c'])
  })

  test('a new generation is read from its first seq', () => {
    const x = setup()
    x.feed.tick()
    put(x.home, line(1, 1, ended('a')) + line(1, 2, ended('b')) + line(1, 3, ended('c')))
    x.feed.tick()
    put(x.home, line(2, 1, ended('d')) + line(2, 2, ended('e')))
    x.feed.tick()
    expect(x.got.map((e) => e.thread)).toEqual(['a', 'b', 'c', 'd', 'e'])
  })

  test('a torn last line is skipped, then read on the next tick once it is whole', () => {
    const x = setup()
    x.feed.tick()
    const whole = line(1, 2, ended('b'))
    put(x.home, line(1, 1, ended('a')) + whole.slice(0, 20))
    x.feed.tick()
    expect(x.got.map((e) => e.thread)).toEqual(['a'])
    put(x.home, whole.slice(20, -1)) // the JSON whole, its newline not yet written: still torn
    x.feed.tick()
    expect(x.got.map((e) => e.thread)).toEqual(['a'])
    put(x.home, '\n')
    x.feed.tick()
    expect(x.got.map((e) => e.thread)).toEqual(['a', 'b'])
  })

  test('a dropped marker is logged, never handed on, and the cursor moves past it', () => {
    const x = setup()
    x.feed.tick()
    put(x.home, line(1, 1, { kind: 'dropped', count: 7 }) + line(1, 2, ended()))
    x.feed.tick()
    expect(x.got.map((e) => e.kind)).toEqual(['turn_ended'])
    expect(x.warns).toContainEqual(['worker events dropped by the supervisor', { count: 7 }])
    x.feed.tick()
    expect(x.got).toHaveLength(1)
  })

  test('a log that starts over below the cursor (removed, generations from 1 again) is read from its start', () => {
    const x = setup()
    x.feed.tick()
    put(x.home, line(3, 1, ended('a')) + line(3, 2, ended('b')))
    x.feed.tick()
    rmSync(join(x.home, FILE))
    put(x.home, line(1, 1, ended('c')))
    x.feed.tick()
    expect(x.got.map((e) => e.thread)).toEqual(['a', 'b', 'c'])
    x.feed.tick()
    expect(x.got).toHaveLength(3)
  })

  test('a handler that throws is logged, and the lines after it still go', () => {
    const x = setup()
    let n = 0
    const feed = new WorkerEventsFeed({
      home: x.home,
      kvGet: (k) => x.kv.get(k),
      kvSet: (k, v) => x.kv.set(k, v),
      onEvent: (e) => {
        n++
        if (e.thread === 'a') throw new Error('boom')
      },
      warn: (m, f) => x.warns.push([m, f]),
    })
    feed.tick()
    put(x.home, line(1, 1, ended('a')) + line(1, 2, ended('b')))
    feed.tick()
    expect(n).toBe(2)
    expect(x.warns.map((w) => w[0])).toContain('worker event not handled')
  })
})

describe('a generation no supervisor could have written is ignored', () => {
  const NOW = Date.parse('2031-03-10T12:00:00.000Z')
  const MAX = Number.MAX_SAFE_INTEGER // 9007199254740991
  const at = (x: ReturnType<typeof setup>) =>
    new WorkerEventsFeed({
      home: x.home,
      kvGet: (k) => x.kv.get(k),
      kvSet: (k, v) => x.kv.set(k, v),
      onEvent: (e) => x.got.push(e),
      warn: (m, f) => x.warns.push([m, f]),
      now: () => NOW,
    })

  test('a forged max-generation line moves no cursor, and the real event after it is read and delivered', () => {
    const x = setup()
    const feed = at(x)
    feed.tick()
    put(x.home, line(NOW - 60_000, 1, ended('a')))
    feed.tick()
    put(x.home, line(MAX, 1, ended('forged')))
    feed.tick()
    put(x.home, line(NOW - 60_000, 2, ended('b')))
    feed.tick()
    expect(x.got.map((e) => e.thread)).toEqual(['a', 'b'])
    expect(JSON.parse(x.kv.get(WORKER_EVENTS_CURSOR_KEY) ?? '')).toEqual({ generation: NOW - 60_000, seq: 2 })
    expect(x.warns.filter(([m]) => m === 'worker events line ignored')).toHaveLength(1)
  })

  test('the bound: a day past the clock is read, one millisecond more is not', () => {
    const x = setup()
    put(
      x.home,
      line(NOW + WORKER_EVENTS_AHEAD_MS, 1, ended('in')) + line(NOW + WORKER_EVENTS_AHEAD_MS + 1, 1, ended('out')),
    )
    expect(new WorkerEventsReader(x.home, undefined, () => NOW).read().map((e) => e.generation)).toEqual([
      NOW + WORKER_EVENTS_AHEAD_MS,
    ])
  })

  test('a cursor kept from a forged line is dropped: the feed starts at the end and real events go on', () => {
    const x = setup()
    x.kv.set(WORKER_EVENTS_CURSOR_KEY, JSON.stringify({ generation: MAX, seq: 1 }))
    const feed = at(x)
    feed.tick()
    put(x.home, line(NOW - 60_000, 1, ended('a')))
    feed.tick()
    expect(x.got.map((e) => e.thread)).toEqual(['a'])
  })
})

/** A kv whose cursor key fails while `broken` says so (SQLITE_BUSY, a full disk); every other key works. */
function flakyKv(broken: { get: boolean; set: boolean }) {
  const m = new Map<string, string>()
  return {
    m,
    get: (k: string) => {
      if (broken.get && k === WORKER_EVENTS_CURSOR_KEY) throw new Error('SQLITE_BUSY: database is locked')
      return m.get(k)
    },
    set: (k: string, v: string) => {
      if (broken.set && k === WORKER_EVENTS_CURSOR_KEY) throw new Error('SQLITE_FULL: database or disk is full')
      m.set(k, v)
    },
  }
}

describe('a store that fails never breaks the tick (R1-1)', () => {
  test('kvGet throwing: tick never throws, is told once while it lasts, and once kv answers nothing is missed', () => {
    const broken = { get: false, set: false }
    const kv = flakyKv(broken)
    const x = setup(kv)
    x.feed.tick() // the cursor at the (empty) end, kept in kv
    put(x.home, line(1, 1, ended('a')))
    broken.get = true
    const fresh = x.make() // a bridge restart while the store is busy
    for (let i = 0; i < 5; i++) expect(() => fresh.tick()).not.toThrow()
    expect(x.got).toEqual([])
    expect(x.warns.filter((w) => w[0] === 'worker events cursor not read')).toHaveLength(1)
    broken.get = false
    fresh.tick()
    expect(x.got.map((e) => e.thread)).toEqual(['a'])
  })

  test('kvSet throwing: each line handed on once (never again at every tick), told once, and the cursor kept once kv takes it', () => {
    const broken = { get: false, set: false }
    const kv = flakyKv(broken)
    const x = setup(kv)
    x.feed.tick()
    broken.set = true
    put(x.home, line(1, 1, ended('a')) + line(1, 2, exited('b')))
    for (let i = 0; i < 5; i++) expect(() => x.feed.tick()).not.toThrow()
    expect(x.got.map((e) => e.thread)).toEqual(['a', 'b'])
    expect(x.warns.filter((w) => w[0] === 'worker events cursor not kept')).toHaveLength(1)
    broken.set = false
    x.feed.tick()
    expect(JSON.parse(kv.m.get(WORKER_EVENTS_CURSOR_KEY) ?? '')).toEqual({ generation: 1, seq: 2 })
    expect(x.got).toHaveLength(2)
  })

  test('a first start whose kvSet throws still begins at the end, and does not throw', () => {
    const kv = flakyKv({ get: false, set: true })
    const x = setup(kv)
    put(x.home, line(1, 1, ended('old')))
    expect(() => x.feed.tick()).not.toThrow()
    put(x.home, line(1, 2, ended('new')))
    x.feed.tick()
    expect(x.got.map((e) => e.thread)).toEqual(['new'])
  })
})

/** Each line's thread (a dropped marker has none: its kind instead). */
const threads = (es: LoggedWorkerEvent[]) => es.map((e) => ('thread' in e ? e.thread : e.kind))

describe('reading the log (worker-lifecycle/event-log.ts)', () => {
  test('a roll between the reads of .1 and the current file loses no line (R1-2)', () => {
    const x = setup()
    const main = join(x.home, FILE)
    put(x.home, line(1, 1, ended('a')), `${FILE}.1`) // the older file
    put(x.home, line(1, 2, ended('b'))) // the current one, still unread
    let rolled = false
    // the supervisor's roll lands just as the reader reaches the current file, after it took .1
    const roll = (p: unknown) => {
      if (rolled || p !== main) return
      rolled = true
      renameSync(main, `${main}.1`)
      put(x.home, line(1, 3, ended('c')))
    }
    const realOpen = fs.openSync
    const realRead = fs.readFileSync
    const o = spyOn(fs, 'openSync').mockImplementation((p, flags, mode) => {
      roll(p)
      return realOpen(p, flags, mode)
    })
    const r = spyOn(fs, 'readFileSync').mockImplementation(((p: fs.PathOrFileDescriptor, o?: never) => {
      roll(p)
      return realRead(p, o)
    }) as typeof fs.readFileSync)
    try {
      expect(threads(readWorkerEvents(x.home))).toEqual(['a', 'b', 'c'])
    } finally {
      o.mockRestore()
      r.mockRestore()
    }
    expect(rolled).toBe(true)
  })

  test('a roll that gives the new current file the old .1 inode number loses no line (ext4 reuses one at once)', () => {
    const x = setup()
    const main = join(x.home, FILE)
    put(x.home, line(1, 1, ended('a')), `${FILE}.1`)
    put(x.home, line(1, 2, ended('b')))
    const realOpen = fs.openSync
    const realFstat = fs.fstatSync
    const pathOf = new Map<number, string>()
    let oldIno: number | undefined
    let rolled = false
    const o = spyOn(fs, 'openSync').mockImplementation((p, flags, mode) => {
      if (!rolled && p === main) {
        rolled = true
        renameSync(main, `${main}.1`) // the old .1 is gone
        put(x.home, line(1, 3, ended('c')))
      }
      const fd = realOpen(p, flags, mode)
      pathOf.set(fd, String(p))
      return fd
    })
    // what ext4 does and APFS does not: the new current file gets the inode number the removed .1 had
    const f = spyOn(fs, 'fstatSync').mockImplementation(((fd: number, opts?: never) => {
      const st = realFstat(fd, opts) as fs.Stats
      const p = pathOf.get(fd)
      if (oldIno === undefined && p === `${main}.1`) oldIno = st.ino
      else if (rolled && p === main && oldIno !== undefined) Object.defineProperty(st, 'ino', { value: oldIno })
      return st
    }) as typeof fs.fstatSync)
    try {
      expect(threads(readWorkerEvents(x.home))).toEqual(['a', 'b', 'c'])
    } finally {
      o.mockRestore()
      f.mockRestore()
    }
    expect(rolled).toBe(true)
  })

  test('a link, an oversized file and a pipe are skipped and told once; the tick survives and the other file is read (R1-4)', () => {
    const x = setup()
    const elsewhere = join(x.home, 'elsewhere.jsonl')
    writeFileSync(elsewhere, line(1, 1, ended('via-link')))
    symlinkSync(elsewhere, join(x.home, FILE))
    let big = ''
    for (let seq = 1; big.length <= WORKER_EVENTS_READ_CAP; seq++) big += line(1, seq, ended('big'))
    writeFileSync(join(x.home, `${FILE}.1`), big)
    const reader = new WorkerEventsReader(x.home, (m, f) => x.warns.push([m, f]))
    expect(reader.read()).toEqual([])
    expect(reader.read()).toEqual([])
    expect(x.warns).toEqual([
      ['worker events file skipped', { file: `${FILE}.1`, why: `larger than ${WORKER_EVENTS_READ_CAP} bytes` }],
      ['worker events file skipped', { file: FILE, why: 'a link' }],
    ])
    // through the feed: never a throw, and the line behind the link is never handed on
    const feed = new WorkerEventsFeed({
      home: x.home,
      kvGet: () => JSON.stringify({ generation: 0, seq: 0 }),
      kvSet: () => {},
      onEvent: (e) => x.got.push(e),
      warn: () => {},
    })
    expect(() => feed.tick()).not.toThrow()
    expect(x.got).toEqual([])
    // a pipe where the log should be: skipped at once, never waited on
    rmSync(join(x.home, FILE))
    expect(Bun.spawnSync(['mkfifo', join(x.home, FILE)]).exitCode).toBe(0)
    rmSync(join(x.home, `${FILE}.1`))
    put(x.home, line(1, 1, ended('old-file')), `${FILE}.1`)
    expect(threads(reader.read())).toEqual(['old-file'])
    expect(x.warns.at(-1)).toEqual(['worker events file skipped', { file: FILE, why: 'not a regular file' }])
  })

  test('each read takes only the bytes appended since; a new or rewritten file is read whole (R1-5)', () => {
    const x = setup()
    const main = join(x.home, FILE)
    const firstLine = line(1, 1, ended('a'))
    put(x.home, firstLine + line(1, 2, ended('b')))
    const head = Buffer.byteLength(firstLine) // the first line is read again at each look, to tell the file is the same one
    const reader = new WorkerEventsReader(x.home)
    const readSync = spyOn(fs, 'readSync')
    const bytesRead = () => readSync.mock.results.reduce((n, r) => n + (r.value as number), 0)
    try {
      expect(threads(reader.read())).toEqual(['a', 'b'])
      const first = bytesRead()
      readSync.mockClear()
      const more = line(1, 3, ended('c'))
      put(x.home, more)
      expect(threads(reader.read())).toEqual(['a', 'b', 'c'])
      expect(bytesRead()).toBeLessThanOrEqual(Buffer.byteLength(more) + head) // the new line, and the first line compared
      expect(bytesRead()).toBeLessThan(first)
      readSync.mockClear()
      expect(reader.read()).toHaveLength(3)
      expect(bytesRead()).toBeLessThanOrEqual(head)
      // a roll: the current file is now .1 (the same inode, nothing read again), and the new file is read whole
      renameSync(main, `${main}.1`)
      put(x.home, line(1, 4, ended('d')))
      expect(threads(reader.read())).toEqual(['a', 'b', 'c', 'd'])
      // the file written over in place, as long as before: its start differs, so it is read again from its start
      rmSync(`${main}.1`)
      writeFileSync(main, line(2, 1, ended('e')))
      expect(threads(reader.read())).toEqual(['e'])
    } finally {
      readSync.mockRestore()
    }
  })

  test('a file rewritten in place whose first 64 bytes match (an inode reused) is read again from its start (fix check 4)', () => {
    const x = setup()
    const main = join(x.home, FILE)
    const a = line(1, 1, ended('a'))
    put(x.home, a)
    const reader = new WorkerEventsReader(x.home)
    expect(threads(reader.read())).toEqual(['a'])
    const b = line(1, 1, ended('b')) // as long as a, and alike for far more than 64 bytes: only the thread differs
    expect(b.length).toBe(a.length)
    expect(b.slice(0, 64)).toBe(a.slice(0, 64))
    writeFileSync(main, b + line(1, 2, ended('c')))
    expect(threads(reader.read())).toEqual(['b', 'c'])
  })
})

describe('a log read only in part is never taken for one that started over (fix check 3)', () => {
  for (const how of ['a link', 'not a regular file', 'too large'] as const)
    test(`the current file skipped (${how}) while .1 reads: .1 is not handed on again and the cursor stays`, () => {
      const x = setup()
      x.feed.tick()
      put(x.home, line(1, 1, ended('a')) + line(1, 2, ended('b')), `${FILE}.1`)
      put(x.home, line(2, 1, ended('c')))
      x.feed.tick()
      expect(threads(x.got as never)).toEqual(['a', 'b', 'c'])
      const main = join(x.home, FILE)
      rmSync(main)
      if (how === 'a link') symlinkSync(join(x.home, `${FILE}.1`), main)
      if (how === 'not a regular file') fs.mkdirSync(main)
      if (how === 'too large') writeFileSync(main, `${'x'.repeat(1023)}\n`.repeat(WORKER_EVENTS_READ_CAP / 1024 + 1))
      x.feed.tick()
      x.feed.tick()
      expect(threads(x.got as never)).toEqual(['a', 'b', 'c'])
      expect(JSON.parse(x.kv.get(WORKER_EVENTS_CURSOR_KEY) ?? '')).toEqual({ generation: 2, seq: 1 })
    })
})

describe('a warn that throws never reaches the router (fix check 5)', () => {
  test('kv failing, a file skipped and a dropped marker, all with a throwing warn: tick never throws, lines still go', () => {
    const broken = { get: true, set: true }
    const kv = flakyKv(broken)
    const x = setup(kv)
    const got: StoppedEvent[] = []
    const feed = new WorkerEventsFeed({
      home: x.home,
      kvGet: kv.get,
      kvSet: kv.set,
      onEvent: (e) => got.push(e),
      warn: () => {
        throw new Error('the log is gone too')
      },
    })
    expect(() => feed.tick()).not.toThrow() // kvGet fails: told (the warn throws)
    broken.get = false
    expect(() => feed.tick()).not.toThrow() // the cursor at the end; kvSet fails: told
    symlinkSync(join(x.home, 'nowhere'), join(x.home, `${FILE}.1`))
    put(x.home, line(1, 1, { kind: 'dropped', count: 2 }) + line(1, 2, ended('a')))
    expect(() => feed.tick()).not.toThrow() // a skipped link and a dropped marker: told
    expect(threads(got as never)).toEqual(['a'])
  })
})
