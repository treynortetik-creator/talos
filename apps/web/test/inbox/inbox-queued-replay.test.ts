// @vitest-environment node
import { afterEach, expect, it } from 'vitest'
import { inboxReplayRig, type Shown } from '../helpers/inbox-replay.ts'

type Rig = Awaited<ReturnType<typeof inboxReplayRig>>
const LATER = '2099-01-01T00:00:00.000Z'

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

it('a refused offline snooze restores the Done state replayed during reconnect', async () => {
  const rig = await start()
  rig.wire.push(rig.updateFrame({ state: 'read' }, 11))
  rig.drop()
  await change(rig, { state: 'snoozed', snooze_until: LATER })
  await rig.back()
  rig.catchup(rig.itemFrame({ state: 'done' }, 12))
  expect(rig.row()?.state).toBe('snoozed')
  rig.refuse()
  expect(rig.row()?.state).toBe('done')
  expect(rig.record()).toBe('done')
})
