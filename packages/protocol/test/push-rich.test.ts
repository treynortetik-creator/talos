import { describe, expect, it } from 'vitest'
import {
  ACT_QUEUE_MAX_MS,
  type ActBodyT,
  actCertAppOnly,
  b64urlDecode,
  CARD_KINDS,
  cardNotice,
  checkGrant,
  checkNativeAct,
  createDeviceKey,
  createPhoneKeys,
  GRANT_MAX_LIFETIME_MS,
  nativeReplyMessageId,
  openPush,
  richContentFor,
  sealPush,
  shownHash,
  signNativeAct,
  signNativeGrant,
} from '../src/index.ts'

const NOW = Date.parse('2026-11-01T18:00:00.000Z')
const ACT_ID = '01JBF3V7Q8K2M4N6P8R0S2T4V6'
const CARD = 'c_01JBF3V7Q8K2M4N6P8R0S2T4V7'
const HASH = `sha256:${'a'.repeat(64)}`
const SHOWN = `sha256:${'b'.repeat(64)}`

async function setup(over: { ttlMs?: number; scopes?: string[]; nowMs?: number } = {}) {
  const device = await createDeviceKey()
  const phone = await createPhoneKeys()
  const grant = await signNativeGrant({
    deviceId: device.deviceId,
    devicePrivateKey: device.privateKey,
    encPub: phone.encPub,
    actPub: phone.actPub,
    nowMs: over.nowMs ?? NOW,
    ...(over.ttlMs !== undefined ? { ttlMs: over.ttlMs } : {}),
    ...(over.scopes ? { scopes: over.scopes } : {}),
  })
  return { device, phone, grant }
}
async function act(
  s: Awaited<ReturnType<typeof setup>>,
  body: ActBodyT,
  ts = new Date(NOW).toISOString(),
  id = ACT_ID,
) {
  return signNativeAct({
    deviceId: s.device.deviceId,
    id,
    ts,
    grant: s.grant,
    body,
    actPrivateKey: s.phone.act.privateKey,
  })
}

describe('native.grant', () => {
  it('is refused when another device key is pinned (a second caller cannot reuse the first grant)', async () => {
    const s = await setup()
    const other = await createDeviceKey()
    expect(await checkGrant(s.grant, other.publicJwk, NOW)).toEqual({ ok: false, reason: 'bad_signature' })
  })

  it('expires, and cannot be signed for longer than 30 days', async () => {
    const short = await setup({ ttlMs: 60_000 })
    expect((await checkGrant(short.grant, short.device.publicJwk, NOW + 30_000)).ok).toBe(true)
    expect(await checkGrant(short.grant, short.device.publicJwk, NOW + 61_000)).toEqual({
      ok: false,
      reason: 'expired',
    })
    const long = await setup({ ttlMs: GRANT_MAX_LIFETIME_MS + 1000 })
    expect(await checkGrant(long.grant, long.device.publicJwk, NOW)).toEqual({ ok: false, reason: 'too_long' })
  })
})

describe('native.act', () => {
  it('refuses an action signed by any key the device did not grant', async () => {
    const s = await setup()
    const rogue = await createPhoneKeys()
    const f = await signNativeAct({
      deviceId: s.device.deviceId,
      id: ACT_ID,
      ts: new Date(NOW).toISOString(),
      grant: s.grant,
      body: { a: 'reply', thread_id: 'general', text: 'hi' },
      actPrivateKey: rogue.act.privateKey,
    })
    expect(await checkNativeAct(f, s.device.publicJwk, NOW)).toEqual({ ok: false, reason: 'bad_act_signature' })
  })

  it("refuses a second device's frame that carries the first device's grant", async () => {
    const a = await setup()
    const b = await setup()
    // B signs with A's grant: the grant names A's device id, so the frame's device id must match it...
    const f = await signNativeAct({
      deviceId: b.device.deviceId,
      id: ACT_ID,
      ts: new Date(NOW).toISOString(),
      grant: a.grant,
      body: { a: 'reply', thread_id: 'general', text: 'hi' },
      actPrivateKey: a.phone.act.privateKey,
    })
    expect(await checkNativeAct(f, b.device.publicJwk, NOW)).toEqual({ ok: false, reason: 'bad_signature' })
    expect(await checkNativeAct(f, a.device.publicJwk, NOW)).toEqual({ ok: false, reason: 'grant_mismatch' })
  })

  it('binds every part: a changed body, id or timestamp breaks the signature', async () => {
    const s = await setup()
    const f = await act(s, { a: 'reply', thread_id: 'general', text: 'yes' })
    const bodyChanged = { ...f, body: JSON.stringify({ a: 'reply', thread_id: 'general', text: 'no' }) }
    expect(await checkNativeAct(bodyChanged, s.device.publicJwk, NOW)).toEqual({
      ok: false,
      reason: 'bad_act_signature',
    })
    const idChanged = { ...f, id: '01JBF3V7Q8K2M4N6P8R0S2T4V9' }
    expect(await checkNativeAct(idChanged, s.device.publicJwk, NOW)).toEqual({ ok: false, reason: 'bad_act_signature' })
    const tsChanged = { ...f, ts: new Date(NOW + 1000).toISOString() }
    expect(await checkNativeAct(tsChanged, s.device.publicJwk, NOW)).toEqual({ ok: false, reason: 'bad_act_signature' })
  })

  it('refuses a stale action, and one from the future, but allows a retry inside ten minutes', async () => {
    const s = await setup()
    const f = await act(s, { a: 'reply', thread_id: 'general', text: 'hi' })
    expect((await checkNativeAct(f, s.device.publicJwk, NOW + 9 * 60_000)).ok).toBe(true)
    expect(await checkNativeAct(f, s.device.publicJwk, NOW + 11 * 60_000)).toEqual({ ok: false, reason: 'act_stale' })
    // a verifier whose clock is behind the phone's by more than the skew: the grant itself reads as dated in the future
    expect((await checkNativeAct(f, s.device.publicJwk, NOW - 5 * 60_000)).ok).toBe(false)
    const old = await setup({ nowMs: NOW - 3_600_000 })
    const future = await act(
      old,
      { a: 'reply', thread_id: 'general', text: 'hi' },
      new Date(NOW + 5 * 60_000).toISOString(),
    )
    expect(await checkNativeAct(future, old.device.publicJwk, NOW)).toEqual({ ok: false, reason: 'act_future' })
  })

  it('refuses an action the grant has no scope for', async () => {
    const s = await setup({ scopes: ['reply'] })
    const f = await act(s, { a: 'approve', shown_v: '3', card_id: CARD, payload_hash: HASH, shown: SHOWN })
    expect(await checkNativeAct(f, s.device.publicJwk, NOW)).toEqual({ ok: false, reason: 'scope' })
  })

  it('stores a reply under an id that follows the action, so a retry cannot post twice', () => {
    expect(nativeReplyMessageId(ACT_ID)).toBe(`m_${ACT_ID}`)
  })
})

describe('native.act while the Mac was asleep', () => {
  it('does not let a relay stamp stretch the window: old, future or unreadable stamps and an old signed ts are refused', async () => {
    const s = await setup()
    const f = await act(s, { a: 'reply', thread_id: 'general', text: 'hi' })
    const wake = NOW + ACT_QUEUE_MAX_MS + 60_000
    expect(await checkNativeAct(f, s.device.publicJwk, wake, { receivedAtMs: NOW })).toEqual({
      ok: false,
      reason: 'act_stale',
    })
    expect(await checkNativeAct(f, s.device.publicJwk, NOW, { receivedAtMs: NOW + 10 * 60_000 })).toEqual({
      ok: false,
      reason: 'act_stale',
    })
    expect(await checkNativeAct(f, s.device.publicJwk, NOW, { receivedAtMs: Number.NaN })).toEqual({
      ok: false,
      reason: 'act_stale',
    })
    // signed an hour before the relay says it arrived: a replay, not a tap that waited
    expect(await checkNativeAct(f, s.device.publicJwk, NOW + 3_600_000, { receivedAtMs: NOW + 3_600_000 })).toEqual({
      ok: false,
      reason: 'act_stale',
    })
  })
})

describe('what a card notification shows, and what Approve is bound to', () => {
  const base = {
    kind: 'generic' as const,
    risk: 'low' as const,
    body_format: 'plain' as const,
    allow_edit: false,
    allow_revise: false,
    title: 'Archive old drafts',
    summary: 'Moves 12 drafts',
    destination: [],
    body: 'Folder: Drafts',
    fields: [{ key: 'n', label: 'Count', value: '12', editable: false, multiline: false }],
    warning: undefined,
    primary_label: 'Archive',
    attachments: [],
    payload: undefined,
  }
  describe('a card with `talos-link:` in it', () => {
    const REAL = `talos-link:relay.example.com/cn_${'A'.repeat(22)}/${'B'.repeat(43)}`
    const HIDDEN = [
      REAL,
      `(${REAL}).`,
      REAL.toUpperCase(),
      `talos-link:${'B'.repeat(43)}`,
      `talos-link:${'B'.repeat(17)}`,
      `talos-link:cn_${'A'.repeat(22)}`,
      'talos-link:;rm$IFS-rf$IFS/home/alex/work',
      'talos-link:a;b',
      'talos-link:a/b',
      'talos-link:$(b)',
      'talos-link:evil.example.com',
      'talos-link:a\u200bb',
      'talos-link:talos-link:abc',
      `talos-link:ok ${REAL}`,
      `talos-link:[redacted] ${REAL}`,
    ]
    const places = (text: string) => [
      { ...base, title: text },
      { ...base, summary: text },
      { ...base, body: text },
      { ...base, warning: text },
      { ...base, primary_label: text },
      { ...base, destination: [{ label: 'To', value: text }] },
      { ...base, fields: [{ ...base.fields[0]!, value: text }] },
      { ...base, fields: [{ ...base.fields[0]!, label: text }] },
    ]
    it('hidden words, in any part, kind or payload, leave no Approve for either key', () => {
      for (const text of HIDDEN) {
        for (const card of places(text)) {
          expect(cardNotice(card).complete, text).toBe(false)
          expect(actCertAppOnly(card), text).toBe(true)
        }
        for (const kind of CARD_KINDS)
          for (const payload of [undefined, { action_rule: { id: 'x' } }]) {
            const card = { ...base, kind, payload, body: text }
            expect(cardNotice(card).complete, kind).toBe(false)
            expect(actCertAppOnly(card), kind).toBe(true)
          }
      }
      expect(cardNotice({ ...base, body: REAL }).text).not.toMatch(/relay\.example|AAAA|BBBB/)
    })
  })
  it('changes the hash when ANY shown part changes (destination, body, field, button)', () => {
    const h = shownHash(cardNotice(base).text)
    const variants = [
      { ...base, destination: [{ label: 'To', value: 'ceo@example.com' }] },
      { ...base, body: 'Folder: Inbox' },
      { ...base, fields: [{ ...base.fields[0]!, value: '13' }] },
      { ...base, primary_label: 'Delete' },
      { ...base, title: 'Tidy up' },
    ]
    for (const v of variants) expect(shownHash(cardNotice(v).text)).not.toBe(h)
  })
  it('is never complete for a card that names a destination, whatever kind and risk the agent chose', () => {
    const to = [{ label: 'To', value: 'ceo@example.com' }]
    for (const kind of ['generic', 'decision', 'permission'] as const)
      expect(cardNotice({ ...base, kind, destination: to }).complete, kind).toBe(false)
    // the words are still shown (the owner reads where it goes), only the Approve gate is closed
    expect(cardNotice({ ...base, destination: to }).text).toContain('To: ceo@example.com')
    expect(cardNotice({ ...base, destination: [] }).complete).toBe(true) // the control
  })
  it('is not complete when something would be hidden: an attachment, a payload, or text past the limit', () => {
    expect(cardNotice({ ...base, attachments: [{}] }).complete).toBe(false)
    expect(cardNotice({ ...base, payload: { to: 'x' } }).complete).toBe(false)
    const long = cardNotice({ ...base, body: 'x'.repeat(2000) })
    expect(long.complete).toBe(false)
    expect(new TextEncoder().encode(long.text).length).toBeLessThanOrEqual(1200)
  })
})

describe('sealed push text', () => {
  const kind = 'reply'
  async function pair() {
    const phone = await createPhoneKeys()
    return phone
  }

  it('does not open with another phone key, a changed kind, card, device or push id', async () => {
    const phone = await pair()
    const other = await pair()
    const dev = 'd_aaaaaaaaaaaaaaaaaaaa'
    const content = richContentFor({
      kind: 'card',
      text: 'Send the invoice',
      card: { id: CARD, risk: 'low', payload_hash: HASH },
    })
    const env = await sealPush({ encPub: phone.encPub, deviceId: dev, kind: 'card', cardId: CARD, content })
    const ok = (e: unknown, o: Partial<{ k: string; c: string; d: string; key: CryptoKey }> = {}) =>
      openPush({
        envelope: e,
        encPrivate: o.key ?? phone.enc.privateKey,
        deviceId: o.d ?? dev,
        kind: o.k ?? 'card',
        cardId: o.c ?? CARD,
      })
    expect(await ok(env)).not.toBeNull()
    expect(await ok(env, { key: other.enc.privateKey })).toBeNull()
    expect(await ok(env, { k: 'reply' })).toBeNull()
    expect(await ok(env, { c: 'c_01JBF3V7Q8K2M4N6P8R0S2T4V9' })).toBeNull()
    expect(await ok(env, { d: 'd_bbbbbbbbbbbbbbbbbbbb' })).toBeNull()
    expect(await ok({ ...env, id: 'A'.repeat(22) })).toBeNull()
    const ct = b64urlDecode(env.ct)
    ct[0] = (ct[0] ?? 0) ^ 1
    expect(await ok({ ...env, ct: Buffer.from(ct).toString('base64url') })).toBeNull()
  })

  it('uses a fresh key and iv for every push', async () => {
    const phone = await pair()
    const content = richContentFor({ kind: 'reply', text: 'same' })
    const a = await sealPush({ encPub: phone.encPub, deviceId: 'd_aaaaaaaaaaaaaaaaaaaa', kind, content })
    const b = await sealPush({ encPub: phone.encPub, deviceId: 'd_aaaaaaaaaaaaaaaaaaaa', kind, content })
    expect(a.epk).not.toBe(b.epk)
    expect(a.iv).not.toBe(b.iv)
    expect(a.ct).not.toBe(b.ct)
  })
})
