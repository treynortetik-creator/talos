// The phone's way in: the menu row carries the same number, and opens the popup under the header.
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useBellStore } from '../../src/features/bell/store.ts'
import { PhoneChrome } from '../../src/features/phone/PhoneChrome.tsx'
import { usePhonePanel } from '../../src/features/phone/phoneStore.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { makeCard, setup } from '../cards/helpers.tsx'

beforeEach(() => {
  localStorage.clear()
  useBellStore.setState({ open: null, ghosts: [], opened: new Set() })
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('max-width'),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }))
})
afterEach(() => {
  cleanup()
  usePhonePanel.getState().set(null)
  vi.unstubAllGlobals()
})

it('the menu row, the popup and the thread mark agree, and Escape closes the popup', async () => {
  const user = userEvent.setup()
  const client = setup({ cards: [makeCard()] })
  client.store.setState((s) => ({ ...s, statuses: {}, unread: {}, workers: undefined }))
  usePhonePanel.getState().set('menu')
  render(
    <ClientProvider client={client}>
      <MemoryRouter>
        <PhoneChrome />
      </MemoryRouter>
    </ClientProvider>,
  )
  const row = screen.getByRole('button', { name: 'Waiting for you, 1' })
  expect(screen.getByRole('img', { name: '1 waiting for you' })).toBeTruthy()
  await user.click(row)
  const panel = await screen.findByTestId('bell-panel')
  expect(panel.querySelectorAll('[data-bell-line]')).toHaveLength(1)
  await waitFor(() => expect(panel.contains(document.activeElement)).toBe(true))
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByTestId('bell-panel')).toBeNull())
})
