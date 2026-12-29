import { act, cleanup, render, screen } from '@testing-library/react'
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
