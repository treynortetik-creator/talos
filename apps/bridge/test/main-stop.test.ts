import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fakeClock } from '@talos-app/testkit'
import { type MainLine, MainStopWatch } from '../src/router/main-stop.ts'
import { STUCK_MS } from '../src/router/stop-reason.ts'
import { StopWatch, type StopWatchDeps } from '../src/router/stop-watch.ts'
import { transcriptPath } from '../src/router/worker-context.ts'

const SESSION = '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41'
const CWD = '/home/alex/project'
const POLL = 10_000

const tmps: string[] = []
afterEach(() => {
  for (const d of tmps.splice(0)) rmSync(d, { recursive: true, force: true })
})

function setup({ seen = new Set<string>(), held = false } = {}) {
  const clock = fakeClock('2031-03-10T12:00:00.000Z')
  const claude = realpathSync(mkdtempSync(join(tmpdir(), 'stopw-')))
  tmps.push(claude)
  const path = transcriptPath(claude, CWD, SESSION)
  const posts: { at: number; line: MainLine }[] = []
  // the awake clock is the stop watch's own: it only needs the clock, since the poll with no workers file just keeps time
  const awake = new StopWatch({ clock } as unknown as StopWatchDeps)
  const main = new MainStopWatch({
    claudeDir: () => claude,
    clock,
    target: () => ({ session: SESSION }),
    sinceMs: 0,
    seen: (k) => seen.has(k),
    mark: (k) => void seen.add(k),
    busy: () => false,
    held: () => held,
    declinedAt: () => undefined,
    toldElsewhere: () => false,
    post: async (line) => void posts.push({ at: clock.now(), line }),
    warn: () => {},
  })
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, readFileSync(join(import.meta.dir, 'fixtures/transcripts/tool-no-result.jsonl')))
  utimesSync(path, new Date(clock.now()), new Date(clock.now()))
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
  return { posts, run }
}

describe('a line for Main, once per stop', () => {
  test('a step with no result: told once, after 30 minutes and not before', () => {
    const seen = new Set<string>()
    const s = setup({ seen })
    s.run(STUCK_MS - 60_000)
    expect(s.posts).toHaveLength(0)
    s.run(10 * 60_000)
    expect(s.posts).toHaveLength(1)
    expect(s.posts[0]?.line).toMatchObject({ kind: 'stuck', how: 'tool' })
    const again = setup({ seen })
    again.run(STUCK_MS + 120_000)
    expect(again.posts).toHaveLength(0)
  })

  test('an open permission request keeps the turn from being reported stuck', () => {
    const s = setup({ held: true })
    s.run(STUCK_MS + 120_000)
    expect(s.posts).toHaveLength(0)
  })
})
