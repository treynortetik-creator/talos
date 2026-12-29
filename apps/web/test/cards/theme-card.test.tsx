import { bindingFrom, Card, configCardCandidate, payloadHash, STOCK_THEMES } from '@talos-app/protocol'
import { cleanup, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { CardView } from '../../src/features/cards/CardView.tsx'
import { renderWith, setup } from './helpers.tsx'

const paper = STOCK_THEMES.find((t) => t.name === 'paper') as (typeof STOCK_THEMES)[number]
function themeCard(value: unknown) {
  const card = Card.parse(
    configCardCandidate({
      cardId: 'c_01JBF3V7Q8K2M4N6P8R0S2T4V6',
      threadId: 'general',
      now: '2026-11-01T10:00:00.000Z',
      expiresAt: '2099-01-01T00:00:00.000Z',
      origin: 'chat',
      baseRev: 0,
      reason: 'you asked for dusk',
      changes: [{ path: 'theme', old: 'talos', new: value }],
    }),
  )
  card.payload_hash = payloadHash(bindingFrom(card))
  return card
}

afterEach(cleanup)

describe('the theme preview card', () => {
  it('a crafted draft cannot inject CSS: only typed token values reach style', async () => {
    const evil = { ...paper, light: { ...paper.light, '--accent': 'red; background: url(https://evil.example/x.png)' } }
    const card = themeCard(evil) // the card itself is only a display: the bridge would have refused this one
    renderWith(<CardView card={card} threadName="General" />, setup({ cards: [card] }))
    expect(await screen.findByText('This theme cannot be previewed.')).toBeTruthy()
    expect(screen.queryByTestId('theme-preview-sample')).toBeNull()
    expect(document.body.innerHTML).not.toContain('evil.example')
  })
})
