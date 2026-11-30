// worker-events.jsonl: the lifecycle's events as lines in the Talos home, for a process (the bridge) that is not the supervisor.
import { afterEach, describe, expect, it } from 'bun:test'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { type StoppedEvent, WorkerEventsFeed } from '../../src/router/worker-events-feed.ts'
import {
  type LoggedWorkerEvent,
  logWorkerEvents,
  readWorkerEvents,
  WORKER_EVENTS_READ_CAP,
} from '../../src/worker-lifecycle/index.ts'
import { cleanupHomes, live, setup } from './harness.ts'
import { discardTraces } from './trace.ts'

afterEach(cleanupHomes)
afterEach(discardTraces) // these scenarios have no golden trace

const FILE = 'worker-events.jsonl'
/** The wall clock the writer is given (ms): a first run's generation is this time. */
const NOW_MS = 5_000
const G0 = NOW_MS

/** A session that starts and exits with `code`, `n` times, the log filling as it goes. */
async function exits(x: ReturnType<typeof setup>, codes: number[]) {
  for (const code of codes) {
    await live(x)
    x.host().exit(code)
    await x.tick(3)
  }
}

/** The log is written asynchronously by its own loop: ending the lifecycle ends the stream, and the loop with it. */
async function finish(x: ReturnType<typeof setup>, done: Promise<void>) {
  await x.lifecycle.detach()
  await done
}

const start = (
  x: ReturnType<typeof setup>,
  o: { rollBytes?: number; audit?: Array<[string, unknown]>; now?: number; home?: string } = {},
) =>
  logWorkerEvents(x.lifecycle, {
    home: o.home ?? x.home,
    audit: (e, f) => o.audit?.push([e, f]),
    now: () => o.now ?? NOW_MS,
    ...(o.rollBytes ? { rollBytes: o.rollBytes } : {}),
  })

describe('the event log', () => {
  it('appends each event as one line with v, generation and seq, and reads it back', async () => {
    const x = setup()
    const done = start(x)
    await live(x)
    x.host().exit(3)
    await x.tick()
    await finish(x, done)
    const lines = readFileSync(join(x.home, FILE), 'utf8').split('\n')
    expect(lines.at(-1)).toBe('') // whole lines, each ended
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({
      v: 1,
      generation: G0,
      seq: 1,
      kind: 'exited',
      thread: 'trip',
      code: 3,
    })
    expect(readWorkerEvents(x.home)).toMatchObject([{ generation: G0, seq: 1, kind: 'exited', code: 3, asked: null }])
    const first: LoggedWorkerEvent | undefined = readWorkerEvents(x.home)[0]
    expect(first).not.toHaveProperty('v')
  })

  it('is written with mode 0600', async () => {
    const x = setup()
    const done = start(x)
    await exits(x, [1])
    await finish(x, done)
    expect(statSync(join(x.home, FILE)).mode & 0o777).toBe(0o600)
  })

  it('resumes after a point: only what came later, in order', async () => {
    const x = setup({ saved: () => true })
    const done = start(x)
    await exits(x, [1, 2, 3])
    await finish(x, done)
    expect(readWorkerEvents(x.home).map((e) => e.seq)).toEqual([1, 2, 3])
    expect(readWorkerEvents(x.home, { generation: G0, seq: 1 }).map((e) => e.seq)).toEqual([2, 3])
    expect(readWorkerEvents(x.home, { generation: G0, seq: 3 })).toEqual([])
  })

  it('a newer generation (the next supervisor run) is read whole, whatever seq the reader had', async () => {
    const x = setup()
    const first = start(x)
    await exits(x, [1, 2])
    await finish(x, first)
    // the next supervisor run on the same home: its generation is one higher, its seq starts again
    const y = setup({ shareHome: x.home })
    const second = logWorkerEvents(y.lifecycle, { home: x.home, audit: () => {}, now: () => NOW_MS })
    await exits(y, [7])
    await y.lifecycle.detach()
    await second
    const all = readWorkerEvents(x.home)
    expect(all.map((e) => [e.generation, e.seq])).toEqual([
      [G0, 1],
      [G0, 2],
      [G0 + 1, 1],
    ])
    expect(readWorkerEvents(x.home, { generation: G0, seq: 99 }).map((e) => [e.generation, e.seq])).toEqual([
      [G0 + 1, 1],
    ])
    expect(readWorkerEvents(x.home, { generation: G0 + 1, seq: 1 })).toEqual([])
  })

  it('rolls to .1 past the size, keeps only one old file, and reads across both in order', async () => {
    const x = setup({ saved: () => true })
    const done = start(x, { rollBytes: 500 }) // a line is about 230 bytes: two to a file
    await exits(x, [1, 2, 3, 4, 5, 6])
    await finish(x, done)
    const path = join(x.home, FILE)
    expect(existsSync(`${path}.1`)).toBe(true)
    expect(existsSync(`${path}.2`)).toBe(false)
    const seqs = readWorkerEvents(x.home).map((e) => e.seq)
    expect(seqs.length).toBeGreaterThanOrEqual(3)
    expect(seqs.length).toBeLessThan(6) // the oldest went with the roll that replaced .1
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b)) // .1 first, then the current file: still in order
    expect(seqs.at(-1)).toBe(6)
    expect(seqs.every((s, i) => i === 0 || s === (seqs[i - 1] ?? 0) + 1)).toBe(true) // nothing missing between old and new
  })

  it('skips a torn last line and an invalid one', async () => {
    const x = setup({ saved: () => true })
    const done = start(x)
    await exits(x, [1])
    await finish(x, done)
    const path = join(x.home, FILE)
    appendFileSync(path, '{"v":1,"generation":1,"seq":9,"kind":"nope"}\n') // whole, but not an event
    appendFileSync(path, 'not json at all\n')
    appendFileSync(
      path,
      '{"v":1,"generation":1,"seq":10,"kind":"turn_ended","at":"2026-11-10T12:00:00.000Z","thread":"trip","sessionId":null',
    ) // torn
    expect(readWorkerEvents(x.home).map((e) => e.seq)).toEqual([1])
  })

  it('a torn last line left by a crash or a full disk never swallows the next event', async () => {
    const x = setup({ saved: () => true })
    const path = join(x.home, FILE)
    writeFileSync(path, '{"v":1,"generation":1,"seq":9,"kind":"turn_en') // the last run's cut-off write
    const done = start(x)
    await exits(x, [1])
    appendFileSync(path, '{"v":1,"gener') // and one cut off in the middle of this run
    await exits(x, [2])
    await finish(x, done)
    expect(readWorkerEvents(x.home).map((e) => (e.kind === 'exited' ? e.code : e.kind))).toEqual([1, 2])
    expect(readFileSync(path, 'utf8')).not.toContain('\n\n') // a whole file gets no blank lines
  })

  it('a line that is complete but has not got its newline yet (the writer is mid-line) is not read yet', async () => {
    const x = setup({ saved: () => true })
    const done = start(x)
    await exits(x, [1])
    await finish(x, done)
    const line = JSON.stringify({ v: 1, generation: G0, seq: 2, kind: 'dropped', count: 2 })
    appendFileSync(join(x.home, FILE), line)
    expect(readWorkerEvents(x.home).map((e) => e.seq)).toEqual([1])
    appendFileSync(join(x.home, FILE), '\n')
    expect(readWorkerEvents(x.home).map((e) => e.seq)).toEqual([1, 2])
  })

  it('a write that fails is told once and dropped, and the lifecycle and other readers go on', async () => {
    const x = setup({ saved: () => true })
    mkdirSync(join(x.home, FILE)) // a folder where the log should be: every open fails
    const audit: Array<[string, unknown]> = []
    const done = start(x, { audit })
    const other = x.lifecycle.events()[Symbol.asyncIterator]()
    await exits(x, [1, 2])
    expect((await other.next()).value).toMatchObject({ kind: 'exited', code: 1 }) // not held up by the failed write
    expect((await other.next()).value).toMatchObject({ kind: 'exited', code: 2 })
    expect(x.m.state('trip')).toBe('parked') // the engine ran on
    await finish(x, done)
    expect(audit.filter(([e]) => e === 'worker_events_write_failed')).toHaveLength(1) // once, not once per event
  })

  it("a forged max-generation line does not become the next run's floor", async () => {
    const x = setup({ saved: () => true })
    writeFileSync(
      join(x.home, FILE),
      `${JSON.stringify({ v: 1, generation: Number.MAX_SAFE_INTEGER, seq: 1, kind: 'dropped', count: 1 })}\n`,
    )
    const done = start(x)
    await exits(x, [1])
    await finish(x, done)
    expect(readWorkerEvents(x.home).map((e) => [e.generation, e.seq])).toEqual([[G0, 1]])
  })

  it('at start, a linked log is never followed: the run gets a fresh, higher generation and starts (fix check 1)', async () => {
    const x = setup({ saved: () => true })
    const path = join(x.home, FILE)
    const HUGE = 8e15 // what reading through the link would build on
    const target = join(x.home, 'elsewhere.jsonl')
    const held = `${JSON.stringify({ v: 1, generation: HUGE, seq: 1, kind: 'dropped', count: 1 })}\n`
    writeFileSync(target, held)
    symlinkSync(target, path)
    const audit: Array<[string, unknown]> = []
    const before = Date.now()
    const done = logWorkerEvents(x.lifecycle, { home: x.home, audit: (e, f) => audit.push([e, f]) }) // the real clock
    await exits(x, [1]) // the link is still there: the write is refused (O_NOFOLLOW), told once, and the engine goes on
    expect(audit.map(([e]) => e)).toEqual(['worker_events_write_failed'])
    rmSync(path) // the link removed: the next line is written, with the generation chosen at start
    await exits(x, [2])
    await finish(x, done)
    expect(readFileSync(target, 'utf8')).toBe(held) // nothing went through the link
    const [e] = readWorkerEvents(x.home)
    expect(e?.generation).toBeGreaterThanOrEqual(before) // never 1, and above any generation a reader could hold
    expect(e?.generation).toBeLessThan(HUGE) // the linked file was not read
    expect(e).toMatchObject({ kind: 'exited', code: 2 })
  })

  it("a run that cannot read the last run's lines is still above the cursor a bridge holds: never hidden (fix check 2)", async () => {
    const x = setup({ saved: () => true })
    const first = start(x)
    await exits(x, [1, 2])
    await finish(x, first)
    // the bridge's feed has read both lines: its cursor is (G0, 2)
    const kv = new Map<string, string>()
    const got: StoppedEvent[] = []
    const feed = new WorkerEventsFeed({
      home: x.home,
      kvGet: (k) => kv.get(k),
      kvSet: (k, v) => void kv.set(k, v),
      onEvent: (e) => got.push(e),
      warn: () => {},
    })
    feed.tick()
    // the log grows past what a reader takes (junk appended): the next run reads nothing of it, and nor does the feed
    appendFileSync(join(x.home, FILE), `${'x'.repeat(1023)}\n`.repeat(Math.ceil(WORKER_EVENTS_READ_CAP / 1024) + 1))
    const y = setup({ shareHome: x.home, saved: () => true })
    const second = start(y, { home: x.home, now: NOW_MS + 1 }) // a moment later
    await exits(y, [7])
    await finish(y, second)
    feed.tick()
    expect(got.map((e) => (e.kind === 'exited' ? e.code : null))).toEqual([7])
    expect(readWorkerEvents(x.home).map((e) => [e.generation, e.seq])).toEqual([[NOW_MS + 1, 1]])
  })
})
