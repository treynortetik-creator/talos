// Issue #1767 (keyboard): a card's overflow button names its card, and focus lands on the card's status line when the
// card resolves. jsdom paints no :focus-visible, so these check document.activeElement and labels, not the ring.

import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { armed } from '../helpers/arm.ts'
import { LiveCard, makeCard, renderWith, setup } from './helpers.tsx'

describe('card keyboard focus (#1767)', () => {
  it('the overflow button is named for its card, so two cards are told apart', () => {
    const a = makeCard({ title: 'Reply to Maria' })
    const b = makeCard({ title: 'Book the venue' })
    const client = setup({ cards: [a, b] })
    renderWith(
      <>
        <LiveCard id={a.id} />
        <LiveCard id={b.id} />
      </>,
      client,
    )
    expect(screen.getByRole('button', { name: 'More actions for Reply to Maria' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'More actions for Book the venue' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'More' })).toBeNull()
  })

  it('declining a card with the keyboard moves focus to the card status, not to the page', async () => {
    const card = makeCard()
    const client = setup({ cards: [card] })
    renderWith(<LiveCard id={card.id} />, client)
    const kill = screen.getByRole('button', { name: 'Kill draft' })
    armed(kill).focus()
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(screen.getByTestId('collapse-line')).toBeTruthy())
    const status = screen.getByTestId('collapse-line').closest('button')
    expect(status).toBeTruthy()
    expect(document.activeElement).toBe(status)
  })

  it('a card resolving while focus is elsewhere does not steal it', async () => {
    const card = makeCard()
    const client = setup({ cards: [card] })
    renderWith(
      <>
        <input aria-label="elsewhere" />
        <LiveCard id={card.id} />
      </>,
      client,
    )
    const other = screen.getByRole('textbox', { name: 'elsewhere' })
    other.focus()
    client.store.setState((s) => ({
      ...s,
      cards: s.cards.map((c) => ({
        ...c,
        state: 'done' as const,
        resolution: { action: 'kill', at: '2030-01-01T08:41:00.000Z', edited: false, payload_hash: 'sha256:x' },
      })),
    }))
    await waitFor(() => expect(screen.getByTestId('collapse-line')).toBeTruthy())
    expect(document.activeElement).toBe(other)
  })
})
