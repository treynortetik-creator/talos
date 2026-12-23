// gate-reads: packages/protocol/fixtures/wake-decision/*
// The Linux wake reader (supervisor/wake-reader.ts): the shared decision vectors (packages/protocol/fixtures/wake-decision) run
// through the real reader, its state on disk and its clock, and the file handling a vector cannot show (one take, a link, a FIFO,
// a big file, another thread's wake, unreadable or unwritable state).
import { afterEach, describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WAKE_STATE_TAKEN_MAX, type WakeFileT, WORKER_FILES } from '@talos-app/protocol'
import { workerDir } from '../../src/worker/files.ts'
import { WakeReader, type WakeSession } from '../../src/worker-lifecycle/wake-reader.ts'
import type { PostOutcome } from '../../src/worker-lifecycle/worker-notices.ts'

const VECTORS = join(import.meta.dir, '../../../../packages/protocol/fixtures/wake-decision')

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) {
    spawnSync('chmod', ['-R', 'u+rwx', d])
    rmSync(d, { recursive: true, force: true })
  }
})

function rig(now = Date.parse('2026-11-13T12:00:00.000Z')) {
  const home = mkdtempSync(join(tmpdir(), 'talos-wake-'))
  dirs.push(home)
  const audit: Array<[string, Record<string, string> | undefined]> = []
  const posts: Array<[string, string]> = []
  /** Whether each line of `posts` went out without a push or an unread count. */
  const quiet: boolean[] = []
  const clock = { now }
  const relay = { outcome: 'sent' as PostOutcome }
  const reader = new WakeReader({
    home,
    audit: (e, f) => audit.push([e, f]),
    wallMs: () => clock.now,
    post: (t, x, q) => {
      posts.push([t, x])
      quiet.push(q)
      return Promise.resolve(relay.outcome)
    },
  })
  /** One take: `act` stands for onWake; `effect` false: it carried nothing out (a start held, a park of a resting session). */
  const take = async (id: string, s: WakeSession, effect = true): Promise<WakeFileT | null> => {
    let acted: WakeFileT | null = null
    let cur = s
    await reader.take(
      id,
      () => cur,
      async (w) => {
        acted = w
        if (effect) cur = { entry: { state: 'stopping' }, turnWait: { why: w.action } }
      },
    )
    await new Promise((r) => setTimeout(r, 0)) // the post's outcome is noted
    return acted
  }
  const dir = (id: string) => {
    const d = workerDir(home, id)
    mkdirSync(d, { recursive: true })
    return d
  }
  const wake = (id: string, w: Record<string, unknown>) =>
    writeFileSync(
      join(dir(id), WORKER_FILES.wake),
      JSON.stringify({ v: 1, thread_id: id, message_ids: ['m_01ARZ3NDEKTSV4RRFFQ69G5FAV'], ...w }),
    )
  const state = (id: string) => JSON.parse(readFileSync(join(dir(id), WORKER_FILES.wakeState), 'utf8'))
  const idle = { entry: { state: 'live' } }
  const busy = { entry: { state: 'busy' } }
  return { home, audit, posts, quiet, clock, relay, reader, take, dir, wake, state, idle, busy }
}

const at = (ms: number) => new Date(ms).toISOString()

describe('the shared vectors through the Linux reader', () => {
  const files = readdirSync(VECTORS).filter((f) => f.endsWith('.json'))
  it('there are vectors to run', () => expect(files.length).toBeGreaterThanOrEqual(30))
  for (const f of files) {
    const v = JSON.parse(readFileSync(join(VECTORS, f), 'utf8'))
    const i = v.input
    // a transcript path is not known to the Linux reader yet (it says "kept on this computer"; a follow-up)
    if (i.transcriptPath !== undefined) continue
    it(f, async () => {
      const x = rig(i.now)
      const id = i.wake.thread_id as string
      const taken = (i.recentTaken as number[]).slice(-WAKE_STATE_TAKEN_MAX).map((t) => ({ at: t, action: 'restart' }))
      if (taken.length) writeFileSync(join(x.dir(id), WORKER_FILES.wakeState), JSON.stringify({ v: 1, taken }))
      writeFileSync(join(x.dir(id), WORKER_FILES.wake), JSON.stringify(i.wake))
      const got = await x.take(id, i.threadIdle ? x.idle : x.busy)
      const o = v.output
      expect(got !== null).toBe(o.take)
      const events = x.audit.filter(([e]) => e !== 'wake_notice')
      if (!o.take) expect(events).toEqual([[o.audit, expect.objectContaining({ why: o.why, thread: id })]])
      else expect(events).toEqual([])
      expect(x.posts.map(([, t]) => t)).toEqual(o.notice ? [o.notice] : [])
      const statePath = join(x.dir(id), WORKER_FILES.wakeState)
      if (o.take && o.counted) {
        const s = x.state(id)
        expect(s.taken.at(-1)).toEqual({ at: Date.parse(i.wake.at), action: i.wake.action })
        expect(s.taken.length).toBe(Math.min(taken.length + 1, WAKE_STATE_TAKEN_MAX))
        expect(statSync(statePath).mode & 0o777).toBe(0o600)
      } else if (!taken.length) expect(existsSync(statePath)).toBe(false)
      else expect(x.state(id)).toEqual({ v: 1, taken }) // refused or uncounted: the state as it was (Fable R1-5)
      expect(existsSync(join(x.dir(id), WORKER_FILES.wake))).toBe(false)
    })
  }
})
