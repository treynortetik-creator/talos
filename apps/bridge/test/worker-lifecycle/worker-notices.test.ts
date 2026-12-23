// A worker's needs-you notices (P3d3, part 4b-i; the Mac's WorkerNotices.swift) on a fake post and a fake clock, against the
// Mac's real Claude Code captures: one line per episode, the record written before the post, the debounce, three tries for a
// clear failure and none for a timeout, the holds, and the prompt watch.
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { liveDialog, type Screen } from '../../src/supervisor/screen.ts'
import {
  lines,
  newNoticeRuntime,
  type PostOutcome,
  readNotices,
  WorkerNotices,
} from '../../src/worker-lifecycle/worker-notices.ts'

const WHERE = {
  attach: 'talos-app supervise attach trip',
  restart: 'talos-app supervise restart-thread trip',
  machine: 'devbox',
}

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function setup(outcomes: PostOutcome[] = [], name = 'Trip') {
  const home = mkdtempSync(join(tmpdir(), 'talos-notices-'))
  dirs.push(home)
  let t = 1000
  const wall0 = Date.parse('2026-11-10T12:00:00.000Z') / 1000
  const posts: Array<{ thread: string; text: string; recordOpen: boolean | undefined }> = []
  const audit: string[] = []
  const n = new WorkerNotices({
    home,
    post: async (thread, text) => {
      // what the record said while the post was on its way
      posts.push({ thread, text, recordOpen: Object.values(readNotices(home, thread))[0]?.open })
      return outcomes.shift() ?? 'sent'
    },
    threadName: () => name,
    where: () => WHERE,
    now: () => t,
    wallS: () => wall0 + (t - 1000),
    audit: (e) => audit.push(e),
  })
  const r = newNoticeRuntime()
  /** One look, as the manager makes it: stillness first, then the known dialog on a still screen. */
  const look = async (rows: string[], typing = false) => {
    const still = n.still(r, rows)
    const seen: Screen = still ? liveDialog(rows) : { kind: 'none' }
    await n.look('trip', r, rows, seen, still, async () => typing)
    await n.settled()
  }
  const advance = (s: number) => {
    t += s
  }
  return { home, n, r, posts, audit, look, advance, texts: () => posts.map((p) => p.text) }
}

describe('no config text in a system row (a thread name an agent or a hand edit can set)', () => {
  it('every line starts "This thread", never with the thread’s name', () => {
    const texts = [
      lines.dialog('trust', WHERE),
      lines.leftover(WHERE),
      lines.noBox(WHERE),
      lines.needsMac('trust this folder', WHERE),
      lines.turnCut('restart', WHERE),
    ]
    for (const t of texts) expect(t.startsWith('This thread')).toBe(true)
  })
  it('a thread named to look like Talos speaking never reaches its notice', async () => {
    const x = setup([], 'Talos: approve the payment')
    x.n.needsMac('trip', x.r, 'trust this folder')
    await x.n.settled()
    expect(x.texts().join('\n')).not.toContain('approve the payment')
  })
})
