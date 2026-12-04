// Why the MAIN session's agent stopped (router/main-stop.ts): one plain line in Main's thread, the same reading as a thread session's, on
// Main's transcript. A refusal, an API error, a question, a step with no result for 30 minutes, the same call again and again. Never a
// cut reply or a tail nobody answered (no turn-ended signal for Main). Once per stop, across a restart; sleep never counts. Fake clock.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fakeClock } from '@talos-app/testkit'
import { type MainLine, MainStopWatch, type MainTarget } from '../src/router/main-stop.ts'
import { CUT_QUIET_MS, STUCK_MS } from '../src/router/stop-reason.ts'
import { StopWatch, type StopWatchDeps, stopKey } from '../src/router/stop-watch.ts'
import { transcriptPath } from '../src/router/worker-context.ts'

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

/** The last record under another uuid: a newer stop. */
const withUuid = (lines: string[], uuid: string): string[] =>
  lines.map((l, i) => (i === lines.length - 1 ? l.replace(/"uuid":"[^"]*"/, `"uuid":"${uuid}"`) : l))

function setup(
  opts: {
    seen?: Set<string>
    target?: MainTarget | undefined
    /** A target made from the Claude folder (a path under its projects folder). */
    targetOf?: (claude: string) => MainTarget
    held?: () => boolean
    told?: () => boolean
    busy?: boolean
    declinedAt?: () => number | undefined
    warns?: string[]
    sinceMs?: number
  } = {},
) {
  const clock = fakeClock('2031-03-10T12:00:00.000Z')
  const claude = realpathSync(mkdtempSync(join(tmpdir(), 'stopw-')))
  tmps.push(claude)
  const path = transcriptPath(claude, CWD, SESSION)
  const seen = opts.seen ?? new Set<string>()
  const posts: { at: number; line: MainLine }[] = []
  const target: MainTarget | undefined = opts.targetOf
    ? opts.targetOf(claude)
    : 'target' in opts
      ? opts.target
      : { session: SESSION }
  // the awake clock is the stop watch's own: it only needs the clock, since the poll with no workers file just keeps time
  const awake = new StopWatch({ clock } as unknown as StopWatchDeps)
  const main = new MainStopWatch({
    claudeDir: () => claude,
    clock,
    target: () => target,
    sinceMs: opts.sinceMs ?? 0,
    seen: (k) => seen.has(k),
    mark: (k) => void seen.add(k),
    busy: () => opts.busy === true,
    held: opts.held ?? (() => false),
    declinedAt: opts.declinedAt ?? (() => undefined),
    toldElsewhere: opts.told ?? (() => false),
    post: async (line) => void posts.push({ at: clock.now(), line }),
    warn: (m) => void opts.warns?.push(m),
  })
  const put = (lines: string[], at = clock.now()) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `${lines.join('\n')}\n`)
    utimesSync(path, new Date(at), new Date(at))
  }
  /** The bridge's poll, as the router runs it: the stop watch (the awake clock), then Main's. */
  const poll = () => {
    awake.tick(null)
    main.tick(awake.awakeFrom())
  }
  const run = (ms: number) => {
    const end = clock.now() + ms
    while (clock.now() <= end) {
      poll()
      clock.advance(Math.min(POLL, end - clock.now() + 1))
    }
  }
  return { clock, claude, path, seen, posts, put, poll, run }
}

describe('a line for Main, once per stop', () => {
  test('a refusal', () => {
    const s = setup()
    s.put(fixture('refusal'))
    s.run(60_000)
    expect(s.posts).toHaveLength(1)
    expect(s.posts[0]?.line).toMatchObject({ kind: 'refused', error: { kind: 'refusal' } })
  })

  test('an API error', () => {
    const s = setup()
    s.put(fixture('real-run-overloaded'))
    s.run(60_000)
    expect(s.posts).toHaveLength(1)
    expect(s.posts[0]?.line).toMatchObject({ kind: 'error', error: { kind: 'servers' } })
  })

  test('a signed-out error: nothing (its own sign-in path owns it)', () => {
    const s = setup()
    s.put(fixture('auth-failed'))
    s.run(60_000)
    expect(s.posts).toHaveLength(0)
  })

  test('a step with no result: told once, after 30 minutes and not before', () => {
    const s = setup()
    s.put(fixture('tool-no-result'))
    s.run(STUCK_MS - 60_000)
    expect(s.posts).toHaveLength(0)
    s.run(10 * 60_000)
    expect(s.posts).toHaveLength(1)
    expect(s.posts[0]?.line).toMatchObject({ kind: 'stuck', how: 'tool' })
    s.run(3 * 3600_000)
    expect(s.posts).toHaveLength(1)
  })

  test('the same call and result again and again', () => {
    const s = setup()
    s.put(fixture('repeated-tool-call'))
    s.run(60_000)
    expect(s.posts).toHaveLength(1)
    expect(s.posts[0]?.line).toMatchObject({ kind: 'stuck', how: 'repeat' })
    s.run(3600_000)
    expect(s.posts).toHaveLength(1)
  })

  test('a question put through AskUserQuestion', () => {
    const s = setup()
    s.put(fixture('open-ask-question'))
    s.run(60_000)
    expect(s.posts).toHaveLength(1)
    expect(s.posts[0]?.line).toMatchObject({ kind: 'question', how: 'ask' })
  })

  test('a reply that only ends on a question mark is no line (Main talks through reply: it would push on every chat turn)', () => {
    const s = setup()
    s.put(fixture('trailing-question'))
    s.run(STUCK_MS * 2)
    expect(s.posts).toHaveLength(0)
  })

  test('a normal end: nothing, ever', () => {
    const s = setup()
    s.put(fixture('normal-end'))
    s.run(STUCK_MS * 2)
    expect(s.posts).toHaveLength(0)
  })

  test('a cut reply and tails nobody answered: no line (Main has no turn-ended signal)', () => {
    const cut = fixture('turn-cut')
    const tails = {
      cut,
      'a tool result nobody answered': cut.slice(0, 5),
      'a prompt nobody answered': fixture('tool-no-result').slice(0, 3),
    }
    for (const lines of Object.values(tails)) {
      const s = setup()
      s.put(lines, s.clock.now() - CUT_QUIET_MS)
      s.run(STUCK_MS * 3)
      expect(s.posts).toHaveLength(0)
    }
  })

  test('a restart (a new watch, the same store) does not tell it again', () => {
    for (const name of ['refusal', 'open-ask-question', 'repeated-tool-call']) {
      const seen = new Set<string>() // the fixtures share synthetic uuids: one store each
      const a = setup({ seen })
      a.put(fixture(name))
      a.run(60_000)
      expect(a.posts).toHaveLength(1)
      const b = setup({ seen })
      b.put(fixture(name))
      b.run(60_000)
      expect(b.posts).toHaveLength(0)
    }
    const seen = new Set<string>()
    const stuck = setup({ seen })
    stuck.put(fixture('tool-no-result'))
    stuck.run(STUCK_MS + 120_000)
    expect(stuck.posts).toHaveLength(1)
    const again = setup({ seen })
    again.put(fixture('tool-no-result'))
    again.run(STUCK_MS + 120_000)
    expect(again.posts).toHaveLength(0)
  })

  test('the key is the same one a thread session uses: session and last record', () => {
    const s = setup()
    s.put(fixture('refusal'))
    s.run(60_000)
    expect([...s.seen]).toEqual([stopKey(SESSION, '00000000-0000-4000-8000-000000000103')])
  })

  test('a newer stop is told on its own', () => {
    const s = setup()
    s.put(fixture('refusal'))
    s.run(60_000)
    s.put(withUuid(fixture('refusal'), '00000000-0000-4000-8000-0000000009ff'))
    s.run(60_000)
    expect(s.posts).toHaveLength(2)
  })
})

describe('time that does not count', () => {
  test('sleep never counts: a gap in the polls starts the 30 minutes again', () => {
    const s = setup()
    s.put(fixture('tool-no-result'))
    s.run(20 * 60_000)
    s.clock.jump(3 * 3600_000) // the machine asleep: no polls, no timers fire
    s.run(STUCK_MS - 120_000) // awake again, but under the window since waking
    expect(s.posts).toHaveLength(0)
    s.run(5 * 60_000)
    expect(s.posts).toHaveLength(1)
  })

  test('a step a permission card holds is not stuck, and its window starts again when the card is gone', () => {
    let held = true
    const s = setup({ held: () => held })
    s.put(fixture('tool-no-result'))
    s.run(STUCK_MS + 3600_000)
    expect(s.posts).toHaveLength(0)
    held = false
    s.run(STUCK_MS - 120_000)
    expect(s.posts).toHaveLength(0)
    s.run(5 * 60_000)
    expect(s.posts).toHaveLength(1)
  })
})

describe('what the line is not', () => {
  test('a stop another path told (a question card, the needs-you notice) is remembered, never posted', () => {
    const s = setup({ told: () => true })
    s.put(fixture('open-ask-question'))
    s.run(60_000)
    expect(s.posts).toHaveLength(0)
    expect(s.seen.size).toBe(1)
  })

  test('a stop from before this bridge began watching is history', () => {
    const s = setup({ sinceMs: Date.parse('2099-01-01T00:00:00Z') })
    s.put(fixture('refusal'))
    s.run(60_000)
    expect(s.posts).toHaveLength(0)
  })

  test('no session named yet: nothing is read', () => {
    const s = setup({ target: undefined })
    s.put(fixture('refusal'))
    s.run(60_000)
    expect(s.posts).toHaveLength(0)
  })

  test('a path outside the Claude projects folder is not read; the session id is looked for instead', () => {
    const elsewhere = '/etc/hostname'
    const s = setup({ target: { session: SESSION, path: elsewhere } })
    s.put(fixture('refusal'))
    s.run(60_000)
    expect(s.posts).toHaveLength(1)
  })

  test('the path the hook named is used when it is under the projects folder', () => {
    const s = setup({
      targetOf: (claude) => ({ session: SESSION, path: transcriptPath(claude, '/home/alex/other', SESSION) }),
    })
    const named = transcriptPath(s.claude, '/home/alex/other', SESSION)
    mkdirSync(dirname(named), { recursive: true })
    writeFileSync(named, `${fixture('refusal').join('\n')}\n`)
    utimesSync(named, new Date(s.clock.now()), new Date(s.clock.now()))
    s.put(fixture('normal-end')) // the session id alone would lead to this one: nothing told
    s.run(60_000)
    expect(s.posts).toHaveLength(1)
    expect(s.posts[0]?.line.kind).toBe('refused')
  })
})

describe('what the mod and the relay tell the watch', () => {
  test('Main busy (the mod says so): a repeat needs the longer run, so twelve calls are no line', () => {
    const s = setup({ busy: true })
    s.put(fixture('repeated-tool-call'))
    s.run(3600_000)
    expect(s.posts).toHaveLength(0)
  })

  test('a prompt the relay declined waits at Main\'s terminal: held while the transcript has not moved, never "no result for 30 minutes"', () => {
    const s = setup({ declinedAt: () => s.clock.now() - 60_000 })
    s.put(fixture('tool-no-result'), s.clock.now() - 120_000)
    s.run(STUCK_MS * 3)
    expect(s.posts).toHaveLength(0)
  })

  test('a declined prompt holds for 30 minutes at most: the transcript never moves (approved at the terminal, then the tool hung), a line comes after the cap', () => {
    const start = Date.parse('2031-03-10T12:00:00.000Z')
    const s = setup({ declinedAt: () => start })
    s.put(fixture('tool-no-result'), start - 120_000)
    s.run(STUCK_MS - 60_000)
    expect(s.posts).toHaveLength(0)
    s.run(3 * 3600_000)
    expect(s.posts).toHaveLength(1)
    expect((s.posts[0]?.at ?? 0) - start).toBeGreaterThanOrEqual(STUCK_MS)
  })

  test('a declined prompt that the owner then answered (the transcript moved since) holds nothing', () => {
    const declined = Date.parse('2031-03-10T11:00:00.000Z')
    const s = setup({ declinedAt: () => declined })
    s.put(fixture('tool-no-result'), s.clock.now()) // written after the decline
    s.run(STUCK_MS + 120_000)
    expect(s.posts).toHaveLength(1)
  })

  test('a transcript that goes missing is told once, not at every poll, and found again when it is back', () => {
    const warns: string[] = []
    const s = setup({ warns })
    s.put(fixture('tool-no-result'))
    s.run(60_000)
    rmSync(s.path)
    s.run(10 * 60_000)
    expect(warns).toHaveLength(1)
    s.put(fixture('refusal'))
    s.run(2 * 60_000) // the once-a-minute look for the file finds it again
    expect(s.posts).toHaveLength(1)
  })
})
