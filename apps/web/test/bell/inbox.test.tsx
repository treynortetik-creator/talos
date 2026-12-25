// Inbox and the bell. Unread in Inbox is not waiting: it shows on the Inbox row only. A card asked there is a line like
// any other thread's. Inbox is a system thread, so a "waiting" status on it alone makes no line.
import { cleanup, render } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { BellList } from '../../src/features/bell/BellList.tsx'
import { useBellStore } from '../../src/features/bell/store.ts'
import { inboxNotes, inboxUnknown } from '../../src/features/start/inboxNotes.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { at, card, NOW, world } from './world.tsx'

beforeEach(() => {
  localStorage.clear()
  useBellStore.setState({ open: 'side', ghosts: [], opened: new Set() })
})
afterEach(cleanup)

function draw(client: FakeClient) {
  render(
    <ClientProvider client={client}>
      <MemoryRouter>
        <BellList />
      </MemoryRouter>
    </ClientProvider>,
  )
}
const lines = () => [...document.querySelectorAll('[data-bell-line]')]

it('a note there counts until it is read, also when the relay stopped counting it; a device with no rows asks for them', () => {
  const inbox = [{ id: 'm1', thread_id: 'inbox', author: 'system', text: 'x', created_at: at(5), seq: 7 } as never]
  const s = { config: null, unread: {}, messages: { inbox }, readUpto: { inbox: 6 } }
  expect([inboxNotes(s), inboxNotes(s, NOW), inboxNotes({ ...s, readUpto: { inbox: 7 } })]).toEqual([1, 0, 0])
  expect(inboxUnknown({ ...s, unread: { inbox: 2 }, messages: {} })).toBe(true)
})

it('a card asked in Inbox is a line', () => {
  const client = world([card({ thread_id: 'inbox' })])
  client.store.setState({ statuses: {}, unread: {} })
  draw(client)
  expect(lines()).toHaveLength(1)
  expect(lines()[0]?.textContent).toContain('Inbox')
})
