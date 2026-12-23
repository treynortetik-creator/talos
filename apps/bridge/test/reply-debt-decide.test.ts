// The turn-end rule (reply-debt-decide.ts): nothing, wait, one more pass, or the row. Made-up thread names and words.
import { describe, expect, test } from 'bun:test'
import type { Debt } from '../src/reply-debt.ts'
import { decideAtTurnEnd, type TurnEnd } from '../src/reply-debt-decide.ts'

const row = (id: string, over: Partial<Debt> = {}): Debt => ({
  message_id: id,
  session: 'main',
  thread_id: 'boats',
  at: 1,
  state: 'open',
  nudged_at: null,
  preview: 'Is the boat booked?',
  ...over,
})
const end = (over: Partial<TurnEnd> = {}): TurnEnd => ({
  owed: [row('m_1')],
  real: true,
  asked: false,
  ownerStopped: false,
  archived: () => false,
  superseded: false,
  held: false,
  ...over,
})

describe('decideAtTurnEnd', () => {
  test('a real end with a message read and not answered: one more pass, naming it', () => {
    expect(decideAtTurnEnd(end())).toEqual({ kind: 'nudge', ids: ['m_1'] })
  })
  test('an empty lifecycle result or a failed result is not an end: nothing, the rows stay', () => {
    expect(decideAtTurnEnd(end({ real: false }))).toEqual({ kind: 'none' })
  })
  test('a sub-agent or awaited task still running: wait', () => {
    expect(decideAtTurnEnd(end({ held: true }))).toEqual({ kind: 'wait' })
  })
  test('the owner stopped the turn: given up, no nudge', () => {
    expect(decideAtTurnEnd(end({ ownerStopped: true }))).toEqual({ kind: 'abandon', ids: ['m_1'] })
    // the aborted result a Stop leaves is not a real end, and still gives the debt up (else the next turn's end would nudge for it)
    expect(decideAtTurnEnd(end({ ownerStopped: true, real: false }))).toEqual({ kind: 'abandon', ids: ['m_1'] })
  })
  test('an ask card raised in the turn is an answer', () => {
    expect(decideAtTurnEnd(end({ asked: true }))).toEqual({ kind: 'answered', ids: ['m_1'] })
  })
  test('after the one more pass the same message gives the row, never a second nudge', () => {
    const d = decideAtTurnEnd(end({ owed: [row('m_1', { state: 'nudged' })] }))
    expect(d).toEqual({ kind: 'row', ids: ['m_1'] })
  })
  test('a message read during the pass is rowed with the nudged one, never left without either (R1-5)', () => {
    const owed = [row('m_1', { state: 'nudged' }), row('m_2')]
    expect(decideAtTurnEnd(end({ owed }))).toEqual({ kind: 'row', ids: ['m_1', 'm_2'] })
  })
})
