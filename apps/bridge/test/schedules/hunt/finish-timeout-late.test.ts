// A schedule_run_done whose Chronos `finish` was written but whose answer never came (a timeout) must not leave the run
// "running" forever: a later close gets `late` from Chronos and closes the sidecar's run with the outcome that was sent.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { ScheduleDetail } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { draft, nextRun, type Req, readSidecar, SCHED_START_MS, type SchedHarness, startSched } from '../harness.ts'

setDefaultTimeout(t(60_000))
let h = undefined as unknown as SchedHarness
afterEach(async () => {
  await h?.stop()
})

test(
  'a finish that Chronos wrote but did not answer in time: the run must not stay running, nor be re-finished every tick',
  async () => {
    let calls = 0
    h = await startSched({
      now: '2026-10-05T11:29:00Z',
      jobs: [draft()],
      wrapAdapter: (a) => {
        const finish = a.finish.bind(a)
        a.finish = async (...args: Parameters<typeof a.finish>) => {
          calls++
          const r = await finish(...args)
          if (calls === 1) throw new Error('chronos did not answer in time') // written, answer lost
          return r
        }
        return a
      },
    })
    await h.advance(90_000)
    const n = await nextRun(h)
    const runId = n.meta.run_id as string
    expect(await h.agent.start(runId)).toBe('GO')
    await h.agent.done(runId, true, 'Digest posted.').catch(() => '')
    for (let i = 0; i < 6; i++) await h.advance(10 * 60_000)
    await h.bridge.ctx.schedules?.idle()
    const callsAfterHour = calls
    await h.advance(10 * 60_000)
    await h.bridge.ctx.schedules?.idle()
    const side = readSidecar(h) as {
      runs: Record<string, { status?: string }>
      inflight: Record<string, { closed?: string }>
    }
    const f = await h.app.getSchedule('daily-digest')
    const d = await h.app.expectFrame('schedule.detail', (r) => r.request_id === (f as unknown as Req).request_id, {
      direction: 'in',
    })
    const run = ScheduleDetail.parse(d.detail).runs.find((r) => r.run_id === runId)
    expect(run?.status).toBe('ok')
    expect(side.runs[runId]?.status).not.toBe('running')
    expect(side.inflight[runId]?.closed).toBeDefined()
    expect(calls).toBe(callsAfterHour)
  },
  SCHED_START_MS + t(120_000),
)
