// A double tap on an Inbox row: the first tap opens the detail sheet, the second lands on the same spot, which is now the
// sheet's backdrop. That stray second tap must not dismiss the sheet; a later, deliberate tap outside still does.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { InboxScreen } from '../../src/features/inbox/InboxScreen.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { makeItem, setup } from '../cards/helpers.tsx'

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  Element.prototype.scrollIntoView = vi.fn()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

const tapOutside = () => {
  const overlay = document.querySelector('[data-state="open"].fixed.inset-0') ?? document.body
  fireEvent.pointerDown(overlay)
  fireEvent.pointerUp(overlay)
  fireEvent.click(overlay)
}

describe('inbox detail sheet and a double tap', () => {
  it('stays open when a second tap lands right after the first opened it', async () => {
    const client = setup({ inbox: [makeItem({ title: 'Invoice question' })] })
    render(
      <ClientProvider client={client}>
        <MemoryRouter>
          <InboxScreen />
        </MemoryRouter>
      </ClientProvider>,
    )
    const row = await screen.findByRole('button', { name: /Invoice question/ })
    fireEvent.click(row)
    await screen.findByRole('dialog')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50)
    })
    tapOutside()
    expect(screen.queryByRole('dialog')).not.toBeNull()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })
    tapOutside()
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
