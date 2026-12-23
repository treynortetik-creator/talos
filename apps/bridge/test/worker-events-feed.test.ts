// The bridge's reader of worker-events.jsonl (router/worker-events-feed.ts): each new exited or turn_ended line handed to the stop
// watch once, from a cursor kept in kv. Lines are written here as the supervisor's event-log.ts writes them.
import { afterEach, describe, expect, test } from 'bun:test'
import { appendFileSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type StoppedEvent, WORKER_EVENTS_CURSOR_KEY, WorkerEventsFeed } from '../src/router/worker-events-feed.ts'
import { type LoggedWorkerEvent, WORKER_EVENTS_READ_CAP, WorkerEventsReader } from '../src/worker-lifecycle/index.ts'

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
})
