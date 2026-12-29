// @vitest-environment node
import { newId } from '@talos-app/protocol'
import { waitFor } from '@talos-app/testkit'
import { expect, it } from 'vitest'
import { inboxReplayRig } from '../helpers/inbox-replay.ts'

it('restoring a dropped item on another device brings it back here', async ({ onTestFinished }) => {
  const rig: Awaited<ReturnType<typeof inboxReplayRig>> = await inboxReplayRig(undefined, {
    id: newId('e'),
    fetchImpl: async () => Response.json({ items: [rig.item({ state: 'read' })], counts: { priority: 1, other: 0 } }),
  })
  onTestFinished(() => rig.client.close())
  expect(rig.row()).toBeUndefined()
  rig.wire.push(rig.updateFrame({ state: 'read' }, 11))
  await waitFor(() => rig.row()?.state === 'read', 2000, 'restored item')
})
