import { describe, expect, it } from 'vitest'
import { badgeCount, bindingFrom, Card, payloadHash } from '../src/index.ts'

const card = Card.parse({
  id: 'c_01JBF3V7Q8K2M4N6P8R0S2T401',
  thread_id: 'general',
  kind: 'generic',
  title: 'T',
  destination: [],
  body_format: 'plain',
  primary_label: 'Yes',
  kill_label: 'No',
  risk: 'low',
  origin: 'chat',
  allow_edit: false,
  allow_revise: false,
  expires_at: '2026-10-28T18:00:00.000Z',
  fields: [],
  attachments: [],
  payload: {},
  payload_hash: `sha256:${'0'.repeat(64)}`,
  state: 'pending',
  created_at: '2026-10-28T15:00:00.000Z',
})
const signed = { ...card, payload_hash: payloadHash(bindingFrom(card)) }
const now = Date.parse('2026-10-28T16:00:00.000Z')

describe('badgeCount leaves out an altered card', () => {
  it('counts a card that matches its hash, not one that was changed', () => {
    expect(badgeCount({ cards: [signed], unread: {}, threads: [] }, now)).toBe(1)
    expect(
      badgeCount({ cards: [{ ...signed, title: 'Something else' } as typeof signed], unread: {}, threads: [] }, now),
    ).toBe(0)
  })
})
