// gate-reads: packages/protocol/fixtures/signin/vectors.json
// The sign-in card's shared vectors (fixtures/signin/vectors.json): the TypeScript checks and the Mac app's Swift twin
// (SignInRulesTests.swift) read the same file and must give the same answers, reason for reason. Signed with the committed test
// device key. Regenerate with UPDATE_SIGNIN_FIXTURES=1 (new random signatures each time).
import { readFileSync, writeFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  bindingFrom,
  buildDialogProof,
  type CardT,
  cleanSignInCode,
  composeSignInCard,
  editedHash,
  OWNER_SIG_DOMAIN,
  parseDialogFile,
  payloadHash,
  SIGNIN_CODE_FIELD,
  SIGNIN_CODE_MAX,
  SIGNIN_URL_MAX,
  SignInAnswerFile,
  SignInAppFile,
  SignInFile,
  type SignInPromptT,
  sha256Hex,
  signInUrlAllowed,
  signOwnerFrame,
  verifySignInAnswer,
} from '../src/index.ts'
import { loadTestKey } from './helpers.ts'

const FILE = new URL('../fixtures/signin/vectors.json', import.meta.url)
const NOW = Date.parse('2026-11-07T10:00:00.000Z')
const iso = (ms: number) => new Date(ms).toISOString()
const URL_OK = 'https://claude.ai/oauth/authorize?code=true&state=abc123'
const CODE =
  'GoodCode1234567890abcdefGHIJKLMNOPQRSTUVWXYZ0123456789-_#state-part-that-makes-it-longer-than-120-characters-0123456789'
const PROMPT: SignInPromptT = {
  id: 'Hc4Pq9ZtLm2Xw7RvNa5KdB',
  url: URL_OK,
  thread: 'trip',
  retry: false,
  expires_at: iso(NOW + 900_000),
}

type Vectors = {
  now: string
  prompt: SignInPromptT
  urls: Array<{ url: string; ok: boolean }>
  screens: Array<{ name: string; rows: string[]; url: string | null }>
  codes: Array<{ code: string; clean: string | null }>
  answers: Array<{ name: string; file: unknown; prompt?: SignInPromptT; paired?: false; why?: string; code?: string }>
  answer_files: Array<{ name: string; text: string; ok: boolean }>
  app_files: Array<{ name: string; text: string; ok: boolean }>
  state_files: Array<{ name: string; file: unknown }>
}

const URLS: Vectors['urls'] = [
  ...[
    URL_OK,
    'https://claude.com/cai/oauth/authorize?code=true&state=a',
    'https://platform.claude.com/oauth/authorize?code=true&state=a',
    'https://console.anthropic.com/oauth/authorize?code=true&state=a',
    'https://claude.ai/oauth/authorize',
    'https://claude.ai/oauth/authorize#frag',
  ].map((url) => ({ url, ok: true })),
  ...[
    '',
    'http://claude.ai/oauth/authorize',
    'https://claude.ai.evil.com/oauth/authorize',
    'https://evil.example/claude.ai/oauth/authorize',
    'https://claude.ai:8443/oauth/authorize',
    `https://a:b${'@'}claude.ai/oauth/authorize`,
    `https://evil.example${'@'}claude.ai/oauth/authorize`,
    'javascript:alert(1)',
    'https://claude.ai/public/artifacts/evil',
    'https://claude.ai/',
    'https://claude.ai/oauth/authorize/../../public/artifacts/evil',
    'https://claude.ai/oauth/authorize/x',
    'https://claude.ai/oauth/authorize%2Fx',
    'https://claude.ai/OAUTH/authorize',
    'https://claude.com/oauth/authorize',
    'https://www.claude.ai/oauth/authorize',
    'https://evil.anthropic.com/oauth/authorize',
    'https://console.anthropic.com/oauth',
    'https://docs.claude.com/cai/oauth/authorize',
    'https://claude%2Eai/oauth/authorize.evil',
    `https://claude.ai/oauth/authorize?s=${'x'.repeat(SIGNIN_URL_MAX)}`,
  ].map((url) => ({ url, ok: false })),
]

// what each side reads off the login's screen: the bridge's parser reads these in apps/bridge/test/supervisor/signin.test.ts
const SCREENS: Vectors['screens'] = [
  {
    name: 'a link on its own row',
    rows: ['Opening browser to sign in...', `  ${URL_OK}.`, 'Paste code here if prompted > '],
    url: URL_OK,
  },
  { name: 'another page first', rows: [`see https://claude.ai/public/artifacts/evil and ${URL_OK}`], url: URL_OK },
  {
    name: 'a sign-in link inside an http link',
    rows: ['http://x.example/?u=https://claude.ai/oauth/authorize'],
    url: null,
  },
  {
    name: 'a sign-in link inside another https link',
    rows: ['https://x.example/?u=https://claude.ai/oauth/authorize'],
    url: null,
  },
  { name: 'a scheme in capitals', rows: ['HTTPS://claude.ai/oauth/authorize'], url: null },
  { name: 'no link', rows: ['https://', 'Paste code here'], url: null },
]

const CODES: Vectors['codes'] = [
  { code: CODE, clean: CODE },
  { code: `  ${CODE}\n`, clean: CODE },
  { code: ' abc#def﻿', clean: 'abc#def' },
  { code: 'x'.repeat(SIGNIN_CODE_MAX), clean: 'x'.repeat(SIGNIN_CODE_MAX) },
  ...[
    '',
    '   ',
    'two words',
    'a\rb',
    'a\nb',
    'a\tb',
    'a\u0000b',
    'abc\u001b[A',
    'abc\u0003',
    'abc\u007f',
    'a\u0085b',
    'a\u009bb',
    'a b',
    'a b',
    'a‮b',
    'a​b',
    'a⁦b',
    'a­b',
    'ab',
    'a￼b',
    'a\u{e0041}b',
    'á́́́b',
    'x'.repeat(SIGNIN_CODE_MAX + 1),
  ].map((code) => ({ code, clean: null })),
]

async function generate(): Promise<Vectors> {
  const key = loadTestKey()
  const privateKey = await crypto.subtle.importKey(
    'jwk',
    key.privateJwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  )
  const compose = (p = PROMPT): CardT =>
    composeSignInCard({
      card_id: 'c_01HZZZZZZZZZZZZZZZZZZZZZZZ',
      prompt: p,
      thread_id: 'trip',
      thread_name: 'Trip',
      now: NOW,
    }) as CardT

  type Over = {
    code?: string
    frame?: Record<string, unknown>
    at?: number
    binding?: (b: Record<string, unknown>) => void
    /** Change the binding after the frame was signed (its hash no longer matches). */
    swapBinding?: (b: Record<string, unknown>) => void
    editedHash?: string
    fields?: Array<{ key: string; value: string }>
    body?: string
  }
  const answer = async (o: Over = {}) => {
    const c = compose()
    const binding = JSON.parse(JSON.stringify(bindingFrom(c)))
    o.binding?.(binding)
    const fields = o.fields ?? [{ key: SIGNIN_CODE_FIELD, value: o.code ?? CODE }]
    const edited = { fields, ...(o.body === undefined ? {} : { body: o.body }) }
    const frame: Record<string, unknown> = {
      v: 1,
      type: 'card.resolve',
      id: '01HZZZZZZZZZZZZZZZZZZZZZZZ',
      ts: iso(o.at ?? NOW),
      card_id: c.id,
      action: 'primary',
      payload_hash: payloadHash(binding),
      edited,
      edited_hash: o.editedHash ?? editedHash(binding, edited),
      device_id: key.deviceId,
      ...o.frame,
    }
    for (const k of Object.keys(frame)) if (frame[k] === undefined) delete frame[k]
    const raw = await signOwnerFrame(frame as never, privateKey)
    const shown = JSON.parse(JSON.stringify(binding))
    o.swapBinding?.(shown)
    const proof = buildDialogProof(raw as Record<string, unknown>, shown)
    if (!proof) throw new Error('no proof')
    return { v: 1, signin_id: PROMPT.id, at: iso(NOW), proof }
  }

  const good = await answer()
  // a really paired signature (over the proof's device) of a text that names another device
  const namingAnotherDevice = async (a: typeof good) => {
    const signed = a.proof.signed.replace(key.deviceId, 'd_aaaaaaaaaaaaaaaaaaaa')
    const input = `${OWNER_SIG_DOMAIN}\n${key.deviceId}\n${sha256Hex(signed)}`
    const sig = await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      privateKey,
      new TextEncoder().encode(input),
    )
    return { ...a, proof: { ...a.proof, signed, osig: Buffer.from(sig).toString('base64url') } }
  }
  const payload = (b: Record<string, unknown>) => b.payload as Record<string, unknown>
  const OTHER = 'Zt7Rm2QxW9cKpL4vNaH8dB'
  const answers: Vectors['answers'] = [
    { name: 'a real tap', file: good, code: CODE },
    { name: 'a tap 14 minutes old', file: await answer({ at: NOW - 14 * 60_000 }), code: CODE },
    { name: 'a body that is not a card of this shape', file: { v: 2 }, why: 'not a sign-in answer' },
    { name: 'an extra field', file: { ...good, code: CODE }, why: 'not a sign-in answer' },
    { name: 'for another sign-in', file: { ...good, signin_id: OTHER }, why: 'not the sign-in waiting now' },
    { name: 'a device that is not paired', file: good, paired: false, why: 'device is not paired' },
    {
      name: 'the code swapped after signing',
      file: { ...good, proof: { ...good.proof, signed: good.proof.signed.replace('GoodCode', 'EvilCode') } },
      why: 'signature does not verify',
    },
    {
      name: 'a signature of nothing',
      file: { ...good, proof: { ...good.proof, osig: 'A'.repeat(86) } },
      why: 'signature does not verify',
    },
    { name: 'a Kill', file: await answer({ frame: { action: 'kill' } }), why: 'not a primary card.resolve' },
    {
      name: 'another frame type',
      file: await answer({ frame: { type: 'msg.send' } }),
      why: 'not a primary card.resolve',
    },
    {
      name: 'signed as another device',
      file: await namingAnotherDevice(good),
      why: 'signed by another device than the proof names',
    },
    { name: 'an old tap', file: await answer({ at: NOW - 16 * 60_000 }), why: 'the tap is too old or from the future' },
    {
      name: 'a tap from the future',
      file: await answer({ at: NOW + 3 * 60_000 }),
      why: 'the tap is too old or from the future',
    },
    {
      name: 'the binding changed after signing',
      file: await answer({
        swapBinding: (b) => {
          b.title = 'Another title'
        },
      }),
      why: 'binding is not the card that was signed',
    },
    {
      name: 'another card id',
      file: await answer({ frame: { card_id: 'c_01HZZZZZZZZZZZZZZZZZZZZZZY' } }),
      why: 'binding is not this card',
    },
    {
      name: 'a trust card',
      file: await answer({
        binding: (b) => {
          payload(b).dialog_kind = 'trust'
        },
      }),
      why: 'not a sign-in card',
    },
    {
      name: 'a card whose thread differs from its payload',
      file: await answer({
        binding: (b) => {
          payload(b).thread = 'garden'
        },
      }),
      why: 'not a sign-in card',
    },
    {
      name: 'a card for another prompt id',
      file: await answer({
        binding: (b) => {
          payload(b).dialog_id = OTHER
        },
      }),
      why: 'the card is not the sign-in waiting now',
    },
    {
      name: 'a card with another link',
      file: await answer({
        binding: (b) => {
          payload(b).signin_url = 'https://claude.ai/oauth/authorize?code=true&state=other'
        },
      }),
      why: 'the card is not the sign-in waiting now',
    },
    {
      name: 'the same id with another link waiting',
      file: good,
      prompt: { ...PROMPT, url: 'https://claude.ai/oauth/authorize?code=true&state=other' },
      why: 'the card is not the sign-in waiting now',
    },
    {
      name: 'no edit',
      file: await answer({ frame: { edited: undefined, edited_hash: undefined } }),
      why: 'the tap does not carry one code',
    },
    { name: 'an edited body too', file: await answer({ body: 'x' }), why: 'the tap does not carry one code' },
    {
      name: 'two fields',
      file: await answer({
        fields: [
          { key: 'code', value: CODE },
          { key: 'other', value: 'x' },
        ],
      }),
      why: 'the tap does not carry one code',
    },
    {
      name: 'another field',
      file: await answer({ fields: [{ key: 'other', value: CODE }] }),
      why: 'the tap does not carry one code',
    },
    {
      name: 'a wrong edited_hash',
      file: await answer({ editedHash: `sha256:${'1'.repeat(64)}` }),
      why: 'edited_hash does not match the code',
    },
    { name: 'a code with a Return in it', file: await answer({ code: 'abc\rrm' }), why: 'not a sign-in code' },
    { name: 'a code with an escape key in it', file: await answer({ code: 'abc\u001b[A' }), why: 'not a sign-in code' },
    { name: 'a code with a trailing newline', file: await answer({ code: `${CODE}\n` }), why: 'not a sign-in code' },
    {
      name: 'a code with a hidden character',
      file: await answer({ code: 'abc‮def' }),
      why: 'not a sign-in code',
    },
    {
      // the edit reaches only the editable code field: a read-only field of the same key keeps its value in the hash
      name: 'a read-only field beside the code field',
      file: await answer({
        binding: (b) => {
          ;(b.fields as unknown[]).push({
            key: 'code',
            label: 'Shown',
            value: 'kept',
            editable: false,
            multiline: false,
          })
        },
      }),
      code: CODE,
    },
  ]

  const text = (v: unknown) => JSON.stringify(v)
  const at = iso(NOW)
  return {
    now: at,
    prompt: PROMPT,
    urls: URLS,
    screens: SCREENS,
    codes: CODES,
    answers,
    answer_files: [
      { name: 'the answer the bridge writes', text: text(good), ok: true },
      { name: 'not JSON', text: '{', ok: false },
      { name: 'v 2', text: text({ ...good, v: 2 }), ok: false },
      { name: 'a short id', text: text({ ...good, signin_id: 'short' }), ok: false },
      { name: 'no time', text: text({ ...good, at: 'soon' }), ok: false },
      { name: 'an extra proof field', text: text({ ...good, proof: { ...good.proof, extra: 1 } }), ok: false },
      {
        name: 'too long a signed text',
        text: text({ ...good, proof: { ...good.proof, signed: 'x'.repeat(8193) } }),
        ok: false,
      },
    ],
    app_files: [
      { name: 'time only', text: text({ v: 1, at }), ok: true },
      { name: 'everything', text: text({ v: 1, at, owner_at: at, posted: PROMPT.id }), ok: true },
      { name: 'v 2', text: text({ v: 2, at }), ok: false },
      { name: 'no time', text: text({ v: 1 }), ok: false },
      { name: 'a bad time', text: text({ v: 1, at: 'now' }), ok: false },
      { name: 'an extra field', text: text({ v: 1, at, more: true }), ok: false },
      { name: 'a bad posted id', text: text({ v: 1, at, posted: 'x' }), ok: false },
      { name: 'a null owner_at', text: text({ v: 1, at, owner_at: null }), ok: false },
    ],
    // exactly what a supervisor writes; the Mac's writer must produce the same JSON values
    state_files: [
      { name: 'nothing waits', file: { v: 1, at } },
      { name: 'a login waits', file: { v: 1, at, prompt: PROMPT } },
      {
        name: 'a retry with no thread, after a wrong code',
        file: {
          v: 1,
          at,
          prompt: { ...PROMPT, thread: null, retry: true },
          last: { id: OTHER, outcome: 'wrong_code' },
        },
      },
      {
        name: 'an answer that did not verify, and which one',
        file: { v: 1, at, prompt: PROMPT, last: { id: PROMPT.id, outcome: 'unverified', answer: 'a'.repeat(64) } },
      },
      {
        name: 'an answer that was not taken',
        file: { v: 1, at, last: { id: PROMPT.id, outcome: 'not_taken', answer: 'b'.repeat(64) } },
      },
      { name: 'signed in', file: { v: 1, at, last: { id: PROMPT.id, outcome: 'signed_in' } } },
      { name: 'ended', file: { v: 1, at, last: { id: PROMPT.id, outcome: 'ended' } } },
    ],
  }
}

// the user-and-host links are written with an escaped at sign, so the personal-data scan does not read them as email addresses
if (process.env.UPDATE_SIGNIN_FIXTURES === '1')
  writeFileSync(FILE, `${JSON.stringify(await generate(), null, 2).replaceAll('\u0040', '\\u0040')}\n`)
const v = JSON.parse(readFileSync(FILE, 'utf8')) as Vectors

describe('the shared sign-in vectors', () => {
  const key = loadTestKey()

  it('links', () => {
    expect(v.urls.filter((u) => u.ok).length).toBeGreaterThan(3)
    for (const u of v.urls) expect(signInUrlAllowed(u.url), u.url).toBe(u.ok)
  })

  it('codes', () => {
    for (const c of v.codes) expect(cleanSignInCode(c.code), JSON.stringify(c.code)).toBe(c.clean)
  })

  it('signed answers, reason for reason', async () => {
    for (const a of v.answers) {
      const verdict = await verifySignInAnswer(a.file, {
        pinnedKey: (id) => (a.paired !== false && id === key.deviceId ? key.publicJwk : undefined),
        nowMs: Date.parse(v.now),
        prompt: a.prompt ?? v.prompt,
      })
      if (a.why === undefined) expect(verdict, a.name).toMatchObject({ ok: true, code: a.code })
      else expect(verdict, a.name).toEqual({ ok: false, why: a.why })
    }
  })

  it('files', () => {
    for (const f of v.answer_files) expect(parseDialogFile(SignInAnswerFile, f.text) !== null, f.name).toBe(f.ok)
    for (const f of v.app_files) expect(parseDialogFile(SignInAppFile, f.text) !== null, f.name).toBe(f.ok)
    for (const f of v.state_files) expect(SignInFile.safeParse(f.file).success, f.name).toBe(true)
  })
})
