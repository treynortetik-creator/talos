// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest'
import { inboxReplayRig, type Shown } from '../helpers/inbox-replay.ts'

type Rig = Awaited<ReturnType<typeof inboxReplayRig>>
const LATER = '2099-01-01T00:00:00.000Z'
const LATER_STILL = '2099-02-01T00:00:00.000Z'

const open: Rig[] = []
const start = async (...args: Parameters<typeof inboxReplayRig>) => {
  const rig = await inboxReplayRig(...args)
  open.push(rig)
  return rig
}
afterEach(() => {
  for (const rig of open.splice(0)) rig.client.close()
})

const change = (rig: Rig, to: Shown) =>
  rig.client.updateInbox(rig.id, { state: to.state, ...(to.snooze_until ? { snoozeUntil: to.snooze_until } : {}) })

it('an item opened online and marked Done offline stays Done after the reconnect', async () => {
  const rig = await start()
  // Opened: the relay stores `read` as seq 11 and acks it. An ack does not move where this device stands.
  await change(rig, { state: 'read' })
  rig.ack(11)
  rig.drop()
  await change(rig, { state: 'done' })
  expect(rig.row()?.state).toBe('done')
  await rig.back()
  // The hello said this device is at 10, so the relay sends this device's own `read` back, then takes the Done.
  expect(rig.wire.sent('hello').at(-1)?.last_seq).toBe(10)
  rig.catchup(rig.updateFrame({ state: 'read' }, 11))
  expect(rig.wire.sent('inbox.update').at(-1)?.state).toBe('done')
  rig.ack(12)
  expect(rig.row()?.state).toBe('done') // the relay holds done
  expect(rig.record()).toBe('done')
})

const states: Shown[] = [
  { state: 'new' },
  { state: 'read' },
  { state: 'done' },
  { state: 'snoozed', snooze_until: LATER },
]
const queued: Shown[] = [...states.slice(0, 3), { state: 'snoozed', snooze_until: LATER_STILL }]
const cases = (['inbox.update', 'inbox.item'] as const).flatMap((frame) =>
  queued.flatMap((mine) =>
    states.map((theirs) => ({ frame, mine, theirs, name: `${mine.state} over ${theirs.state}` })),
  ),
)

describe.each(cases)('$frame replayed under a queued change: $name', ({ frame, mine, theirs }) => {
  /** The change is queued offline, the link returns, and the catch-up replays the other state. */
  async function replayed() {
    const rig = await start()
    // The Done view has a record of the item already, so a stale one would be seen.
    rig.wire.push(rig.updateFrame({ state: 'read' }, 11))
    rig.drop()
    await change(rig, mine)
    await rig.back()
    rig.catchup(frame === 'inbox.item' ? rig.itemFrame(theirs, 12) : rig.updateFrame(theirs, 12))
    expect(rig.row()).toMatchObject(mine)
    return rig
  }
  it('stands once the relay takes it', async () => {
    const rig = await replayed()
    rig.ack(13)
    expect(rig.row()).toMatchObject(mine)
    expect(rig.record()).toBe(mine.state)
  })
  it('goes back to the replayed state when the relay refuses it', async () => {
    const rig = await replayed()
    rig.refuse()
    expect(rig.row()).toEqual(theirs)
    expect(rig.record()).toBe(theirs.state)
  })
})

it('with nothing queued, a replayed or live change from another device is shown as before', async () => {
  const rig = await start()
  await change(rig, { state: 'done' })
  rig.ack(11)
  rig.catchup(rig.updateFrame({ state: 'done' }, 11), rig.updateFrame({ state: 'read' }, 12))
  expect([rig.row()?.state, rig.record()]).toEqual(['read', 'read'])
  rig.wire.push(rig.updateFrame({ state: 'new' }, 13))
  expect([rig.row()?.state, rig.record()]).toEqual(['new', 'new'])
})
