// A scheduled job that fails wakes Main with the error, and Main calls `schedule_rerun`. One repair per job per day: a second failure that day,
// or two hours without a good run, sends the normal alert. Count and deadline outlive a restart. Real bridge, real Chronos, injected clock.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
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
const wakes = (x: SchedHarness) => x.notesOf('job_failed')
const hasAlert = (x: SchedHarness) =>
  x.relay.frames.some((r) => (r.frame as { alert?: { kind?: string } }).alert?.kind === 'job_failed')

/** First run of the day, failed by the agent. */
async function firstFailure(x: SchedHarness, during = async () => {}) {
  await x.advance(90_000)
  const runId = (await nextRun(x, 'daily-digest')).meta.run_id as string
  expect(await x.agent.start(runId)).toBe('GO')
  await during()
  await x.agent.done(runId, false, 'The API said no.', 'Traceback: boom at line 3')
  await x.bridge.ctx.schedules?.idle()
}
const rerun = async (x: SchedHarness) => {
  const r = await x.bridge.callTool('schedule_rerun', { job_id: 'daily-digest' })
  return { text: r.content[0]?.text ?? '', isError: (r as { isError?: boolean }).isError === true }
}

test('a restart keeps the deadline for alerting the owner', async () => {
  h = await startSched({ now: BEFORE_0730, jobs: [draft()] })
  await firstFailure(h)
  await waitFor(() => wakes(h).length === 1, 10_000, 'the wake')
  h = await restartBridge(h)
  // the deadline survived: two hours on, the alert comes from the new bridge timing-ok: the product deadline is two hours (and a day) of the fake clock
  await h.advance(2 * 3600_000 + 60_000)
  await waitFor(() => hasAlert(h), 10_000, 'the alert from the new bridge')
})

test('a job that was off when Run now failed is rerun once, and not after a later pause', async () => {
  h = await startSched({ now: BEFORE_0730, jobs: [draft({ enabled: false })] })
  await h.app.runScheduleNow('daily-digest', { where: 'default' })
  await firstFailure(h)
  await waitFor(() => wakes(h).length === 1, 10_000, 'the wake')
  expect(await rerun(h)).toMatchObject({ isError: false })
  expect((await rerun(h)).isError).toBe(true)
  await h.chronos.setPaused({ id: 'daily-digest' }, true)
  expect(await h.agent.start(h.notesOf('schedule_run')[1]?.meta.run_id as string)).toBe('SKIP: paused')
  await settleSchedules(h, 300)
  expect(h.notesOf('schedule_run')).toHaveLength(2)
})

test('a pause while the Run now was going holds for the repair; a good run closes an offer not yet taken', async () => {
  h = await startSched({ now: '2026-10-05T10:00:00Z', jobs: [draft()] })
  await h.app.runScheduleNow('daily-digest', { where: 'default' })
  await firstFailure(h, () => h.chronos.setPaused({ id: 'daily-digest' }, true))
  expect((await rerun(h)).text).toContain('is paused')
  await h.chronos.setPaused({ id: 'daily-digest' }, false)
  await h.app.runScheduleNow('daily-digest', { where: 'default', again: true })
  await waitFor(() => h.notesOf('schedule_run').length === 2, 10_000, 'the offer of the owner')
  expect((await rerun(h)).isError).toBe(false)
  const [own, repair] = h.notesOf('schedule_run').slice(1)
  expect(await h.agent.run(own!)).toMatchObject({ started: 'GO' })
  expect(await h.agent.start(repair?.meta.run_id as string)).toBe('SKIP: already done')
})
