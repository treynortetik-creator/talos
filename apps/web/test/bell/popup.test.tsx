// What happens to the popup's lines under the finger.
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { clearLocalData } from '../../src/features/auth/session.ts'
import { BellButton } from '../../src/features/bell/BellButton.tsx'
import { useBellStore } from '../../src/features/bell/store.ts'
import { useAnnounceBell, useBell } from '../../src/features/bell/useBell.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { at, world } from './world.tsx'

beforeEach(() => {
  localStorage.clear()
  useBellStore.setState({ open: null, ghosts: [], opened: new Set() })
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function Host() {
  const { lines } = useBell()
  useAnnounceBell(lines.length)
  return <BellButton count={lines.length} />
}
const show = (client: FakeClient) =>
  render(
    <ClientProvider client={client}>
      <MemoryRouter>
        <Host />
      </MemoryRouter>
    </ClientProvider>,
  )
const button = (n: number) => screen.getByRole('button', { name: `Waiting for you, ${n}` })
const act_ = async (user: ReturnType<typeof userEvent.setup>, title: string, what: string) => {
  await user.click(screen.getByRole('button', { name: `More actions for ${title}` }))
  await user.click(screen.getByRole('button', { name: what }))
  if (what === 'Snooze') await user.click(screen.getByRole('button', { name: /^In an hour/ }))
}
const BILLS = 'Bills is waiting for you'
const message = (seq: number) => ({ id: `m${seq}`, seq, thread_id: 'bills' }) as never

it('Mark done reads only up to what was there at the tap', async () => {
  const user = userEvent.setup()
  const client = world()
  client.store.setState((s) => ({ ...s, messages: { bills: [message(5)] } }))
  const read = vi.spyOn(client, 'markThreadRead')
  show(client)
  await user.click(button(1))
  await act_(user, BILLS, 'Mark done')
  act(() => {
    client.store.setState((s) => ({ ...s, messages: { bills: [message(5), message(9)] } }))
  })
  await user.keyboard('{Escape}')
  await waitFor(() => expect(read).toHaveBeenCalled())
  expect(read.mock.calls).toEqual([['bills', 5, { unreadThen: 0 }]])
})

it('sign-out drops the Undo rows, and nothing marked done is sent', async () => {
  const user = userEvent.setup()
  const client = world()
  const done = vi.spyOn(client, 'markThreadDone')
  const view = show(client)
  await user.click(button(1))
  await act_(user, BILLS, 'Mark done')
  await act(async () => {
    await clearLocalData({ clear: async () => {} } as never).catch(() => {})
  })
  view.unmount()
  expect(useBellStore.getState().ghosts).toEqual([])
  expect(done).not.toHaveBeenCalled()
})

const waitSince = (client: FakeClient, since: string | null) =>
  act(() => {
    client.store.setState((s) => ({
      ...s,
      statuses: (since
        ? { bills: { thread_id: 'bills', state: 'needs_you', label: 'Which day?', since } }
        : {}) as typeof s.statuses,
    }))
  })

it('a new wait after Mark done is shown and counted at once, and the old mark is sent', async () => {
  const user = userEvent.setup()
  const client = world()
  const done = vi.spyOn(client, 'markThreadDone')
  show(client)
  await user.click(button(1))
  await act_(user, BILLS, 'Mark done')
  button(0)
  waitSince(client, at(1))
  button(1)
  expect(document.querySelectorAll('[data-bell-line]')).toHaveLength(1)
  expect(screen.queryByRole('button', { name: `Undo for ${BILLS}` })).toBeNull()
  expect(done.mock.calls).toEqual([['bills', at(60)]])
  await waitFor(() =>
    expect(document.activeElement).toBe(screen.getByRole('button', { name: `More actions for ${BILLS}` })),
  )
  await user.keyboard('{Escape}')
  expect(done).toHaveBeenCalledTimes(1)
  button(1)
})
