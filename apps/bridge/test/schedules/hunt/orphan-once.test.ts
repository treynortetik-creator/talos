// The orphan sweep must not run once per process: a claim whose owner was still alive at that moment (a restart overlap)
// and that dies a minute later is closed on a later tick, not left "Running" for good.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ScheduleSnapshot } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import {
  ChronosBox,
  draft,
  leaveDeadInstance,
  type Req,
  SCHED_START_MS,
  type SchedHarness,
  startSched,
  tempHome,
} from '../harness.ts'

setDefaultTimeout(t(60_000))
let h = undefined as unknown as SchedHarness
afterEach(async () => {
  await h?.stop()
})

test(
  'a claim whose old bridge was alive at start and died after is closed later, not left running all day',
  async () => {
    const box = new ChronosBox('2026-10-05T11:29:00Z')
    box.configure({ sessionRunner: 'talos', approvalRequired: true })
    box.create(draft())
    const claimed = box.api<{ ok: boolean }>(
      ['claim', 'daily-digest'],
      {
        run_id: 'r_01JBF3V7Q8K2M4N6P8R0S2T4V6',
        ds: '2026-10-05',
        fire_at: '2026-10-05T07:30:00-04:00',
        manual: false,
        again: false,
        runner: 'session',
        bridge_instance: 'bi_old',
      },
      '2026-10-05T11:31:00Z',
    )
    expect(claimed.ok).toBe(true)
    const home = tempHome()
    // the old bridge is still alive when the new one starts (this test process stands in for it)
    mkdirSync(join(home, 'instances'), { recursive: true })
    writeFileSync(
      join(home, 'instances', 'bi_old.json'),
      JSON.stringify({ instance: 'bi_old', pid: process.pid, started_at: '' }),
    )
    h = await startSched({ box, home, now: '2026-10-05T11:31:00Z', instance: 'bi_next' })
    await h.advance(60_000)
    // ...and exits a minute later
    leaveDeadInstance(home, 'bi_old')
    for (let i = 0; i < 18; i++) await h.advance(10 * 60_000) // three hours
    await h.bridge.ctx.schedules?.idle()
    await h.advance(2_100)
    const f = await h.app.listSchedules()
    const s = await h.app.expectFrame('schedules.snapshot', (r) => r.request_id === (f as unknown as Req).request_id, {
      direction: 'in',
      timeoutMs: 10_000,
    })
    const job = ScheduleSnapshot.parse(s.snapshot).schedules.find((j) => j.id === 'daily-digest')
    expect(job?.today).not.toBe('running')
  },
  SCHED_START_MS + t(120_000),
)

test(
  'a claim whose owner is unknown (no instance recorded) is swept once, not every minute',
  async () => {
    const box = new ChronosBox('2026-10-05T11:29:00Z')
    box.configure({ sessionRunner: 'talos', approvalRequired: true })
    box.create(draft())
    const claimed = box.api<{ ok: boolean }>(
      ['claim', 'daily-digest'],
      {
        run_id: 'r_01JBF3V7Q8K2M4N6P8R0S2T4V6',
        ds: '2026-10-05',
        fire_at: '2026-10-05T07:30:00-04:00',
        manual: false,
        again: false,
        runner: 'session',
        bridge_instance: '',
      },
      '2026-10-05T11:31:00Z',
    )
    expect(claimed.ok).toBe(true)
    h = await startSched({ box, home: tempHome(), now: '2026-10-05T11:31:00Z', instance: 'bi_next' })
    const svc = h.bridge.ctx.schedules as unknown as { sweepOrphans: (...a: unknown[]) => Promise<void> }
    const real = svc.sweepOrphans.bind(svc)
    let sweeps = 0
    svc.sweepOrphans = (...a) => {
      sweeps++
      return real(...a)
    }
    for (let i = 0; i < 10; i++) await h.advance(60_000)
    await h.bridge.ctx.schedules?.idle()
    expect(sweeps).toBe(0)
  },
  SCHED_START_MS + t(120_000),
)
