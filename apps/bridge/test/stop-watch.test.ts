// When a thread session's agent stops, its thread gets ONE line saying why (router/stop-watch.ts), within about 10 s of the last
// write: the poll every 10 s, a re-check timer at the end of the quiet wait, and the worker engine's events at once. Fake clock
// throughout (the file's mtime is set from it); the error watch is the real one, so a refusal or an error is its card, never a line here.
import { afterEach, describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { WorkersFileT } from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import { type Episode, SessionErrorWatch } from '../src/router/session-error-watch.ts'
import { CUT_QUIET_MS, REPEAT_BUSY_N, REPEAT_N, STUCK_MS } from '../src/router/stop-reason.ts'
import { QUESTION_QUIET_MS, type StopLine, StopWatch, stopKey, stopToldKey } from '../src/router/stop-watch.ts'
import { stopLineText } from '../src/router/stop-wiring.ts'
import { transcriptPath } from '../src/router/worker-context.ts'
import type { WorkerEvent } from '../src/worker-lifecycle/index.ts'

const FIX = join(import.meta.dir, 'fixtures', 'transcripts')
const fixture = (name: string): string[] =>
  readFileSync(join(FIX, `${name}.jsonl`), 'utf8')
    .split('\n')
    .filter((l) => l !== '')
const SESSION = '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41'
const CWD = '/home/alex/project'
const POLL = 10_000

const tmps: string[] = []
afterEach(() => {
  for (const d of tmps.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'stopw-')))
  tmps.push(d)
  return d
}

type Entry = Record<string, unknown>
function setup(
  opts: {
    entry?: Entry
    told?: boolean
    /** When the needs-you notice last told this thread (ms on the fake clock). */
    needsYouAt?: () => number | undefined
    permission?: () => boolean
    seen?: Set<string>
    dedicated?: boolean
    postFails?: boolean
    unmarkThrows?: boolean
    warns?: string[]
    awakeClock?: boolean
  } = {},
) {
  const clock = fakeClock('2031-03-10T12:00:00.000Z')
  let suspendedMs = 0
  const claude = tmp()
  const path = transcriptPath(claude, CWD, SESSION)
  const seen = opts.seen ?? new Set<string>()
  let entry: Entry = { state: 'live', session_id: SESSION, cwd: CWD, tmux: 't-trip', ...opts.entry }
  const file = (): WorkersFileT =>
    ({
      v: 1,
      supervisor: { pid: 1, heartbeat_at: clock.iso(), workers_supported: true },
      threads: { trip: entry },
    }) as unknown as WorkersFileT
  const posts: { at: number; line: StopLine }[] = []
  const raised: { at: number; e: Episode }[] = []
  const dedicated = () => opts.dedicated !== false
  const common = {
    claudeDir: () => claude,
    sinceMs: 0,
    seen: (k: string) => seen.has(k),
    mark: (k: string) => void seen.add(k),
    ownerEndedSince: () => false,
  }
  const errors = new SessionErrorWatch({
    ...common,
    now: () => clock.now(),
    raise: async (e) => void raised.push({ at: clock.now(), e }),
  })
  const watch = new StopWatch({
    ...common,
    clock,
    monotonicNow: opts.awakeClock ? () => clock.now() - suspendedMs : undefined,
    file,
    dedicated,
    toldElsewhere: (_thread, since) => {
      const at = opts.needsYouAt?.()
      return opts.told === true || (at !== undefined && at >= since)
    },
    permissionPending: () => opts.permission?.() === true,
    errors,
    unmark: (k) => {
      if (opts.unmarkThrows) throw new RangeError('Cannot use a closed database')
      seen.delete(k)
    },
    warn: (m) => void opts.warns?.push(m),
    post: async (_thread, line) => {
      if (opts.postFails) throw new Error('SQLITE_FULL: database or disk is full')
      posts.push({ at: clock.now(), line })
    },
  })
  /** The transcript, last written at `at` (ms on the fake clock). */
  const put = (lines: string[], at = clock.now(), where = path) => {
    mkdirSync(dirname(where), { recursive: true })
    writeFileSync(where, `${lines.join('\n')}\n`)
    utimesSync(where, new Date(at), new Date(at))
  }
  /** The bridge's poll, as router.ts runs it: the error watch, then the stop watch. */
  const poll = () => {
    errors.tick(file(), dedicated)
    watch.tick(file())
  }
  /** Polls every 10 s from now (the first at once) for `ms`, letting timers fire in between. */
  const run = (ms: number) => {
    const end = clock.now() + ms
    while (clock.now() <= end) {
      poll()
      clock.advance(Math.min(POLL, end - clock.now() + 1))
    }
  }
  return {
    clock,
    claude,
    path,
    seen,
    posts,
    raised,
    watch,
    errors,
    put,
    poll,
    run,
    suspend: (ms: number) => {
      suspendedMs += ms
      clock.jump(ms)
    },
    setEntry: (e: Entry) => {
      entry = { ...entry, ...e }
    },
  }
}

const CASES: { name: string; fixture: string; want: Partial<StopLine>; age?: number }[] = [
  {
    name: 'an open AskUserQuestion',
    fixture: 'open-ask-question',
    want: { kind: 'question', how: 'ask' },
    age: QUESTION_QUIET_MS,
  },
  {
    name: 'a trailing question',
    fixture: 'trailing-question',
    want: { kind: 'question', how: 'text' },
    age: QUESTION_QUIET_MS,
  },
  { name: 'a repeated tool call', fixture: 'repeated-tool-call', want: { kind: 'stuck', how: 'repeat' } },
  { name: 'a turn cut mid-way', fixture: 'turn-cut', want: { kind: 'stuck', how: 'cut' }, age: CUT_QUIET_MS },
]
/** The first poll lands this long after the last write: before the quiet wait ends, right at it, after it, and just before the next. */
const PHASES = [0, 200, 2_900, 3_100, 7_900, 9_900]

describe('within about 10 s of the last write, once', () => {
  for (const c of CASES)
    for (const phase of PHASES)
      test(`${c.name}, first poll ${phase} ms after the write`, () => {
        const s = setup()
        const wrote = s.clock.now() - (c.age ?? 0) // a cut waits CUT_QUIET_MS: the file is that old already
        s.put(fixture(c.fixture), wrote)
        s.clock.advance(phase)
        s.run(120_000)
        expect(s.posts).toHaveLength(1)
        expect(s.posts[0]?.line).toMatchObject(c.want)
        expect((s.posts[0]?.at ?? Number.POSITIVE_INFINITY) - (wrote + (c.age ?? 0))).toBeLessThanOrEqual(POLL)
        expect(s.raised).toHaveLength(0)
      })

  test('a step with no result: told within 10 s of the stuck window ending, once', () => {
    const s = setup({ entry: { state: 'busy' } })
    const wrote = s.clock.now()
    s.put(fixture('tool-no-result'), wrote)
    s.run(STUCK_MS - 1_000)
    expect(s.posts).toHaveLength(0)
    s.run(60_000)
    expect(s.posts).toHaveLength(1)
    expect(s.posts[0]?.line).toMatchObject({ kind: 'stuck', how: 'tool' })
    expect((s.posts[0]?.at ?? 0) - (wrote + STUCK_MS)).toBeLessThanOrEqual(POLL)
  })

  test('a normal end: nothing, ever', () => {
    const s = setup()
    s.put(fixture('normal-end'))
    s.run(STUCK_MS * 2)
    expect(s.posts).toHaveLength(0)
    expect(s.raised).toHaveLength(0)
  })

  test('a refusal and an error: the error watch card, within 10 s, and no line from this watch', () => {
    for (const name of ['refusal', 'real-run-overloaded']) {
      const s = setup()
      const wrote = s.clock.now()
      s.put(fixture(name), wrote)
      s.clock.advance(500) // a poll just after the write: the error watch's 8 s wait has not passed
      s.run(60_000)
      expect(s.raised).toHaveLength(1)
      expect((s.raised[0]?.at ?? Number.POSITIVE_INFINITY) - wrote).toBeLessThanOrEqual(POLL)
      expect(s.posts).toHaveLength(0)
    }
  })

  test('red proof of the timer: without it, a poll just after the write leaves the line to the next poll (more than the quiet wait later)', () => {
    const s = setup()
    const wrote = s.clock.now()
    s.put(fixture('trailing-question'), wrote)
    s.clock.advance(200)
    s.poll()
    expect(s.posts).toHaveLength(0)
    expect(s.clock.pending).toBe(1) // the re-check timer
    s.clock.advance(QUESTION_QUIET_MS)
    expect(s.posts).toHaveLength(1)
    expect((s.posts[0]?.at ?? 0) - wrote).toBeLessThan(QUESTION_QUIET_MS + 500)
  })
})

describe('once per stop', () => {
  test('a restart (a new watch, the same store) does not tell it again; the key is the session and the last record', () => {
    const seen = new Set<string>()
    const a = setup({ seen })
    a.put(fixture('trailing-question'), a.clock.now() - QUESTION_QUIET_MS - 1_000)
    a.poll()
    expect(a.posts).toHaveLength(1)
    const last = fixture('trailing-question')
      .map((l) => JSON.parse(l) as { type: string; uuid?: string })
      .findLast((r) => r.type === 'assistant')
    expect(seen.has(stopKey(SESSION, last?.uuid as string))).toBe(true)
    const b = setup({ seen })
    b.put(fixture('trailing-question'), b.clock.now() - QUESTION_QUIET_MS - 1_000)
    b.run(60_000)
    expect(b.posts).toHaveLength(0)
  })

  test('red proof: a forgotten key tells it again', () => {
    const s = setup()
    s.put(fixture('trailing-question'), s.clock.now() - QUESTION_QUIET_MS - 1_000)
    s.poll()
    s.seen.clear()
    s.put(fixture('trailing-question'), s.clock.now() - QUESTION_QUIET_MS - 1_000) // the same stop, the file touched (a cache miss)
    s.poll()
    expect(s.posts).toHaveLength(2)
  })

  /** The repeat sample grown to `n` identical call-and-result pairs (each with its own uuids and ids). */
  const grown = (n: number) => {
    const lines = fixture('repeated-tool-call')
    const [call, result] = lines.slice(-2).map((l) => JSON.parse(l) as Record<string, unknown>)
    const extra: string[] = []
    for (let i = REPEAT_N; i < n; i++) {
      const c = structuredClone(call) as Record<string, unknown>
      const r = structuredClone(result) as Record<string, unknown>
      c.uuid = `00000000-0000-4000-8000-9000000000${String(i).padStart(2, '0')}`
      r.uuid = `00000000-0000-4000-8000-9100000000${String(i).padStart(2, '0')}`
      const id = `toolu_more_${i}`
      ;((c.message as { content: Record<string, unknown>[] }).content[0] as Record<string, unknown>).id = id
      ;((r.message as { content: Record<string, unknown>[] }).content[0] as Record<string, unknown>).tool_use_id = id
      extra.push(JSON.stringify(c), JSON.stringify(r))
    }
    return [...lines, ...extra]
  }
  test(`while busy a repeat waits for ${REPEAT_BUSY_N}, then is told once however long it keeps going (keyed by its first call)`, () => {
    const s = setup({ entry: { state: 'busy' } })
    s.put(grown(REPEAT_N), s.clock.now() - 10_000)
    s.run(30_000)
    expect(s.posts).toHaveLength(0) // REPEAT_N is enough only when the session does not read busy
    s.put(grown(REPEAT_BUSY_N), s.clock.now() - 5_000)
    s.run(30_000)
    expect(s.posts).toHaveLength(1)
    s.put(grown(REPEAT_BUSY_N + 4), s.clock.now() - 5_000)
    s.run(30_000)
    expect(s.posts).toHaveLength(1)
  })

  test('the stop line records that this thread was told (the quiet notice reads it)', () => {
    const s = setup()
    s.put(fixture('turn-cut'), s.clock.now() - CUT_QUIET_MS - 1_000)
    s.poll()
    expect(s.seen.has(stopToldKey('trip'))).toBe(true)
  })
})

describe('a stop line that was not posted', () => {
  test('the thread is not recorded as told, so the quiet notice can still speak; the line itself is not tried again', async () => {
    const s = setup({ postFails: true })
    s.put(fixture('turn-cut'), s.clock.now() - CUT_QUIET_MS - 1_000)
    s.poll()
    await Promise.resolve()
    await Promise.resolve()
    expect(s.seen.has(stopToldKey('trip'))).toBe(false)
    expect([...s.seen].some((k) => k.startsWith(`stop_reason:${SESSION}:`))).toBe(true)
  })
})

describe('a stop line that failed after the store closed', () => {
  test('the failed post is still logged and nothing throws out of the detached catch', async () => {
    const warns: string[] = []
    const s = setup({ postFails: true, unmarkThrows: true, warns })
    s.put(fixture('turn-cut'), s.clock.now() - CUT_QUIET_MS - 1_000)
    s.poll()
    for (let i = 0; i < 5; i++) await Promise.resolve()
    expect(warns).toEqual(['stop line not posted'])
  })
})

describe('no doubles with the other paths', () => {
  test('an open question the phone already shows (or the needs-you notice told): remembered, never posted', () => {
    const s = setup({ told: true })
    s.put(fixture('open-ask-question'), s.clock.now() - 60_000)
    s.run(60_000)
    expect(s.posts).toHaveLength(0)
    expect([...s.seen].some((k) => k.startsWith('stop_reason:'))).toBe(true)
  })
  test('a prompt or a dialog the supervisor reports: not posted', () => {
    for (const over of [
      { needs_you: { kind: 'permission', since: '2031-03-10T12:00:00.000Z' } },
      { dialog: { kind: 'trust' } },
    ]) {
      const s = setup({ entry: over })
      s.put(fixture('tool-no-result'), s.clock.now() - STUCK_MS * 2)
      s.run(60_000)
      expect(s.posts).toHaveLength(0)
    }
  })
  test('a cut reply while the session still reads busy waits for the turn to end', () => {
    const s = setup({ entry: { state: 'busy' } })
    s.put(fixture('turn-cut'), s.clock.now() - CUT_QUIET_MS - 1_000)
    s.run(30_000)
    expect(s.posts).toHaveLength(0)
    s.setEntry({ state: 'live' })
    s.run(10_000)
    expect(s.posts).toHaveLength(1)
  })
  test('a session that is starting, parked or not dedicated: nothing', () => {
    for (const opts of [{ entry: { state: 'starting' } }, { entry: { state: 'parked' } }, { dedicated: false }]) {
      const s = setup(opts)
      s.put(fixture('trailing-question'), s.clock.now() - 60_000)
      s.run(30_000)
      expect(s.posts).toHaveLength(0)
    }
  })
})

describe('a step held by a prompt, or a bridge asleep, is not stuck', () => {
  const MIN = 60_000
  test('slow polls while awake still count toward a stuck step', () => {
    const s = setup({ entry: { state: 'busy' }, awakeClock: true })
    s.put(fixture('tool-no-result'))
    for (let elapsed = 0; elapsed <= STUCK_MS + MIN; elapsed += 45_000) {
      s.poll()
      s.clock.advance(45_000)
    }
    expect(s.posts.map((p) => p.line)).toEqual([expect.objectContaining({ kind: 'stuck', how: 'tool' })])
  })

  test('suspend resets the awake window even if a recheck fires before the next poll', () => {
    const s = setup({ entry: { state: 'busy' }, awakeClock: true })
    s.put(fixture('tool-no-result'))
    s.run(MIN)
    s.suspend(2 * 60 * MIN)
    expect(s.posts).toHaveLength(0)
    expect(s.watch.awakeFrom()).toBe(s.clock.now())
    s.run(STUCK_MS - MIN)
    expect(s.posts).toHaveLength(0)
    s.run(2 * MIN)
    expect(s.posts).toHaveLength(1)
  })

  test('a permission card pending: nothing while it waits; the window starts again when it is answered', () => {
    let pending = true
    const s = setup({ entry: { state: 'busy' }, permission: () => pending })
    s.put(fixture('tool-no-result'))
    s.run(45 * MIN) // longer than the stuck window, all of it held
    expect(s.posts).toHaveLength(0)
    pending = false
    const freed = s.clock.now()
    s.run(STUCK_MS - MIN)
    expect(s.posts).toHaveLength(0)
    s.run(2 * MIN)
    expect(s.posts).toHaveLength(1)
    expect((s.posts[0]?.at ?? 0) - freed).toBeGreaterThanOrEqual(STUCK_MS)
  })
  test('red proof: without the hold, the same step is told inside the 45 minutes', () => {
    const s = setup({ entry: { state: 'busy' } })
    s.put(fixture('tool-no-result'))
    s.run(45 * MIN)
    expect(s.posts).toHaveLength(1)
  })
  test('a prompt on the pane (needs_you) holds it the same way, and is not remembered as told', () => {
    const s = setup({ entry: { state: 'busy', needs_you: { kind: 'permission', since: '2031-03-10T12:00:00.000Z' } } })
    s.put(fixture('tool-no-result'))
    s.run(45 * MIN)
    expect(s.posts).toHaveLength(0)
    expect([...s.seen].some((k) => k.startsWith('stop_reason:'))).toBe(false)
  })
  test('a gap in the polls (asleep) starts the window again: a long sleep is not a stuck step', () => {
    const s = setup({ entry: { state: 'busy' } })
    s.put(fixture('tool-no-result'))
    s.run(MIN)
    s.clock.set(s.clock.now() + 3 * 60 * MIN) // the machine slept three hours: no poll, no timer
    s.run(STUCK_MS - 2 * MIN)
    expect(s.posts).toHaveLength(0)
    s.run(3 * MIN)
    expect(s.posts).toHaveLength(1)
  })
  test('a step pending across a 2 hour sleep (no records, no polls) is not stuck until 30 minutes of AWAKE quiet after the wake', () => {
    const s = setup({ entry: { state: 'busy' } })
    s.put(fixture('tool-no-result'))
    s.run(10 * MIN) // awake, step pending
    s.clock.set(s.clock.now() + 2 * 60 * MIN) // asleep for two hours: no poll, no timer
    s.run(STUCK_MS - MIN) // awake again: 29 minutes
    expect(s.posts).toHaveLength(0)
    s.run(2 * MIN) // past 30 awake minutes
    expect(s.posts).toHaveLength(1)
    expect(s.posts[0]?.line).toMatchObject({ kind: 'stuck', how: 'tool', windowMs: STUCK_MS })
  })
  test('red proof: polls with no gap over the same wall time do tell it', () => {
    const s = setup({ entry: { state: 'busy' } })
    s.put(fixture('tool-no-result'))
    s.run(STUCK_MS + MIN)
    expect(s.posts).toHaveLength(1)
  })
  test('a needs-you notice since the step began suppresses its stuck line for good (no expiry); one from before does not', () => {
    const wrote = Date.parse('2031-03-10T12:00:00.000Z')
    const after = setup({ entry: { state: 'busy' }, needsYouAt: () => wrote + 15 * MIN })
    after.put(fixture('tool-no-result'), wrote)
    after.run(3 * STUCK_MS)
    expect(after.posts).toHaveLength(0)
    // the record's own time is the step's start (2026-01-01 in the sample): a notice before it says nothing about this step
    const before = setup({ entry: { state: 'busy' }, needsYouAt: () => Date.parse('2025-12-31T23:00:00.000Z') })
    before.put(fixture('tool-no-result'), wrote)
    before.run(STUCK_MS + MIN)
    expect(before.posts).toHaveLength(1)
  })
})

describe('the worker engine port: onWorkerStopped', () => {
  type TurnEnded = Extract<WorkerEvent, { kind: 'turn_ended' }>
  const ended = (over: Partial<TurnEnded> = {}): TurnEnded => ({
    kind: 'turn_ended',
    at: '2031-03-10T12:00:00.000Z',
    thread: 'trip',
    sessionId: SESSION,
    transcriptPath: null,
    ...over,
  })
  const exited = (over: Partial<Extract<WorkerEvent, { kind: 'exited' }>> = {}): WorkerEvent => ({
    kind: 'exited',
    at: '2031-03-10T12:00:00.000Z',
    thread: 'trip',
    sessionId: SESSION,
    pid: 4242,
    code: 1,
    signal: null,
    hostLost: false,
    asked: null,
    transcriptPath: null,
    ...over,
  })

  test('an ended turn keeps its outcome even when the next turn has asked a question', () => {
    const s = setup()
    const event = ended()
    const next = fixture('trailing-question').map((line) =>
      JSON.stringify({ ...JSON.parse(line), timestamp: '2031-03-10T12:00:01.000Z' }),
    )
    s.put([...fixture('normal-end'), ...next])

    expect(s.watch.reasonNow('trip', event)).toEqual({ kind: 'none' })
    s.setEntry({ last_turn_at: event.at })
    expect(s.watch.reasonNow('trip')).toEqual({ kind: 'none' })
  })

  test('reads farther back when a later turn fills the first transcript window', () => {
    const s = setup()
    const event = ended()
    const later = JSON.stringify({
      type: 'user',
      timestamp: '2031-03-10T12:00:01.000Z',
      uuid: 'later',
      message: { content: 'a'.repeat(1024 * 1024) },
    })
    s.put([...fixture('trailing-question'), later])

    expect(s.watch.reasonNow('trip', event)).toMatchObject({ kind: 'question', how: 'text' })
  })

  describe("an event's transcriptPath is used only inside the Claude projects folder", () => {
    const OTHER = 'another-project'
    /** The session's own transcript ends in a tool step with no result; the file the event names ends in a question. */
    const run = (where: (s: ReturnType<typeof setup>) => string) => {
      const warns: string[] = []
      const s = setup({ entry: { state: 'busy' }, warns })
      s.put(fixture('turn-cut'))
      const named = where(s)
      s.watch.onWorkerStopped(ended({ transcriptPath: named }))
      const reason = s.watch.reasonNow('trip', ended({ transcriptPath: named }) as never)
      return { s, warns, reason }
    }
    const ignored = 'worker event transcript path ignored'

    test('inside: read, no warn', () => {
      const x = run((s) => {
        const p = join(s.claude, 'projects', OTHER, `${SESSION}.jsonl`)
        s.put(fixture('trailing-question'), s.clock.now() - QUESTION_QUIET_MS - 1_000, p)
        return p
      })
      expect(x.s.posts[0]?.line).toMatchObject({ kind: 'question', how: 'text' })
      expect(x.reason).toMatchObject({ kind: 'question' })
      expect(x.warns).toEqual([])
    })

    test('outside: ignored with a warn, the session own transcript is read instead', () => {
      const x = run((s) => {
        const p = join(tmp(), `${SESSION}.jsonl`)
        s.put(fixture('trailing-question'), s.clock.now() - QUESTION_QUIET_MS - 1_000, p)
        return p
      })
      expect(x.s.posts.filter((p) => p.line.kind === 'question')).toEqual([])
      expect(x.reason?.kind).not.toBe('question')
      expect(x.warns).toContain(ignored)
    })

    test('a link inside the folder that points out: ignored with a warn', () => {
      const x = run((s) => {
        const out = join(tmp(), `${SESSION}.jsonl`)
        s.put(fixture('trailing-question'), s.clock.now(), out)
        const link = join(s.claude, 'projects', OTHER, `${SESSION}.jsonl`)
        mkdirSync(dirname(link), { recursive: true })
        symlinkSync(out, link)
        return link
      })
      expect(x.s.posts.filter((p) => p.line.kind === 'question')).toEqual([])
      expect(x.reason?.kind).not.toBe('question')
      expect(x.warns).toContain(ignored)
    })
  })

  test('turn_ended: the question is told once the transcript has been still for the question wait, even while workers.json still reads busy', () => {
    const s = setup({ entry: { state: 'busy' } })
    s.put(fixture('trailing-question'), s.clock.now() - QUESTION_QUIET_MS - 1_000)
    s.watch.onWorkerStopped(ended())
    expect(s.posts).toHaveLength(1)
    expect(s.posts[0]?.at).toBe(s.clock.now())
    s.run(60_000) // the poll after it: the key stops a double
    expect(s.posts).toHaveLength(1)
  })
  test('turn_ended: a refusal is the error watch card, at once', () => {
    const s = setup({ entry: { state: 'busy' } })
    s.put(fixture('refusal'))
    s.watch.onWorkerStopped(ended())
    expect(s.raised).toHaveLength(1)
    s.run(60_000)
    expect(s.raised).toHaveLength(1)
    expect(s.posts).toHaveLength(0)
  })
  test('exited, nobody asked, mid-step: the "ended in the middle of a step" line at once', () => {
    const s = setup({ entry: { state: 'failed' } })
    s.put(fixture('tool-no-result'))
    s.watch.onWorkerStopped(exited())
    expect(s.posts).toHaveLength(1)
    expect(s.posts[0]?.line).toMatchObject({ kind: 'stuck', how: 'tool', exited: true })
    expect(stopLineText('Trip', s.posts[0]?.line as StopLine)).toContain('ended in the middle of a step')
  })
  test('exited because the owner, a cap or the idle clock asked: no stuck or error line, remembered so the poll is silent too', () => {
    for (const asked of ['owner', 'cap', 'idle'] as const) {
      const s = setup()
      s.put(fixture('tool-no-result'))
      s.watch.onWorkerStopped(exited({ asked }))
      s.put(fixture('tool-no-result'), s.clock.now() - STUCK_MS * 2)
      s.run(60_000)
      expect(s.posts).toHaveLength(0)
      const e = setup()
      e.put(fixture('real-run-overloaded'))
      e.watch.onWorkerStopped(exited({ asked }))
      e.run(60_000)
      expect(e.raised).toHaveLength(0)
    }
  })
  test('exited because a cap asked, after a refusal: the refusal is still told', () => {
    const s = setup()
    s.put(fixture('refusal'))
    s.watch.onWorkerStopped(exited({ asked: 'cap' }))
    expect(s.raised).toHaveLength(1)
    expect(s.raised[0]?.e.found.kind).toBe('refusal')
  })
  test('exited because a cap asked, with a question pending: the question is still told', () => {
    const s = setup()
    s.put(fixture('open-ask-question'))
    s.watch.onWorkerStopped(exited({ asked: 'cap' }))
    expect(s.posts.map((p) => p.line.kind)).toEqual(['question'])
  })
  test('the transcript path from the event is used; null is resolved from the session id', () => {
    const s = setup()
    const elsewhere = join(s.claude, 'projects', 'moved-folder', `${SESSION}.jsonl`)
    s.put(fixture('trailing-question'), s.clock.now() - QUESTION_QUIET_MS - 1_000, elsewhere)
    s.watch.onWorkerStopped(ended({ transcriptPath: elsewhere }))
    expect(s.posts).toHaveLength(1)
    const t = setup()
    t.put(
      fixture('trailing-question'),
      t.clock.now() - QUESTION_QUIET_MS - 1_000,
      join(t.claude, 'projects', 'other-folder', `${SESSION}.jsonl`),
    )
    t.watch.onWorkerStopped(ended({ transcriptPath: null }))
    expect(t.posts).toHaveLength(1)
  })
  test('a late turn_ended (the bridge was down, or a replay) while the session runs a newer turn posts nothing (R1-3)', () => {
    const s = setup({ entry: { state: 'busy' } })
    s.clock.advance(5 * 60_000)
    s.put(fixture('turn-cut')) // the turn running now, written just now: read as a whole turn it looks cut off
    s.watch.onWorkerStopped(ended()) // its `at` is five minutes ago
    s.watch.onWorkerStopped(exited())
    expect(s.posts).toHaveLength(0)
    s.run(30_000) // the poll: busy, so a cut reply is not news yet
    expect(s.posts).toHaveLength(0)
  })
  test('an event older than workers.json says (a later turn started or ended), or with no time, posts nothing (R1-3)', () => {
    for (const entry of [
      { state: 'busy', turn_started_at: '2031-03-10T12:00:05.000Z' },
      { state: 'live', last_turn_at: '2031-03-10T12:00:05.000Z' },
    ]) {
      const s = setup({ entry })
      s.put(fixture('trailing-question'))
      s.watch.onWorkerStopped(ended())
      expect(s.posts).toHaveLength(0)
    }
    const n = setup()
    n.put(fixture('trailing-question'))
    n.watch.onWorkerStopped(ended({ at: 'not a time' }))
    expect(n.posts).toHaveLength(0)
  })
  test('a late event does not ask the error watch either: a running turn is not judged by it (R1-3)', () => {
    const s = setup({ entry: { state: 'busy' } })
    s.clock.advance(5 * 60_000)
    s.put(fixture('refusal'))
    s.watch.onWorkerStopped(ended())
    expect(s.raised).toHaveLength(0)
  })
  test('a normal end, an unknown thread or no session: nothing, and never a throw', () => {
    const s = setup()
    s.put(fixture('normal-end'))
    s.watch.onWorkerStopped(ended())
    s.watch.onWorkerStopped(ended({ thread: 'nope' }))
    s.watch.onWorkerStopped(exited({ thread: 'nope' }))
    const n = setup({ entry: { session_id: null } })
    n.watch.onWorkerStopped(ended({ sessionId: null }))
    expect([...s.posts, ...n.posts]).toHaveLength(0)
  })
})

describe('off', () => {
  test('close() stops the re-check timer: nothing is posted after it', () => {
    const s = setup()
    s.put(fixture('trailing-question'))
    s.poll()
    expect(s.clock.pending).toBeGreaterThan(0)
    s.watch.close()
    expect(s.clock.pending).toBe(0)
    s.clock.advance(30_000)
    expect(s.posts).toHaveLength(0)
  })
})

describe('the words', () => {
  test('one plain line each, naming the thread, nothing from the transcript', () => {
    const lines: StopLine[] = [
      { kind: 'question', how: 'ask', uuid: 'u', at: 0 },
      { kind: 'question', how: 'text', uuid: 'u', at: 0 },
      { kind: 'stuck', how: 'repeat', uuid: 'u', at: 0, count: 12 },
      { kind: 'stuck', how: 'tool', uuid: 'u', at: 0 },
      { kind: 'stuck', how: 'tool', uuid: 'u', at: 0, exited: true },
      { kind: 'stuck', how: 'cut', uuid: 'u', at: 0 },
    ]
    const texts = lines.map((l) => stopLineText('Trip', l))
    for (const t of texts) {
      expect(t.startsWith('Trip')).toBe(true)
      expect(t).not.toContain('\n')
    }
    expect(new Set(texts).size).toBe(texts.length)
  })
})

describe('a loop whose output is large', () => {
  /** The sample's prompt, then `n` identical calls, each pair (call and result) a little over `bytes` long. */
  const bigLoop = (n: number, bytes: number): string[] => {
    const rs = fixture('repeated-tool-call').map((l) => JSON.parse(l))
    const isResult = (r: { type: string; message?: { content: unknown } }) =>
      r.type === 'user' && Array.isArray(r.message?.content)
    const head = rs.filter((r) => r.type !== 'assistant' && !isResult(r)).map((r) => JSON.stringify(r))
    const call = rs.find((r) => r.type === 'assistant')
    const result = rs.find(isResult)
    const output = 'x'.repeat(bytes)
    const pairs = Array.from({ length: n }, (_, i) => {
      const c = structuredClone(call)
      c.uuid = `call-${i}`
      c.message.content[0].id = `toolu_big_${i}`
      const r = structuredClone(result)
      r.uuid = `result-${i}`
      r.message.content[0].tool_use_id = `toolu_big_${i}`
      r.message.content[0].content = output
      r.toolUseResult = undefined
      return [JSON.stringify(c), JSON.stringify(r)]
    })
    return [...head, ...pairs.flat()]
  }
  /** The loop as it stood after each of `counts` calls, each seen by a poll once the file was quiet. */
  const grow = (s: ReturnType<typeof setup>, counts: number[], bytes: number) => {
    for (const n of counts) {
      s.put(bigLoop(n, bytes))
      s.clock.advance(POLL)
      s.poll()
    }
  }
  const upTo = (from: number, to: number, step = 1) =>
    Array.from({ length: Math.floor((to - from) / step) + 1 }, (_, i) => from + i * step)

  test('one line, however far the loop runs past the first read of the file', () => {
    const s = setup({ entry: { state: 'busy' } })
    grow(s, upTo(REPEAT_BUSY_N, REPEAT_BUSY_N + 16), 40_000)
    expect(s.posts.map((p) => p.line)).toMatchObject([{ how: 'repeat', uuid: 'call-0' }])
  })
  for (const busy of [true, false])
    test(`results so big that the run does not fit the first read are still told (busy ${busy})`, () => {
      const s = setup({ entry: { state: busy ? 'busy' : 'live' } })
      const n = busy ? REPEAT_BUSY_N : REPEAT_N
      grow(s, [n, n + 1, n + 2], 120_000)
      expect(s.posts.map((p) => p.line)).toMatchObject([{ how: 'repeat', uuid: 'call-0', count: n }])
    })
  test(
    'one line even when the run outgrows the longest read',
    () => {
      const s = setup({ entry: { state: 'busy' } })
      grow(s, upTo(24, 48, 4), 1_000_000)
      expect(s.posts.map((p) => p.line)).toMatchObject([{ how: 'repeat', uuid: 'call-0' }])
    },
    t(30_000),
  )
})

describe('review fixes: only a pane that is working can be waiting on a reply', () => {
  const prompt = JSON.stringify({
    type: 'user',
    uuid: '00000000-0000-4000-8000-0000000000f1',
    isSidechain: false,
    timestamp: '2031-03-10T11:00:00.000Z',
    message: { role: 'user', content: 'And the other file?' },
  })
  const unanswered = () => [...fixture('normal-end'), prompt]
  const exited = (): WorkerEvent => ({
    kind: 'exited',
    at: '2031-03-10T12:00:00.000Z',
    thread: 'trip',
    sessionId: SESSION,
    pid: 4242,
    code: 1,
    signal: null,
    hostLost: false,
    asked: null,
    transcriptPath: null,
  })

  test('a session that is live and idle (resumed after its exit event was dropped) with an unanswered tail says nothing', () => {
    const s = setup({ entry: { state: 'live' } })
    s.put(unanswered(), s.clock.now() - STUCK_MS - 60_000)
    s.run(60_000)
    expect(s.posts).toHaveLength(0)
  })
  test('the same tail while the pane is busy (a hung request keeps the spinner going) is told, once', () => {
    const s = setup({ entry: { state: 'busy' } })
    s.put(unanswered(), s.clock.now() - STUCK_MS - 60_000)
    s.run(60_000)
    expect(s.posts).toHaveLength(1)
    expect(s.posts[0]?.line).toMatchObject({ kind: 'stuck', how: 'no_reply_prompt' })
  })
  test('a reply that hangs part-written while the pane is busy is told after STUCK_MS, as a step that never went on', () => {
    const s = setup({ entry: { state: 'busy' } })
    s.put(fixture('turn-cut'), s.clock.now() - CUT_QUIET_MS - 1_000)
    s.run(60_000)
    expect(s.posts).toHaveLength(0)
    s.put(fixture('turn-cut'), s.clock.now() - STUCK_MS - 1_000)
    s.run(60_000)
    expect(s.posts).toHaveLength(1)
    expect(s.posts[0]?.line).toMatchObject({ kind: 'stuck', how: 'no_reply_stream' })
  })
  test('an exit (the session is gone) with an unanswered tail is told at once, whatever the state', () => {
    const s = setup({ entry: { state: 'live' } })
    s.put(unanswered(), s.clock.now() - 60_000)
    s.watch.onWorkerStopped(exited())
    expect(s.posts).toHaveLength(1)
  })
})

describe('a transcript that moves', () => {
  test('the poll finds a thread question after its discovered transcript moves', () => {
    const s = setup()
    const old = join(s.claude, 'projects', 'old-project', `${SESSION}.jsonl`)
    s.put(fixture('normal-end'), s.clock.now() - POLL, old)
    s.poll()
    expect(s.posts).toHaveLength(0)
    rmSync(old)
    const current = join(s.claude, 'projects', 'renamed-project', `${SESSION}.jsonl`)
    const question = fixture('trailing-question').map((line) =>
      JSON.stringify({ ...JSON.parse(line), sessionId: SESSION, timestamp: s.clock.iso() }),
    )
    s.put(question, s.clock.now(), current)
    s.run(120_000)
    expect(s.posts.map((p) => p.line.kind)).toEqual(['question'])
  })
})

describe('an event that predates the current run', () => {
  test('an exit with no session ID cannot report the replacement session as exited', () => {
    const s = setup()
    const time = new Date(s.clock.now() - POLL).toISOString()
    s.put(
      fixture('tool-no-result').map((line) =>
        JSON.stringify({ ...JSON.parse(line), sessionId: SESSION, timestamp: time }),
      ),
      Date.parse(time),
    )
    const at = s.clock.iso()
    s.clock.advance(POLL)
    s.setEntry({ state: 'live', started_at: s.clock.iso() })
    s.watch.onWorkerStopped({
      kind: 'exited',
      thread: 'trip',
      at,
      sessionId: null,
      transcriptPath: null,
      pid: 42,
      code: 1,
      signal: null,
      hostLost: false,
      asked: null,
    })
    expect(s.posts.map((p) => p.line)).toEqual([])
  })
})

/** The question line waits for a still transcript (2 minutes), and stays silent when another agent's turn already asked the owner. */
describe('the question line: a 2 minute wait', () => {
  const TWO_MIN = 120_000

  test('a question is not told after 3 s or 119 s, and is told at 2 minutes', () => {
    const s = setup()
    s.put(fixture('trailing-question'))
    s.run(TWO_MIN - 2_000)
    expect(s.posts).toHaveLength(0)
    s.run(30_000)
    expect(s.posts).toHaveLength(1)
    expect((s.posts[0]?.at ?? 0) - (s.clock.now() - 30_000 - TWO_MIN + 2_000)).toBeLessThanOrEqual(TWO_MIN + POLL)
  })

  test('an open AskUserQuestion blocks the session: told after the short wait, as before', () => {
    const s = setup()
    s.put(fixture('open-ask-question'))
    s.run(15_000)
    expect(s.posts).toHaveLength(1)
  })

  for (const state of ['parked', 'stopping', 'off'])
    test(`a session that is ${state} before its 2 minutes are up still has its question told, once`, () => {
      const s = setup()
      s.put(fixture('trailing-question'))
      s.run(60_000)
      s.setEntry({ state })
      s.run(50_000)
      expect(s.posts).toHaveLength(0)
      s.run(30 * 60_000)
      expect(s.posts).toHaveLength(1)
    })

  test('a session that was parked before any look at its question: not dug up', () => {
    const s = setup({ entry: { state: 'parked' } })
    s.put(fixture('trailing-question'))
    s.run(5 * 60_000)
    expect(s.posts).toHaveLength(0)
  })

  test('a new record inside the 2 minutes: no line', () => {
    const s = setup()
    s.put(fixture('trailing-question'))
    s.run(60_000)
    s.put(fixture('normal-end')) // the session went on
    s.run(5 * 60_000)
    expect(s.posts).toHaveLength(0)
  })

  test('the turn_ended event waits the same 2 minutes', () => {
    const s = setup()
    s.put(fixture('trailing-question'))
    s.watch.onWorkerStopped({
      kind: 'turn_ended',
      at: s.clock.iso(),
      thread: 'trip',
      sessionId: SESSION,
      transcriptPath: null,
    })
    expect(s.posts).toHaveLength(0)
    s.run(TWO_MIN + 15_000)
    expect(s.posts).toHaveLength(1)
  })

  test('a bridge restart inside the wait does not swallow the question', () => {
    const seen = new Set<string>()
    const a = setup({ seen })
    a.put(fixture('trailing-question'))
    a.run(60_000)
    const b = setup({ seen })
    b.put(fixture('trailing-question'), b.clock.now() - QUESTION_QUIET_MS - 1_000)
    b.run(TWO_MIN)
    expect(a.posts).toHaveLength(0)
    expect(b.posts).toHaveLength(1)
  })
})
