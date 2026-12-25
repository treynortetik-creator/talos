// The set-up card on the main thread's own screen: drawn once, and gone for good once dismissed.
import { act, cleanup, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Route, Routes } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { usePushState } from '../../src/features/pwa/push.ts'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { getPlatform } from '../../src/lib/platform.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

beforeEach(() => {
  localStorage.clear()
  Element.prototype.scrollIntoView = vi.fn()
  vi.stubGlobal('matchMedia', (q: string) => ({
    matches: false,
    media: q,
    addEventListener() {},
    removeEventListener() {},
  }))
  // a browser that has not been asked about notifications yet
  vi.spyOn(getPlatform().push, 'permission').mockReturnValue('default')
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  usePushState.setState({ permission: 'default', off: false, refreshFailed: false, busy: false, message: null })
})

const open = (thread: string, client = setup({ cards: [] })) =>
  renderWith(
    <Routes>
      <Route path="t/:thread" element={<ThreadScreen />} />
    </Routes>,
    client,
    `/t/${thread}`,
  )

it('the main thread shows the notification card once, and Not now takes it away for good', async () => {
  const client = setup({ cards: [] })
  open('general', client)
  expect(await screen.findByTestId('thread-screen')).toBeTruthy()
  expect(screen.queryByTestId('setup-card')).toBeNull() // not before the owner's first message
  await act(async () => void (await client.sendMessage({ threadId: 'general', text: 'Plan my day' })))
  expect(await screen.findAllByTestId('setup-card')).toHaveLength(1)
  await userEvent.click(screen.getByRole('button', { name: 'Not now' }))
  expect(screen.queryByTestId('setup-card')).toBeNull()
  cleanup()
  open('general', client)
  expect(await screen.findByTestId('thread-screen')).toBeTruthy()
  expect(screen.queryByTestId('setup-card')).toBeNull()
})

it('a trouble notice is at the top of the main thread', async () => {
  const client = setup({ cards: [] })
  client.store.setState((s) => ({ ...s, connection: 'offline' }))
  renderWith(
    <Routes>
      <Route path="t/:thread" element={<ThreadScreen />} />
    </Routes>,
    client,
    '/t/general',
  )
  expect(await screen.findByText(/You're offline/)).toBeTruthy()
})
