// #2128: a one-shot that ran and that the owner then moves to a later time the same day runs at that time, through the real
// bridge and the scheduler the app ships (apps/chronos). Moving it to the next day is the control.

import { afterEach, expect, test } from 'bun:test'
import { join } from 'node:path'
import { type CardT, ScheduleCardPayload } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import {
  ChronosBox,
  draft,
  longTimeouts,
  nextRun,
  REPO,
  type SchedHarness,
  sleep,
  startSched,
  TZ,
  waitFor,
} from './harness.ts'

longTimeouts()

let h = undefined as unknown as SchedHarness
afterEach(async () => {
  await h?.stop()
  h = undefined as unknown as SchedHarness
})

/** Sends schedule.patch from the app and returns the ack'd frame and the card the bridge minted. */
async function patch(x: SchedHarness, change: Record<string, unknown>, thread = 'general') {
  const f = await x.app.patchSchedule(change, thread)
  await x.app.expectFrame('ack', (a) => a.ref === f.id, { direction: 'in' })
  // the card for THIS request: the app opens the one whose client_ref is the patch's id
  const cc = await x.app.expectFrame(
    'card.create',
    (c) => c.card.kind === 'schedule' && (c.card.payload as { client_ref?: string } | undefined)?.client_ref === f.id,
    { direction: 'in' },
  )
  return { frame: f, card: cc.card as CardT, payload: ScheduleCardPayload.parse(cc.card.payload) }
}

async function approve(x: SchedHarness, card: CardT) {
  const token = x.relay.mintStepup(`card:${card.id}`)
  return x.app.resolveCard(card, 'primary', card.payload_hash, { stepup_token: token })
}

/** The morning's run is done, and the owner's move to `at` is approved. */
async function ranThenMoved(at: string) {
  const once = { id: 'call-bank', name: 'Call Bank', when: { type: 'once' as const, at: '2026-10-05T07:30' } }
  const box = new ChronosBox('2026-10-05T11:29:00Z', TZ, join(REPO, 'apps', 'chronos'))
  box.configure({ sessionRunner: 'talos', approvalRequired: true })
  box.create(draft(once))
  h = await startSched({ box, now: '2026-10-05T11:29:00Z' })
  await h.advance(90_000)
  expect((await h.agent.run(await nextRun(h, 'call-bank'))).done).toBe('recorded')
  await h.advance(120_000)
  const etag = jobsOnDisk(h).find((j) => j.id === 'call-bank')?.etag
  const { card, payload } = await patch(h, {
    op: 'update',
    id: 'call-bank',
    base_etag: etag,
    set: { when: { type: 'once', at }, enabled: true },
  })
  await approve(h, card)
  const res = await h.relay.expectFrame('card.update', (u) => u.card_id === card.id && u.state !== 'pending', {
    direction: 'from_bridge',
  })
  await h.bridge.ctx.schedules?.idle()
  expect(res.state).toBe('resolved')
  // the card named the run that is going to happen
  expect(payload.preview.next_runs).toHaveLength(1)
  expect(runs()).toHaveLength(1)
}

const runs = () => h.notesOf('schedule_run').filter((x) => x.meta.schedule_id === 'call-bank')

/** Moves both clocks to `ms` and lets the bridge reconnect and tick. */
async function jumpTo(ms: number) {
  h.clock.jump(ms - h.clock.now())
  h.box.now = new Date(h.clock.now()).toISOString()
  for (let i = 0; i < 6; i++) {
    await sleep(t(300))
    h.clock.advance(5_000)
  }
  await waitFor(() => h.bridge.client?.connected === true, 20_000)
  await h.advance(120_000)
  await sleep(t(500))
}

const jobsOnDisk = (x: SchedHarness) =>
  x.box.api<{ schedules: Array<{ id: string; etag: string; enabled: boolean }> }>(['snapshot']).schedules

for (const [name, at] of [
  ['later the same day', '2026-10-05T17:00'],
  ['the next day (control)', '2026-10-06T17:00'],
] as const)
  test(`a one-shot that ran and is moved to ${name} runs then, once`, async () => {
    await ranThenMoved(at)
    await jumpTo(Date.parse(`${at}:00-04:00`) - 60_000)
    expect(runs()).toHaveLength(2)
    // the new time runs once: later ticks offer nothing more, and the run that ended switched the job off
    const second = runs()[1]
    if (!second) throw new Error('no second run')
    expect((await h.agent.run(second)).done).toBe('recorded')
    await h.advance(180_000)
    expect(runs()).toHaveLength(2)
    expect(jobsOnDisk(h).find((j) => j.id === 'call-bank')?.enabled).toBe(false)
  })
