// A long unbroken card title must wrap inside the card so the More button stays on a phone-sized screen (#845).
import { screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { CardView } from '../../src/features/cards/CardView.tsx'
import { makeCard, renderWith, setup } from './helpers.tsx'

describe('a long card title', () => {
  it('can shrink and break inside its flex row, so More is not pushed off screen', () => {
    const title = `release-${'abcdef0123456789'.repeat(6)}`
    const card = makeCard({ title })
    renderWith(<CardView card={card} threadName="General" />, setup({ cards: [card] }))
    const h3 = screen.getByRole('heading', { name: title })
    expect(h3.className).toContain('min-w-0')
    expect(h3.className).toMatch(/break-words|\[overflow-wrap:anywhere\]/)
  })
})
