// A refused change must not leave an item out of every list: after an Undo the relay turns down, the item is Done again on
// the relay, the Inbox drops it at the next load, and the Done view has to show it.
import { render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { DoneList } from '../../src/features/inbox/DoneList.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { inboxReplayRig } from '../helpers/inbox-replay.ts'

afterEach(() => vi.unstubAllGlobals())

it('an Undo to a snooze that ran out, refused by the relay, leaves the item in the Done view', async () => {
  const until = '2099-01-01T00:00:00.000Z' // the relay's answer is scripted: it refuses this time as already past
  const json = (items: unknown[]) => Response.json({ items, counts: { priority: 0, other: 0 } })
  const rig = await inboxReplayRig(
    { state: 'snoozed', snooze_until: until },
    { fetchImpl: (async () => json([])) as typeof fetch },
  )
  vi.stubGlobal('fetch', async () => json([rig.item({ state: 'done' })])) // the Done view's own request
  try {
    await rig.client.updateInbox(rig.id, { state: 'done' })
    rig.ack(11)
    rig.drop()
    await rig.client.updateInbox(rig.id, { state: 'snoozed', snoozeUntil: until })
    await rig.back()
    rig.catchup(rig.updateFrame({ state: 'done' }, 11))
    rig.refuse()
    expect(rig.row()).toEqual({ state: 'done' })
    await rig.client.api.inbox('priority')
    expect(rig.row()).toBeUndefined() // the relay's open list does not have it
    render(
      <ClientProvider client={rig.client}>
        <DoneList />
      </ClientProvider>,
    )
    await waitFor(() => expect(screen.getByText('A note')).toBeTruthy())
  } finally {
    rig.client.close()
  }
})
