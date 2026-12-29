// @vitest-environment node
import { mkFrame } from '@talos-app/testkit'
import { expect, it } from 'vitest'
import { inboxReplayRig } from '../helpers/inbox-replay.ts'

it('a transient failure keeps Done pending until reconnect', async ({ onTestFinished }) => {
  const rig = await inboxReplayRig()
  onTestFinished(() => rig.client.close())
  await rig.client.updateInbox(rig.id, { state: 'done' })
  const sent = rig.wire.sent('inbox.update').at(-1)
  rig.wire.push(mkFrame('error', { ref: sent?.id, code: 'internal', message: 'Save failed' }))
  expect(rig.row()?.state).toBe('done')
  rig.drop()
  await rig.back()
  expect(rig.wire.sent('inbox.update').slice(1)).toContainEqual(
    expect.objectContaining({ state: 'done', event_id: rig.id }),
  )
  rig.ack(11)
  expect(rig.row()?.state).toBe('done')
})

it('refusal restores the last accepted change', async ({ onTestFinished }) => {
  const rig = await inboxReplayRig()
  onTestFinished(() => rig.client.close())
  await rig.client.updateInbox(rig.id, { state: 'read' })
  await rig.client.updateInbox(rig.id, { state: 'done' })
  const [first, second] = rig.wire.sent('inbox.update')
  rig.ack(11, first?.id)
  expect(rig.row()?.state).toBe('done')
  rig.refuse(second?.id)
  expect(rig.row()?.state).toBe('read')
})
