// A scheduled job that fails wakes Main with the error and the end of the run's report (wake bundle part c). Main fixes the cause
// first, then calls `schedule_rerun`. One repair per job per day: the first failure of the day wakes Main and holds the owner's
// alert; a second failure that day, or two hours without a good run, sends the normal alert. The count and the deadline live in
// schedules-meta.json, so a restart keeps both. Real bridge, real Chronos, injected clock (harness.ts).
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { t } from '@talos-app/testkit'
import {
  draft,
  longTimeouts,
  nextRun,
  restartBridge,
  type SchedHarness,
  settleSchedules,
  startSched,
  waitFor,
} from './harness.ts'

longTimeouts()
setDefaultTimeout(t(120_000))

let h = undefined as unknown as SchedHarness
afterEach(async () => {
  await h?.stop()
  h = undefined as unknown as SchedHarness
})

const BEFORE_0730 = '2026-10-05T11:29:00Z'
const HOUR = 3600_000
const wakes = (x: SchedHarness) => x.notesOf('job_failed')
const hasAlert = (x: SchedHarness) =>
  x.relay.frames.some(
    (r) =>
      (r.frame as { type?: string; alert?: { kind?: string } }).type === 'schedule.status' &&
      (r.frame as { alert?: { kind?: string } }).alert?.kind === 'job_failed',
  )

/** First run of the day, failed by the agent. */
async function firstFailure(x: SchedHarness, report = 'Traceback: boom at line 3') {
  await x.advance(90_000)
  const n = await nextRun(x, 'daily-digest')
  const runId = n.meta.run_id as string
  expect(await x.agent.start(runId)).toBe('GO')
  await x.agent.done(runId, false, 'The API said no.', report)
  await x.bridge.ctx.schedules?.idle()
  return runId
}
const rerun = async (x: SchedHarness) => {
  const r = await x.bridge.callTool('schedule_rerun', { job_id: 'daily-digest' })
  return { text: r.content[0]?.text ?? '', isError: (r as { isError?: boolean }).isError === true }
}

describe('after the wake', () => {
  test('a restart keeps the deadline for alerting the owner', async () => {
    h = await startSched({ now: BEFORE_0730, jobs: [draft()] })
    await firstFailure(h)
    await waitFor(() => wakes(h).length === 1, 10_000, 'the wake')
    h = await restartBridge(h)
    // the deadline survived: two hours on, the alert comes from the new bridge
    // timing-ok: the product deadline is two hours (and a day) of the fake clock
    await h.advance(2 * HOUR + 60_000)
    await settleSchedules(h, 300)
    await waitFor(() => hasAlert(h), 10_000, 'the alert from the new bridge')
  })
})

describe("schedule_rerun is the day's one repair, not a loop", () => {
  test('a second rerun of the same repair is refused, whenever it is asked', async () => {
    h = await startSched({ now: BEFORE_0730, jobs: [draft()] })
    await firstFailure(h)
    await waitFor(() => wakes(h).length === 1, 10_000, 'the wake')
    await settleSchedules(h, 300)
    expect(h.notesOf('schedule_run')).toHaveLength(1)
    expect((await rerun(h)).isError).toBe(false)
    await waitFor(() => h.notesOf('schedule_run').length === 2, 10_000, 'the rerun offer')
    await h.advance(3 * 60_000)
    const again = await rerun(h)
    expect(again.isError).toBe(true)
    await settleSchedules(h, 300)
    expect(h.notesOf('schedule_run')).toHaveLength(2)
  })
})
