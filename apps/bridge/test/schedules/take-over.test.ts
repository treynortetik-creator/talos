// #1629: the owner hands the scheduler to Talos from the app (schedule.control{take_over}) and can then save a job, with no
// Terminal; and the command the texts still name is given by its path. Real bridge, real Chronos.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { ScheduleSnapshot } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { ChronosBox, draft, MON_0700_EDT, type Req, SCHED_START_MS, type SchedHarness, startSched } from './harness.ts'

setDefaultTimeout(SCHED_START_MS + t(90_000))

let h = undefined as unknown as SchedHarness
afterEach(async () => {
  await h?.stop()
  h = undefined as unknown as SchedHarness
})

const snap = async () => {
  const f = await h.app.listSchedules()
  const s = await h.app.expectFrame('schedules.snapshot', (r) => r.request_id === (f as unknown as Req).request_id, {
    direction: 'in',
    timeoutMs: 10_000,
  })
  return ScheduleSnapshot.parse(s.snapshot)
}
const answer = (ref: string) =>
  Promise.race([
    h.app.expectFrame('ack', (a) => a.ref === ref, { direction: 'in', timeoutMs: 30_000 }).then(() => 'ack'),
    h.app.expectFrame('error', (e) => e.ref === ref, { direction: 'in', timeoutMs: 30_000 }).then((e) => e.message),
  ])
const save = (id: string) =>
  h.app.sendSchedule('schedule.patch', {
    change: { op: 'create', draft: { ...draft({ id, name: 'New job' }), thread_id: null } },
    thread_id: 'general',
    form_save: true,
  })

describe('take_over', () => {
  test('after the tap a new job can be saved, and a job nobody approved is on hold, not approved', async () => {
    const box = new ChronosBox(MON_0700_EDT)
    box.handWrite({
      id: 'old-job',
      name: 'Old job',
      time: '07:30',
      prompt: 'Brief me.\n',
      in_session: true,
      headless: false,
    })
    h = await startSched({ box })
    const refused = await answer((await save('new-job')).id)
    expect(refused).toContain('does not manage this scheduler yet')
    expect(refused).toContain('tap How to fix')
    expect(refused).not.toContain('`')

    expect(await answer((await h.app.controlSchedule('take_over', null)).id)).toBe('ack')
    expect(await answer((await save('new-job')).id)).toBe('ack')
    const s = await snap()
    expect(s.health.issues.map((i) => i.code)).not.toContain('session_runner_conflict')
    expect(s.schedules.find((j) => j.id === 'new-job')?.changed_outside).toBe(false)
    expect(s.schedules.find((j) => j.id === 'old-job')?.today).toBe('held')
    // the owner was just told: the agent does not report the job as changed outside the app
    expect(h.notesOf('schedule_held')).toEqual([])
  })

  // Chronos reads a missing `headless` as true, so a session job from 0.2 has a background backup too.
  test.each([
    ['headless: true', true],
    ['no headless key (the 0.2 form)', undefined],
  ])('a job with a background backup, %s: refused in words, and nothing is switched', async (_form, headless) => {
    const box = new ChronosBox(MON_0700_EDT)
    box.handWrite({
      id: 'both-job',
      name: 'Both',
      time: '07:30',
      prompt: 'Brief me.\n',
      in_session: true,
      headless,
    })
    h = await startSched({ box })
    const said = await answer((await h.app.controlSchedule('take_over', null)).id)
    expect(said).toContain('Nothing was changed')
    expect(said).toContain('both-job')
    expect(said).toContain('talos-app schedules adopt`')
    const s = await snap()
    expect(s.health.issues.map((i) => i.code)).toContain('session_runner_conflict')
    expect(s.schedules[0]?.today).not.toBe('held')
  })
})
