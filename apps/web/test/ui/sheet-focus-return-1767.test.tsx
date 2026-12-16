// #1767: closing a sheet puts focus back on the control that opened it, with the keyboard ring forced when the keyboard
// opened it. jsdom paints no :focus-visible, so the ring itself is not proven: only where focus goes and the focus() call.
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Sheet, SheetContent, SheetTitle } from '../../src/ui/sheet.tsx'

function Host({ onCloseAutoFocus }: { onCloseAutoFocus?: (e: Event) => void }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open library
      </button>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent aria-describedby={undefined} {...(onCloseAutoFocus ? { onCloseAutoFocus } : {})}>
          <SheetTitle>Library</SheetTitle>
          <button type="button">Inside</button>
        </SheetContent>
      </Sheet>
    </>
  )
}

afterEach(cleanup)

describe('sheet returns focus to its opener (#1767)', () => {
  it('Escape after a keyboard open lands on the opener and asks for a visible ring', async () => {
    const user = userEvent.setup()
    render(<Host />)
    const opener = screen.getByRole('button', { name: 'Open library' })
    await user.tab()
    expect(document.activeElement).toBe(opener)
    // jsdom has no :focus-visible: say the keyboard ring was showing when the sheet opened
    vi.spyOn(opener, 'matches').mockImplementation((q) => q === ':focus-visible')
    const focus = vi.spyOn(opener, 'focus')
    await user.keyboard('{Enter}')
    expect(screen.getByRole('dialog')).toBeTruthy()
    await user.keyboard('{Escape}')
    await vi.waitFor(() => expect(document.activeElement).toBe(opener))
    expect(focus).toHaveBeenCalledWith({ focusVisible: true })
  })

  it('a pointer open does not force a ring on return, but focus still returns', async () => {
    const user = userEvent.setup()
    render(<Host />)
    const opener = screen.getByRole('button', { name: 'Open library' })
    const focus = vi.spyOn(opener, 'focus')
    await user.click(opener)
    await user.keyboard('{Escape}')
    await vi.waitFor(() => expect(document.activeElement).toBe(opener))
    expect(focus).not.toHaveBeenCalledWith({ focusVisible: true })
  })

  it('a caller that prevents the default focus return keeps control', async () => {
    const user = userEvent.setup()
    render(<Host onCloseAutoFocus={(e) => e.preventDefault()} />)
    const opener = screen.getByRole('button', { name: 'Open library' })
    await user.tab()
    const focus = vi.spyOn(opener, 'focus')
    await user.keyboard('{Enter}')
    await user.keyboard('{Escape}')
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(focus).not.toHaveBeenCalledWith({ focusVisible: true })
  })
})
