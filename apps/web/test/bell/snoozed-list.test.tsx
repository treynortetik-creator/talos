// Snooze in the bell: for how long is asked in the line's own menu, and everything snoozed, wherever it was snoozed, waits
// behind one line at the bottom, uncounted, each with the time it comes back and a way to bring it back now.
import type { InboxItemT } from '@talos-app/protocol'
import { act, cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { BellList } from '../../src/features/bell/BellList.tsx'
import { useBellStore } from '../../src/features/bell/store.ts'
import { loadSnoozed, saveSnoozed } from '../../src/features/home/snooze.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { at, card, world } from './world.tsx'

const HOUR = 3_600_000

beforeEach(() => {
  localStorage.clear()
  useBellStore.setState({ open: 'side', ghosts: [], opened: new Set() })
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const draw = (client: FakeClient) =>
  render(
    <ClientProvider client={client}>
      <MemoryRouter>
        <BellList />
      </MemoryRouter>
    </ClientProvider>,
  )
const counted = () => document.querySelectorAll('[data-bell-line]').length
const press = (user: ReturnType<typeof userEvent.setup>, name: string | RegExp) =>
  user.click(screen.getByRole('button', { name }))

const inboxItem = (over: Partial<InboxItemT> = {}): InboxItemT =>
  ({
    id: 'e_parcel',
    source: 'mail',
    title: 'Parcel notice',
    summary: 'It waits at the desk.',
    ts: new Date(Date.now() - HOUR).toISOString(),
    state: 'snoozed',
    snooze_until: new Date(Date.now() + 3 * HOUR).toISOString(),
    ...over,
  }) as unknown as InboxItemT

it('the menu asks for how long, and the picked time is the one kept', async () => {
  const user = userEvent.setup()
  const c = card()
  draw(world([c]))
  await press(user, `More actions for ${c.title}`)
  await press(user, 'Snooze')
  // the choices stand in the menu's place, and nothing is snoozed before one is taken
  expect(screen.queryByRole('button', { name: 'Snooze' })).toBeNull()
  expect(loadSnoozed(Date.now()).size).toBe(0)
  await press(user, /^Tomorrow morning/)
  const until = loadSnoozed(Date.now()).get(c.id) ?? 0
  expect(until - Date.now()).toBeGreaterThan(HOUR)
  expect(screen.getByText(/^Snoozed until /)).toBeTruthy()
})

it('one list holds the card, the thread and the inbox item, and counts none of them', async () => {
  const user = userEvent.setup()
  const c = card({ title: 'Book the hall' })
  const now = Date.now()
  saveSnoozed(
    new Map([
      [c.id, now + 2 * HOUR],
      ['bills', now + HOUR],
    ]),
    now,
  )
  const client = world([c])
  client.store.setState((s) => ({ ...s, inbox: [inboxItem()] }))
  draw(client)
  expect(counted()).toBe(0)
  await press(user, 'Snoozed (3)')
  expect(counted()).toBe(0)
  // soonest back first
  expect(screen.getAllByRole('button', { name: /^Bring back now: / }).map((b) => b.getAttribute('aria-label'))).toEqual(
    ['Bills is waiting for you', 'Book the hall', 'Parcel notice'].map((t) => `Bring back now: ${t}`),
  )
  expect(screen.getAllByText(/^Back /)).toHaveLength(3)
})

it('Bring back now: a card and a thread are lines again at once', async () => {
  const user = userEvent.setup()
  const c = card({ title: 'Book the hall' })
  const now = Date.now()
  saveSnoozed(new Map([c.id, 'bills'].map((id) => [id, now + HOUR])), now)
  draw(world([c]))
  await press(user, 'Snoozed (2)')
  await press(user, 'Bring back now: Book the hall')
  expect(counted()).toBe(1)
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'More actions for Book the hall' }))
  await press(user, 'Bring back now: Bills is waiting for you')
  expect(counted()).toBe(2)
  expect(screen.queryByText(/^Snoozed \(/)).toBeNull()
  expect(loadSnoozed(Date.now()).size).toBe(0)
})

it('a thread snoozed for one question shows its next one at once, and the same one stays away', async () => {
  const user = userEvent.setup()
  const client = world()
  const ask = (label: string, min: number) =>
    act(() =>
      client.store.setState((s) => ({
        ...s,
        statuses: { ...s.statuses, bills: { thread_id: 'bills', state: 'needs_you', since: at(min), label } },
      })),
    )
  ask('Which hall?', 30)
  draw(client)
  await press(user, 'More actions for Bills is waiting for you')
  await press(user, 'Snooze')
  await press(user, /^Tomorrow morning/)
  // the same question, sent again
  ask('Which hall?', 30)
  expect(counted()).toBe(0)
  ask('Pay the deposit?', 1)
  expect(counted()).toBe(1)
  expect(screen.getByText('Pay the deposit?')).toBeTruthy()
  expect(screen.queryByText(/^Snoozed/)).toBeNull()
  // the new one can be snoozed too, and Undo brings it back
  await press(user, 'More actions for Bills is waiting for you')
  await press(user, 'Snooze')
  await press(user, /^Tomorrow morning/)
  expect(counted()).toBe(0)
  await press(user, /^Undo for /)
  expect(counted()).toBe(1)
  expect(loadSnoozed(Date.now()).size).toBe(0)
})

it('a card about to run out says so in the choices, and one with under six minutes left has no Snooze', async () => {
  const user = userEvent.setup()
  const soon = card({ title: 'Soon', expires_at: new Date(Date.now() + 20 * 60_000).toISOString() })
  const last = card({ title: 'Last call', expires_at: new Date(Date.now() + 5.5 * 60_000).toISOString() })
  draw(world([soon, last]))
  expect(screen.queryByRole('button', { name: 'More actions for Last call' })).toBeNull()
  await press(user, 'More actions for Soon')
  await press(user, 'Snooze')
  expect(screen.getByText(/^This request runs out, so it comes back/)).toBeTruthy()
  expect(within(screen.getByRole('group', { name: 'Snooze' })).queryByRole('button', { name: /^Tomorrow/ })).toBeNull()
})
