// The sign-in card: a login dialog card with Claude's sign-in link and a box for the code. The code is signed with the card's
// ordinary edit signature (card.resolve `edited` + `edited_hash`), and the supervisor checks that proof before it uses the code.

import { describe, expect, it } from 'vitest'
import {
  bindingFrom,
  buildDialogProof,
  Card,
  type CardT,
  checkEditAllowed,
  cleanSignInCode,
  composeSignInCard,
  dialogOf,
  editedHash,
  newId,
  payloadHash,
  SIGNIN_ANSWER_MAX_BYTES,
  SIGNIN_CODE_FIELD,
  SIGNIN_CODE_MAX,
  SignInAnswerFile,
  SignInFile,
  type SignInPromptT,
  signInUrlAllowed,
  signOwnerFrame,
  verifySignInAnswer,
} from '../src/index.ts'
import { loadTestKey } from './helpers.ts'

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

describe('the sign-in link', () => {
  it('is only an https link on Claude’s own hosts, with no user, password or port', () => {
    expect(signInUrlAllowed(URL_OK)).toBe(true)
    // the authorize pages Claude Code prints: claude.com and platform.claude.com now, the two others on older versions
    for (const ok of [
      'https://claude.com/cai/oauth/authorize?code=true&state=a',
      'https://platform.claude.com/oauth/authorize?code=true&state=a',
      'https://console.anthropic.com/oauth/authorize?code=true&state=a',
    ])
      expect(signInUrlAllowed(ok), ok).toBe(true)
    for (const bad of [
      'http://claude.ai/x',
      'https://claude.ai.evil.com/x',
      'https://evil.example/claude.ai',
      'https://claude.ai:8443/x',
      `https://a:b${'@'}claude.ai/x`,
      'javascript:alert(1)',
      // Claude's own hosts, but not the sign-in page: anyone can publish a page on some of them
      'https://claude.ai/public/artifacts/evil',
      'https://claude.ai/',
      'https://claude.ai/oauth/authorize/../../public/artifacts/evil',
      'https://claude.ai/oauth/authorize/x',
      'https://claude.ai/OAUTH/authorize',
      'https://claude.com/oauth/authorize',
      'https://www.claude.ai/oauth/authorize',
      'https://evil.anthropic.com/oauth/authorize',
      'https://console.anthropic.com/oauth',
      'https://docs.claude.com/cai/oauth/authorize',
      `https://claude.ai/${'x'.repeat(3000)}`,
    ])
      expect(signInUrlAllowed(bad)).toBe(false)
  })
})

describe('the code', () => {
  it('is one run of printable characters, trimmed, at most SIGNIN_CODE_MAX', () => {
    expect(cleanSignInCode(`  ${CODE}\n`)).toBe(CODE)
    for (const bad of ['', '  ', 'two words', 'a\rb', 'abc\x1b[A', 'a‮b', 'x'.repeat(SIGNIN_CODE_MAX + 1)])
      expect(cleanSignInCode(bad)).toBeNull()
  })
})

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
  it('a retry says the last code did not work', () => {
    expect(card(prompt({ retry: true })).body).toContain("That code didn't work")
    expect(card().body).not.toContain("didn't work")
    // a page cached from before the code box cannot draw it: the card's own words say what to do
    expect(card().body).toContain('reload the app')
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

describe('the proof of the signed code', () => {
  async function signed(
    over: { code?: string; frame?: Record<string, unknown>; at?: number; card?: CardT; editedHash?: string } = {},
  ) {
    const key = loadTestKey()
    const privateKey = await crypto.subtle.importKey(
      'jwk',
      key.privateJwk,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['sign'],
    )
    const c = over.card ?? card()
    const edited = { fields: [{ key: SIGNIN_CODE_FIELD, value: over.code ?? CODE }] }
    const raw = await signOwnerFrame(
      {
        v: 1,
        type: 'card.resolve',
        id: '01HZZZZZZZZZZZZZZZZZZZZZZZ',
        ts: iso(over.at ?? NOW),
        card_id: c.id,
        action: 'primary',
        payload_hash: c.payload_hash,
        edited,
        edited_hash: over.editedHash ?? editedHash(bindingFrom(c), edited),
        device_id: key.deviceId,
        ...over.frame,
      },
      privateKey,
    )
    const proof = buildDialogProof(raw as Record<string, unknown>, bindingFrom(c))
    if (!proof) throw new Error('no proof')
    const file = { v: 1 as const, signin_id: prompt().id, at: iso(NOW), proof }
    const env = {
      pinnedKey: (id: string) => (id === key.deviceId ? key.publicJwk : undefined),
      nowMs: NOW,
      prompt: prompt(),
    }
    return { file, env }
  }

  it('a real tap with the code passes and gives back exactly that code', async () => {
    const { file, env } = await signed()
    expect(SignInAnswerFile.safeParse(file).success).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(file))).toBeLessThan(SIGNIN_ANSWER_MAX_BYTES)
    expect(await verifySignInAnswer(file, env)).toMatchObject({ ok: true, code: CODE })
  })
  it('refuses an unpinned device, a changed signature, and a code swapped after signing', async () => {
    const { file, env } = await signed()
    expect((await verifySignInAnswer(file, { ...env, pinnedKey: () => undefined })).ok).toBe(false)
    const swapped = { ...file, proof: { ...file.proof, signed: file.proof.signed.replace('GoodCode', 'EvilCode') } }
    expect((await verifySignInAnswer(swapped, env)).ok).toBe(false)
    const badSig = { ...file, proof: { ...file.proof, osig: 'A'.repeat(86) } }
    expect((await verifySignInAnswer(badSig, env)).ok).toBe(false)
  })
  it('refuses a Kill, an unedited tap, a wrong edited_hash, an old tap, and a code with a key press in it', async () => {
    for (const over of [
      { frame: { action: 'kill' } },
      { frame: { edited: undefined, edited_hash: undefined } },
      { editedHash: `sha256:${'1'.repeat(64)}` },
      { at: NOW - 16 * 60_000 },
      { code: 'abc\rrm' },
    ]) {
      const { file, env } = await signed(over as never)
      expect((await verifySignInAnswer(file, env)).ok).toBe(false)
    }
  })
  it('refuses a tap for another prompt, or for the same id with another link on the pane', async () => {
    const { file, env } = await signed()
    expect((await verifySignInAnswer(file, { ...env, prompt: prompt({ id: 'Zt7Rm2QxW9cKpL4vNaH8dB' }) })).ok).toBe(
      false,
    )
    expect(
      (await verifySignInAnswer(file, { ...env, prompt: prompt({ url: 'https://claude.ai/oauth/other' }) })).ok,
    ).toBe(false)
  })
})
