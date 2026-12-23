// Why the MAIN session's agent stopped (router/main-stop.ts): one plain line in Main's thread, the same reading as a thread session's, on
// Main's transcript. A refusal, an API error, a question, a step with no result for 30 minutes, the same call again and again. Never a
// cut reply or a tail nobody answered (no turn-ended signal for Main). Once per stop, across a restart; sleep never counts. Fake clock.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fakeClock } from '@talos-app/testkit'
import { type MainLine, MainStopWatch, type MainTarget } from '../src/router/main-stop.ts'
import { STUCK_MS } from '../src/router/stop-reason.ts'
import { StopWatch, type StopWatchDeps } from '../src/router/stop-watch.ts'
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

  test('a reply that only ends on a question mark is no line (Main talks through reply: it would push on every chat turn)', () => {
    const s = setup()
    s.put(fixture('trailing-question'))
    s.run(STUCK_MS * 2)
    expect(s.posts).toHaveLength(0)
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
})
