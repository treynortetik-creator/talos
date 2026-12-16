// A bridge card a newer card replaced reads as replaced, not Expired, and a bridge card never offers "Ask again" (issue #1775).
import { screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { collapseLine } from '../../src/features/cards/logic.ts'
import { onCardUpdate } from '../../src/lib/socket-frames-cards.ts'
import type { FrameContext } from '../../src/lib/socket-frames-context.ts'
import { LiveCard, makeCard, renderWith, setup } from './helpers.tsx'

const OLD = '2020-01-01T00:00:00.000Z'

function apply(card: ReturnType<typeof makeCard>, frame: Record<string, unknown>) {
  let cards = [card]
  const ctx = {
    set: (fn: (s: { cards: typeof cards }) => { cards?: typeof cards }) => {
      cards = fn({ cards }).cards ?? cards
    },
    bumpSeq: () => {},
  } as unknown as FrameContext
  onCardUpdate(ctx, { type: 'card.update', card_id: card.id, ...frame } as never)
  return cards[0]
}

describe('a replaced bridge card (#1775)', () => {
  it('an expired update with reason superseded stores the card as replaced; a plain expiry stays expired', () => {
    const offer = makeCard({ kind: 'config' })
    expect(apply(offer, { state: 'expired', reason: 'superseded' })?.state).toBe('superseded')
    expect(apply(offer, { state: 'expired', reason: 'expired' })?.state).toBe('expired')
    expect(apply(offer, { state: 'expired' })?.state).toBe('expired')
  })

  it('a replaced bridge card says the newer card replaced it; an agent card keeps the draft words', () => {
    const now = Date.parse('2030-01-01T00:00:00.000Z')
    const line = (kind: string) => collapseLine(makeCard({ kind, state: 'superseded' }), { agent: 'Talos', nowMs: now })
    expect(line('config')).toBe('↻ Replaced by the newer card below')
    expect(line('email')).toBe('↻ Replaced by a newer draft')
  })

  it('an expired bridge card has no Ask again, and a replaced one has none either', () => {
    for (const state of ['expired', 'superseded']) {
      const card = makeCard({ kind: 'config', state, title: 'Dev cannot answer right now' })
      renderWith(<LiveCard id={card.id} />, setup({ cards: [card] })).unmount()
      const again = makeCard({ kind: 'config', state, expires_at: OLD })
      renderWith(<LiveCard id={again.id} />, setup({ cards: [again] }))
      expect(screen.queryByTestId('ask-again'), state).toBeNull()
    }
  })

  it('a bridge card past its expiry offers no Ask again, an expired agent card still does', () => {
    const bridge = makeCard({ kind: 'schedule', state: 'pending', expires_at: OLD })
    const { unmount } = renderWith(<LiveCard id={bridge.id} />, setup({ cards: [bridge] }))
    expect(screen.queryByTestId('ask-again')).toBeNull()
    unmount()
    const agent = makeCard({ kind: 'email', state: 'expired' })
    renderWith(<LiveCard id={agent.id} />, setup({ cards: [agent] }))
    expect(screen.queryByTestId('ask-again')).not.toBeNull()
  })
})
