// Issue #1767 (keyboard): a card's overflow button names its card, and focus lands on the card's status line when the
// card resolves. jsdom paints no :focus-visible, so these check document.activeElement and labels, not the ring.

import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { armed } from '../helpers/arm.ts'
import { LiveCard, makeCard, renderWith, setup } from './helpers.tsx'

describe('card keyboard focus (#1767)', () => {
  it('the thread does not scroll to the answered card, which would take the cards still waiting off the screen (#1769)', async () => {
    const card = makeCard()
    const client = setup({ cards: [card] })
    const focus = vi.spyOn(HTMLElement.prototype, 'focus')
    renderWith(<LiveCard id={card.id} />, client)
    await userEvent.click(armed(screen.getByRole('button', { name: 'Kill draft' })))
    await waitFor(() => expect(document.activeElement?.hasAttribute('data-card-status')).toBe(true))
    const status = focus.mock.contexts.indexOf(document.activeElement)
    const how = focus.mock.calls[status]
    focus.mockRestore()
    expect(how).toEqual([{ preventScroll: true }])
  })
})
