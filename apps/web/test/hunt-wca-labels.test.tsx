// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { CardView } from '../src/features/cards/CardView.tsx'
import { makeCard, renderWith, setup } from './cards/helpers.tsx'

const RLO = '\u202E'
describe('labels on a live card', () => {
  it('a field label shows a direction override as a token', () => {
    const card = makeCard({
      fields: [{ key: 'amount', label: `Amount${RLO}USD`, value: '40', editable: false, multiline: false }],
    })
    const { container } = renderWith(<CardView card={card} threadName="General" />, setup({ cards: [card] }))
    expect(container.textContent).not.toContain(RLO)
    expect(container.textContent).toContain('⟦U+202E⟧')
  })
  it('an editable field label is a token in its accessible name', () => {
    const card = makeCard({
      fields: [{ key: 'amount', label: `Amount${RLO}USD`, value: '40', editable: true, multiline: false }],
    })
    const { container } = renderWith(<CardView card={card} threadName="General" />, setup({ cards: [card] }))
    for (const el of container.querySelectorAll('[aria-label]'))
      expect(el.getAttribute('aria-label')).not.toContain(RLO)
  })
  it('a destination label shows a direction override as a token', () => {
    const card = makeCard({ destination: [{ label: `To${RLO}gnoW`, value: 'events@example.com' }] })
    const { container } = renderWith(<CardView card={card} threadName="General" />, setup({ cards: [card] }))
    expect(container.textContent).not.toContain(RLO)
  })
})
