// A schedule card the owner approved while the Mac was off: the relay replays the tap on connect, and the schedule service's
// start-up sweep must not take the freshly resolved row for one a crash left behind.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { type CardT, ScheduleCardPayload } from '@talos-app/protocol'
import { mkFrame, t } from '@talos-app/testkit'
import { draft, SCHED_START_MS, type SchedHarness, startSched, waitFor } from '../harness.ts'

setDefaultTimeout(t(60_000))
let h = undefined as unknown as SchedHarness
afterEach(async () => {
  await h?.stop()
})

const jobsOnDisk = (x: SchedHarness) =>
  x.box.api<{ schedules: Array<{ id: string; name: string }> }>(['snapshot']).schedules

test(
  'an approval that waited at the relay while the bridge was down is applied, and its card is not also failed',
  async () => {
    h = await startSched({ jobs: [draft()] })
    const etag = h.box.api<{ schedules: Array<{ id: string; etag: string }> }>(['snapshot']).schedules[0]
      ?.etag as string
    const f = await h.app.patchSchedule(
      { op: 'update', id: 'daily-digest', base_etag: etag, set: { name: 'Morning Digest' } },
      'general',
    )
    const cc = await h.app.expectFrame(
      'card.create',
      (c) => (c.card.payload as { client_ref?: string } | undefined)?.client_ref === f.id,
      { direction: 'in' },
    )
    const card = cc.card as CardT
    ScheduleCardPayload.parse(card.payload)
    expect(card.risk).toBe('low')
    const { box, home } = h
    await h.stop()
    h = undefined as unknown as SchedHarness

    h = await startSched({ box, home, startBridge: false })
    const signed = await h.app.sign({
      ...mkFrame('card.resolve'),
      card_id: card.id,
      action: 'primary',
      payload_hash: card.payload_hash,
      ts: new Date(h.clock.now()).toISOString(),
    })
    h.relay.sendToBridge(signed, { durable: true })
    h.bridge.start()
    await waitFor(() => h.bridge.client?.connected === true, 10_000, 'connected')
    for (let i = 0; i < 40; i++) {
      h.clock.advance(300)
      await new Promise((r) => setTimeout(r, t(100)))
    }
    await waitFor(() => h.bridge.ctx.schedules?.armed === true, 20_000, 'armed')
    await h.bridge.ctx.schedules?.idle()
    await new Promise((r) => setTimeout(r, t(500)))
    const updates = h.relay.frames
      .filter((r) => r.direction === 'from_bridge' && r.frame.type === 'card.update')
      .map((r) => r.frame as { card_id: string; state?: string })
      .filter((u) => u.card_id === card.id)
    expect(jobsOnDisk(h).find((j) => j.id === 'daily-digest')?.name).toBe('Morning Digest')
    expect(updates.some((u) => u.state === 'failed')).toBe(false)
  },
  SCHED_START_MS * 2 + t(60_000),
)
