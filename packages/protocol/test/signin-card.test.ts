// The sign-in card: a login dialog card with Claude's sign-in link and a box for the code. The code is signed with the card's
// ordinary edit signature (card.resolve `edited` + `edited_hash`), and the supervisor checks that proof before it uses the code.

import { describe, expect, it } from 'vitest'
import { type CardT, composeSignInCard, dialogOf, newId, type SignInPromptT } from '../src/index.ts'

const NOW = Date.parse('2026-11-07T10:00:00.000Z')
const iso = (ms: number) => new Date(ms).toISOString()
const URL_OK = 'https://claude.ai/oauth/authorize?code=true&state=abc123'

const prompt = (over: Partial<SignInPromptT> = {}): SignInPromptT => ({
  id: 'Hc4Pq9ZtLm2Xw7RvNa5KdB',
  url: URL_OK,
  thread: 'trip',
  retry: false,
  expires_at: iso(NOW + 900_000),
  ...over,
})
const card = (p = prompt()): CardT =>
  composeSignInCard({ card_id: newId('c'), prompt: p, thread_id: 'trip', thread_name: 'Trip', now: NOW }) as CardT

describe('the card', () => {
  it('is not made past its time, and its payload refuses a link elsewhere', () => {
    expect(
      composeSignInCard({
        card_id: newId('c'),
        prompt: prompt({ expires_at: iso(NOW - 1) }),
        thread_id: 'trip',
        thread_name: 'Trip',
        now: NOW,
      }),
    ).toBeNull()
    const c = card()
    const bad = { ...c, payload: { ...(c.payload as object), signin_url: 'https://evil.example/x' } }
    expect(dialogOf(bad as CardT)).toBeNull()
    const onTrust = {
      ...c,
      payload: { ...(c.payload as object), dialog_kind: 'trust', subject: '~/x', options: ['Yes'] },
    }
    expect(dialogOf(onTrust as CardT)).toBeNull()
  })
})
