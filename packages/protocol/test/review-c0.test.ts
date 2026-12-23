// Adversarial review of PR #32 (Claude Code C0). Each `it` here is a bug the review found; it FAILS on feat/cc-c0 and
// passes once the fix lands. See the review file for the reasoning and sources.
import { describe, expect, it } from 'vitest'
import { CardResolveFrame, newUlid, SessionControlFrame } from '../src/index.ts'

const NOW = Date.parse('2026-10-29T12:00:00.000Z')
const AT = new Date(NOW).toISOString()

describe('what stays when the config-side step-up goes (SETTINGS-MAP O3)', () => {
  const assertion = { credential_id: 'abc', authenticator_data: 'abc', client_data_json: 'abc', signature: 'abc' }
  const owner = { device_id: 'd_abcdefghijklmnopqrst', osig: 'a'.repeat(86) }
  it('card.resolve and session.control still carry a StepupAssertion', () => {
    const card = {
      v: 1,
      type: 'card.resolve',
      id: newUlid(),
      ts: AT,
      card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4V6',
      action: 'primary',
      payload_hash: `sha256:${'0'.repeat(64)}`,
      ...owner,
    }
    expect(CardResolveFrame.safeParse({ ...card, stepup: assertion }).success).toBe(true)
    const control = {
      v: 1,
      type: 'session.control',
      id: newUlid(),
      ts: AT,
      control_id: newUlid(),
      thread_id: 'general',
      action: 'compact',
      ...owner,
    }
    expect(SessionControlFrame.safeParse({ ...control, stepup: assertion }).success).toBe(true)
  })
})
