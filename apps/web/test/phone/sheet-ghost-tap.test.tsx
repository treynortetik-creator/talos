// A double tap on Create thread: the first closes the sheet, the second lands on whatever is under it. On a phone that is the
// menu's Report a bug button, so the owner got an unrelated form. A tap right after a sheet closes must not reach it.
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'
import { PhoneChrome } from '../../src/features/phone/PhoneChrome.tsx'
import { usePhonePanel } from '../../src/features/phone/phoneStore.ts'
import { NewThread } from '../../src/features/threads/ThreadSettings.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

afterEach(() => {
  cleanup()
  usePhonePanel.setState({ open: null })
})

describe('a second tap after a sheet closes', () => {
  it('does not press a button in the phone menu underneath', async () => {
    window.matchMedia = ((q: string) => ({
      matches: q.includes('max-width'),
      media: q,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    })) as unknown as typeof window.matchMedia
    usePhonePanel.setState({ open: 'menu', path: '/', thread: null })
    renderWith(
      <>
        <PhoneChrome />
        <NewThread sheet={{ name: 'Heartbeat', onCreated: () => {} }} />
      </>,
      setup(),
      '/',
      '/',
    )
    await screen.findByTestId('phone-menu')
    fireEvent.click(screen.getByTestId('new-thread-bottom'))
    const sheet = await screen.findByTestId('thread-settings')
    await userEvent.click(within(sheet).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByTestId('thread-settings')).toBeNull()
    act(() => {
      fireEvent.click(screen.getByTestId('menu-bell'))
    })
    expect(usePhonePanel.getState().open).toBe('menu')
  })
})
