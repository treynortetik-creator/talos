// A long unbroken revision note wraps inside the expanded decision card (#914).
import { fireEvent, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { LiveCard, makeCard, renderWith, setup } from './helpers.tsx'

describe('an expanded revision note', () => {
  it('wraps a filename with no break points', () => {
    const note = `Use file ${'w'.repeat(120)}.txt`
    const at = '2026-10-28T08:41:00.000Z'
    const card = makeCard({
      state: 'resolved',
      resolution: { action: 'revise', at, edited: false, payload_hash: 'sha256:x', note },
    })
    renderWith(<LiveCard id={card.id} />, setup({ cards: [card] }))
    fireEvent.click(screen.getByRole('button', { expanded: false }))
    const p = screen.getByText(`Note: ${note}`)
    expect(p.className).toContain('[overflow-wrap:anywhere]')
  })
})
