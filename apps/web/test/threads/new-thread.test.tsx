// A new thread started from the phone or the Mac: its first message is never lost and never makes two threads.
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, expect, it } from 'vitest'
import { NewThreadScreen } from '../../src/features/threads/NewThreadScreen.tsx'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { ClientProvider, TalosClientError } from '../../src/lib/client.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

beforeEach(() => localStorage.clear())

it('a new thread: nothing is asked of an offline Mac, and one message makes one thread', async () => {
  const [client, device] = [setup({ macOffline: true }), createMemoryStorage()]
  const words = `ghp_${'aB3dEFg7H'.repeat(4)} Plan the garden party` // a made-up key first
  const before = client.store.getState().threads.length
  const patch = client.patchConfig
  const asked: Array<{ patch: Parameters<typeof patch>[0]; draft: unknown }> = []
  client.patchConfig = async (p) => {
    asked.push({ patch: p, draft: await device.get('drafts', '#new') })
    throw new TalosClientError('mac_offline') // the Mac went away after Send, before it answered
  }
  render(
    <StorageProvider storage={device}>
      <ClientProvider client={client}>
        <MemoryRouter initialEntries={['/new']}>
          <Routes>
            <Route path="/new" element={<NewThreadScreen />} />
            <Route path="/t/:thread" element={<ThreadScreen />} />
          </Routes>
        </MemoryRouter>
      </ClientProvider>
    </StorageProvider>,
  )
  await act(async () => {})
  const box = () => screen.getByLabelText<HTMLTextAreaElement>('Message')
  await userEvent.type(box(), `${words}{Enter}`)
  expect(asked).toHaveLength(0)
  screen.getByText('You can start a thread when your Mac is back.')
  act(() => client.setMacOnline(true))
  await userEvent.type(box(), '{Enter}')
  await waitFor(() => expect(box().value).toBe(words))
  await userEvent.type(box(), ' in May{Enter}')
  await waitFor(() => expect(asked[1]?.draft).toBe(`${words} in May`)) // kept until the thread is made
  await waitFor(() => expect(box().value).toBe(`${words} in May`))
  client.patchConfig = patch
  await act(() => patch(asked[0]?.patch ?? {})) // the Mac is back and takes the first request
  await userEvent.type(box(), '{Enter}')
  await screen.findByRole('heading', { name: 'Plan the garden party' }) // the key is in no name
  const state = () => client.store.getState()
  expect(state().threads).toHaveLength(before + 1)
  await waitFor(async () => expect(await device.get('drafts', '#new')).toBeUndefined())
  await waitFor(() => expect(state().messages.new_thread?.filter((m) => m.author === 'owner')).toHaveLength(1))
})
