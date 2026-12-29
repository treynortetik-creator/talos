// The bridge's reader of worker-events.jsonl (router/worker-events-feed.ts): each new exited or turn_ended line handed to the stop
// watch once, from a cursor kept in kv. Lines are written here as the supervisor's event-log.ts writes them.
import { afterEach, describe, expect, test } from 'bun:test'
import { appendFileSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type StoppedEvent, WORKER_EVENTS_CURSOR_KEY, WorkerEventsFeed } from '../src/router/worker-events-feed.ts'
import { WORKER_EVENTS_READ_CAP, WorkerEventsReader } from '../src/worker-lifecycle/index.ts'

const FILE = 'worker-events.jsonl'
const tmps: string[] = []
afterEach(() => {
  for (const d of tmps.splice(0)) rmSync(d, { recursive: true, force: true })
})

const NOW = Date.parse('2031-03-10T12:00:00.000Z')
function setup() {
  const kv = new Map<string, string>()
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'wevents-')))
  tmps.push(home)
  const got: StoppedEvent[] = []
  const make = () =>
    new WorkerEventsFeed({
      home,
      kvGet: (k) => kv.get(k),
      kvSet: (k, v) => kv.set(k, v),
      onEvent: (e) => got.push(e),
      now: () => NOW,
      warn: () => {},
    })
  return { home, kv, got, feed: make(), make }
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
})

describe('a generation no supervisor could have written is ignored', () => {
  const MAX = Number.MAX_SAFE_INTEGER // 9007199254740991

  test('a forged max-generation line moves no cursor, and the real event after it is read and delivered', () => {
    const x = setup()
    const feed = x.feed
    feed.tick()
    put(x.home, line(NOW - 60_000, 1, ended('a')))
    feed.tick()
    put(x.home, line(MAX, 1, ended('forged')))
    feed.tick()
    put(x.home, line(NOW - 60_000, 2, ended('b')))
    feed.tick()
    expect(x.got.map((e) => e.thread)).toEqual(['a', 'b'])
    expect(JSON.parse(x.kv.get(WORKER_EVENTS_CURSOR_KEY) ?? '')).toEqual({ generation: NOW - 60_000, seq: 2 })
  })
})

describe('reading the log (worker-lifecycle/event-log.ts)', () => {
  test('ignores a link and an oversized log', () => {
    const x = setup()
    const elsewhere = join(x.home, 'elsewhere.jsonl')
    writeFileSync(elsewhere, line(1, 1, ended('via-link')))
    symlinkSync(elsewhere, join(x.home, FILE))
    let big = ''
    for (let seq = 1; big.length <= WORKER_EVENTS_READ_CAP; seq++) big += line(1, seq, ended('big'))
    writeFileSync(join(x.home, `${FILE}.1`), big)
    const reader = new WorkerEventsReader(x.home, () => {})
    expect(reader.read()).toEqual([])
  })
})
