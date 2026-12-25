// The sign-in card: a login dialog card with Claude's sign-in link and a box for the code. The code is signed with the card's
// ordinary edit signature (card.resolve `edited` + `edited_hash`), and the supervisor checks that proof before it uses the code.

import { describe, expect, it } from 'vitest'
import {
  bindingFrom,
  Card,
  type CardT,
  checkEditAllowed,
  composeSignInCard,
  dialogOf,
  newId,
  payloadHash,
  SIGNIN_CODE_FIELD,
  SignInFile,
  type SignInPromptT,
} from '../src/index.ts'

const NOW = Date.parse('2026-11-07T10:00:00.000Z')
const iso = (ms: number) => new Date(ms).toISOString()
const URL_OK = 'https://claude.ai/oauth/authorize?code=true&state=abc123'
const CODE =
  'GoodCode1234567890abcdefGHIJKLMNOPQRSTUVWXYZ0123456789-_#state-part-that-makes-it-longer-than-120-characters-0123456789'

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
  it('says who needs signing in, carries the link, and has one editable code field and no other button', () => {
    const c = card()
    expect(Card.safeParse(c).success).toBe(true)
    expect(c.title).toBe('Claude needs you to sign in on Trip')
    expect(c.kind).toBe('dialog')
    expect(c.fields).toEqual([
      { key: SIGNIN_CODE_FIELD, label: 'Sign-in code', value: '', editable: true, multiline: false },
    ])
    expect(c.primary_label).toBe('Send')
    expect(c.kill_label).toBe('')
    expect(c.allow_edit).toBe(true)
    expect(c.allow_revise).toBe(false)
    expect(dialogOf(c)).toMatchObject({ dialog_kind: 'login', signin_url: URL_OK, options: [] })
    expect(c.payload_hash).toBe(payloadHash(bindingFrom(c)))
    expect(checkEditAllowed(bindingFrom(c), { fields: [{ key: SIGNIN_CODE_FIELD, value: CODE }] }).ok).toBe(true)
  })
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

describe('the files', () => {
  it('signin.json reads a waiting prompt and refuses a prompt with a link elsewhere', () => {
    expect(SignInFile.safeParse({ v: 1, at: iso(NOW), prompt: prompt() }).success).toBe(true)
    expect(SignInFile.safeParse({ v: 1, at: iso(NOW), prompt: prompt({ url: 'https://evil.example/' }) }).success).toBe(
      false,
    )
    expect(SignInFile.safeParse({ v: 1, at: iso(NOW), last: { id: prompt().id, outcome: 'signed_in' } }).success).toBe(
      true,
    )
  })
})
