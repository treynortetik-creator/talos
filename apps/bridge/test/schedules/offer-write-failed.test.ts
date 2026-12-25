// A due job is offered by recording the offer in schedules-meta.json FIRST and then sending the schedule_run notification.
// When that write fails for real (here: a directory sits where the file goes, so the rename fails), the notification
// must not be lost for good: once the disk problem is gone, the next runner tick offers the job.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { RUNNER_EVERY_MS } from '../../src/schedules/service.ts'
import { draft, longTimeouts, nextRun, readSidecar, type SchedHarness, settleSchedules, startSched } from './harness.ts'

longTimeouts()

let h = undefined as unknown as SchedHarness
afterEach(async () => {
  await h?.stop()
  h = undefined as unknown as SchedHarness
})

const BEFORE_0730 = '2026-10-05T11:29:00Z' // 07:29 EDT, Monday

describe('an offer whose write to schedules-meta.json failed', () => {
  test('is offered again on a later tick, once the file can be written, and exactly once', async () => {
    h = await startSched({ now: BEFORE_0730, jobs: [draft()] })
    const blocker = join(h.home, 'schedules-meta.json')
    mkdirSync(join(blocker, 'in-the-way'), { recursive: true }) // rename(tmp -> blocker) now fails
    await h.advance(90_000) // 07:30:30: the job is due and the runner tries to record the offer
    await h.bridge.ctx.schedules?.idle()
    expect(h.notesOf('schedule_run')).toHaveLength(0) // nothing was sent: the offer could not be recorded first
    rmSync(blocker, { recursive: true, force: true }) // the disk problem is over
    await h.advance(RUNNER_EVERY_MS + 5_000)
    const n = await nextRun(h, 'daily-digest')
    await h.bridge.ctx.schedules?.idle()
    // recorded before it was sent, and sent once
    const side = readSidecar(h) as { offers: Record<string, { run_id: string }> }
    expect(Object.values(side.offers).map((o) => o.run_id)).toEqual([n.meta.run_id as string])
    await h.advance(3 * RUNNER_EVERY_MS)
    await settleSchedules(h, 300)
    expect(h.notesOf('schedule_run')).toHaveLength(1)
    expect(existsSync(blocker)).toBe(true)
  })
})
