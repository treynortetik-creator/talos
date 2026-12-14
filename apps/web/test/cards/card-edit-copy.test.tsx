import { fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LiveCard, makeCard, renderWith, setup } from './helpers.tsx'

let written: string[]
beforeEach(() => {
  written = []
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: vi.fn(async (t: string) => void written.push(t)) },
  })
})
afterEach(() => Reflect.deleteProperty(navigator, 'clipboard'))

describe('CardView: Copy while editing', () => {
  it('copies the body currently visible in the editor, not the original', async () => {
    const card = makeCard()
    renderWith(<LiveCard id={card.id} />, setup({ cards: [card] }))
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }))
    const changed = 'Updated release notes 🌙 שלום'
    const box = screen.getByRole('textbox', { name: 'Message body' })
    fireEvent.change(box, { target: { value: changed } })
    await userEvent.click(screen.getByRole('button', { name: 'More' }))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Copy' }))
    await waitFor(() => expect(written.length).toBe(1))
    expect(written[0]).toContain(changed)
    expect(written[0]).not.toContain('thanks for holding the room')
  })
})
