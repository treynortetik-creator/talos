// A long unbroken attachment name must stay inside the card at phone width (#1227).
import { screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { CardView } from '../../src/features/cards/CardView.tsx'
import { makeCard, renderWith, setup } from './helpers.tsx'

describe('a long attachment name', () => {
  it('can shrink and break inside its chip, and the full name stays reachable', () => {
    const name = `report-${'w'.repeat(120)}.txt`
    const card = makeCard({
      attachments: [
        {
          media_id: 'md_01J00000000000000000000000',
          kind: 'file',
          role: 'attachment',
          name,
          mime: 'text/plain',
          size: 14,
          sha256: 'a'.repeat(64),
        },
      ] as never,
    })
    renderWith(<CardView card={card} threadName="General" />, setup({ cards: [card] }))
    const nameEl = screen.getByTitle(name)
    expect(nameEl.className).toContain('min-w-0')
    expect(nameEl.className).toContain('[overflow-wrap:anywhere]')
    const chip = screen.getByRole('listitem')
    expect(chip.className).toContain('max-w-full')
    expect(chip.textContent).toContain(name)
  })
})
