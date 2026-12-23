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
import { fakeClock } from '@talos-app/testkit'
import { type Episode, SessionErrorWatch } from '../src/router/session-error-watch.ts'
import { CUT_QUIET_MS, STUCK_MS } from '../src/router/stop-reason.ts'
import { QUESTION_QUIET_MS, type StopLine, StopWatch, stopKey } from '../src/router/stop-watch.ts'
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

  test('a normal end: nothing, ever', () => {
    const s = setup()
    s.put(fixture('normal-end'))
    s.run(STUCK_MS * 2)
    expect(s.posts).toHaveLength(0)
    expect(s.raised).toHaveLength(0)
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
})

describe('a step held by a prompt, or a bridge asleep, is not stuck', () => {
  const MIN = 60_000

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

  test('the same tail while the pane is busy (a hung request keeps the spinner going) is told, once', () => {
    const s = setup({ entry: { state: 'busy' } })
    s.put(unanswered(), s.clock.now() - STUCK_MS - 60_000)
    s.run(60_000)
    expect(s.posts).toHaveLength(1)
    expect(s.posts[0]?.line).toMatchObject({ kind: 'stuck', how: 'no_reply_prompt' })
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
})
