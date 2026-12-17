// A label with a hidden character is drawn as a longer visible token, so its column is sized from what is drawn and may
// wrap, never run over the value beside it.
import { screen } from '@testing-library/react'
import { expect, it } from 'vitest'
import { CardView } from '../../src/features/cards/CardView.tsx'
import { makeCard, renderWith, setup } from './helpers.tsx'

const show = (over: Record<string, unknown>) => {
  const card = makeCard(over)
  renderWith(<CardView card={card} threadName="General" />, setup({ cards: [card] }))
}

it('a destination label that only becomes long once its hidden character is shown gets the wide column', () => {
  show({ destination: [{ label: 'To​', value: 'events@example.com' }], fields: [] })
  const dt = screen.getByText('To⟦U+200B⟧').closest('dt')
  expect(dt?.className).toContain('w-24')
  expect(dt?.className).not.toContain('w-12')
})

it('a plain short label keeps the narrow column', () => {
  show({ destination: [{ label: 'To', value: 'events@example.com' }], fields: [] })
  expect(screen.getByText('To').closest('dt')?.className).toContain('w-12')
})

it('destination and field labels may break inside a long token instead of overflowing', () => {
  show({
    destination: [{ label: 'To​', value: 'events@example.com' }],
    fields: [{ key: 'subject', label: 'Subj​​', value: 'x', editable: false, multiline: false }],
  })
  expect(screen.getByText('To⟦U+200B⟧').closest('dt')?.className).toContain('[overflow-wrap:anywhere]')
  expect(screen.getByText('Subj⟦U+200B⟧⟦U+200B⟧').closest('dt')?.className).toContain('[overflow-wrap:anywhere]')
})
