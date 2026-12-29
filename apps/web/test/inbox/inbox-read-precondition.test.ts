// @vitest-environment node
import { expect, it } from 'vitest'
import { inboxReplayRig } from '../helpers/inbox-replay.ts'

it('a pending read cannot reopen an item finished elsewhere', async ({ onTestFinished }) => {
  const rig = await inboxReplayRig()
  onTestFinished(() => rig.client.close())
  await rig.client.updateInbox(rig.id, { state: 'read', ifState: 'new' })
  rig.wire.push(rig.updateFrame({ state: 'done' }, 11))
  rig.drop()
  await rig.back()
  expect(rig.wire.sent('inbox.update').slice(1)).toContainEqual(
    expect.objectContaining({ state: 'read', if_state: 'new' }),
  )
  expect(rig.row()?.state).toBe('done')
})

it('reading after a pending Undo keeps the Undo on reconnect', async ({ onTestFinished }) => {
  const rig = await inboxReplayRig({ state: 'done' })
  onTestFinished(() => rig.client.close())
  await rig.client.updateInbox(rig.id, { state: 'new' })
  await rig.client.updateInbox(rig.id, { state: 'read', ifState: 'new' })
  rig.drop()
  await rig.back()
  const sent = rig.wire.sockets.at(-1)?.sent.find((f) => f.type === 'inbox.update')
  expect(sent).toMatchObject({ state: 'read' })
  expect(sent).not.toHaveProperty('if_state')
})
