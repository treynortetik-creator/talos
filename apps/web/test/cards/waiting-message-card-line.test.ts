// A waiting-message card (a `config` card the bridge makes) whose messages left it unread shows the bridge's own words in its one line,
// not "Changed" (issue #1798). The results are the ones router/thread-offers.ts sends.
import { describe, expect, it } from 'vitest'
import { collapseLine } from '../../src/features/cards/logic.ts'
import { makeCard } from './helpers.tsx'

const at = '2026-10-28T08:41:00.000Z'
const o = { agent: 'Talos', nowMs: Date.parse(at) + 60_000 }
const TEXTS = [
  'It was sent again.',
  "It is now waiting for packing's own session.",
  'Trip answered 1. 1 was sent again.',
]

describe('a waiting-message card nobody read says what became of it (#1798)', () => {
  for (const text of TEXTS) {
    for (const action of [undefined, 'primary', 'kill']) {
      it(`${text} (${action ?? 'no'} tap)`, () => {
        const card = makeCard({
          kind: 'config',
          state: 'failed',
          ...(action ? { resolution: { action, at, edited: false, payload_hash: 'sha256:x' } } : {}),
          result: { ok: false, ran: false, text, at },
        })
        expect(collapseLine(card, o)).toBe(`⚠ ${text}`)
      })
    }
  }
})
