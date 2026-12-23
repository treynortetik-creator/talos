// Inbox and the bell. Unread in Inbox is not waiting: it shows on the Inbox row only. A card asked there is a line like
// any other thread's. Inbox is a system thread, so a "waiting" status on it alone makes no line.
import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { BellList } from '../../src/features/bell/BellList.tsx'
import { useBellStore } from '../../src/features/bell/store.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { card, world } from './world.tsx'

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

it('unread in Inbox is not in the bell', () => {
  const client = world()
  client.store.setState({ statuses: {}, unread: { inbox: 3 } })
  draw(client)
  expect(screen.getByText('Nothing is waiting for you.')).toBeTruthy()
  expect(lines()).toHaveLength(0)
})

it('a card asked in Inbox is a line', () => {
  const client = world([card({ thread_id: 'inbox' })])
  client.store.setState({ statuses: {}, unread: {} })
  draw(client)
  expect(lines()).toHaveLength(1)
  expect(lines()[0]?.textContent).toContain('Inbox')
})
