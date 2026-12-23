// worker-events.jsonl: the lifecycle's events as lines in the Talos home, for a process (the bridge) that is not the supervisor.
import { afterEach, describe, expect, it } from 'bun:test'
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type LoggedWorkerEvent, logWorkerEvents, readWorkerEvents } from '../../src/worker-lifecycle/index.ts'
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
})
