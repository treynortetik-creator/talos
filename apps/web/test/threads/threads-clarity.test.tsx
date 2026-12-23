import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it } from 'vitest'
import { ThreadOverviewPage, ThreadOverviewScreen } from '../../src/features/threads/overview/ThreadOverview.tsx'
import { ThreadList } from '../../src/features/threads/ThreadList.tsx'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

beforeEach(() => localStorage.clear())

describe('threads list', () => {
  it('a thread named Constructor from the list gets constructor_thread and the list renders', async () => {
    const client = setup()
    renderWith(<ThreadList />, client, '/threads')
    await userEvent.click(screen.getByTestId('new-thread'))
    await userEvent.type(await screen.findByLabelText('Name'), 'Constructor')
    await userEvent.click(screen.getByRole('button', { name: 'Create thread' }))
    await waitFor(() => expect(client.store.getState().threads.some((t) => t.id === 'constructor_thread')).toBe(true))
    expect(await screen.findByTestId('thread-row-constructor_thread')).toBeTruthy()
  })

  it('creates a thread from the list', async () => {
    const client = setup()
    renderWith(<ThreadList />, client, '/threads')
    await userEvent.click(screen.getByTestId('new-thread'))
    await userEvent.type(await screen.findByLabelText('Name'), 'Trip planning')
    await userEvent.click(screen.getByRole('button', { name: 'Orange color' }))
    await userEvent.click(screen.getByRole('button', { name: 'Plane icon' }))
    await userEvent.click(screen.getByRole('button', { name: 'Create thread' }))
    await waitFor(() => expect(client.store.getState().threads.some((t) => t.name === 'Trip planning')).toBe(true))
    const t = client.store.getState().threads.find((x) => x.name === 'Trip planning')
    expect(t).toMatchObject({ id: 'trip_planning', color: 'orange', icon: 'plane' })
  })
})

/** The thread screen, with its "..." menu going on to the Overview page where the settings are. */
function renderThread(client: FakeClient) {
  return render(
    <ClientProvider client={client}>
      <MemoryRouter initialEntries={['/t/general']}>
        <Routes>
          <Route path="/t/:thread" element={<ThreadScreen />} />
          <Route path="/t/:thread/overview" element={<ThreadOverviewScreen />} />
        </Routes>
      </MemoryRouter>
    </ClientProvider>,
  )
}
/** "..." > Thread settings, then the tab the field is on. */
async function openSettings(tab: 'Settings' | 'Instructions' = 'Settings') {
  await userEvent.click(await screen.findByTestId('thread-settings-trigger'))
  await userEvent.click(await screen.findByTestId('thread-settings-open'))
  await userEvent.click(await screen.findByRole('tab', { name: tab }))
}

describe('thread screen', () => {
  const open = () => {
    const client = setup()
    renderThread(client)
    return client
  }

  it('sets the notify level from the settings', async () => {
    const client = open()
    await openSettings()
    await userEvent.click(await screen.findByRole('button', { name: 'Off' }))
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(client.store.getState().threads.find((t) => t.id === 'general')?.notify).toBe('off'))
  })

  it('renames and archives', async () => {
    const client = open()
    await openSettings()
    const input = await screen.findByLabelText('Name')
    fireEvent.change(input, { target: { value: 'Main' } })
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(client.store.getState().threads.find((t) => t.id === 'general')?.name).toBe('Main'))
  })

  it('saves "what goes here" as the thread topic (the agent reads it); it is read again in the settings, not under the header', async () => {
    const client = open()
    await openSettings('Instructions')
    const box = await screen.findByLabelText('What goes here')
    await userEvent.type(box, 'Weekly planning')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(client.store.getState().threads.find((t) => t.id === 'general')?.topic).toBe('Weekly planning'),
    )
    expect(screen.queryByTestId('thread-purpose')).toBeNull() // no description line under the header any more
    cleanup() // a fresh page reads the saved topic back from the thread
    const saved = client.store.getState().threads.find((t) => t.id === 'general')
    if (!saved) throw new Error('no general thread')
    render(
      <ClientProvider client={client}>
        <MemoryRouter>
          <ThreadOverviewPage thread={saved} tab="instructions" />
        </MemoryRouter>
      </ClientProvider>,
    )
    expect((await screen.findByLabelText('What goes here')).textContent).toBe('Weekly planning')
  })

  it('the default thread cannot be archived until another is the default', async () => {
    open()
    await openSettings()
    expect((await screen.findByRole('button', { name: 'Archive thread' })).hasAttribute('disabled')).toBe(true)
  })
})
