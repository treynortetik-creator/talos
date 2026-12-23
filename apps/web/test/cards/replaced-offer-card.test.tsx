// A bridge card a newer card replaced reads as replaced, not Expired, and a bridge card never offers "Ask again" (issue #1775).
import { screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { collapseLine } from '../../src/features/cards/logic.ts'
import { LiveCard, makeCard, renderWith, setup } from './helpers.tsx'

const OLD = '2020-01-01T00:00:00.000Z'

describe('a replaced bridge card (#1775)', () => {
  it('a replaced bridge card says the newer card replaced it; an agent card keeps the draft words', () => {
    const now = Date.parse('2030-01-01T00:00:00.000Z')
    const line = (kind: string) => collapseLine(makeCard({ kind, state: 'superseded' }), { agent: 'Talos', nowMs: now })
    expect(line('config')).toBe('↻ Replaced by the newer card below')
    expect(line('email')).toBe('↻ Replaced by a newer draft')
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
