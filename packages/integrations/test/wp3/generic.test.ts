import { NormalizedEvent } from '@talos-app/protocol'
import { describe, expect, it } from 'vitest'
import { getIntegration } from '../../src/index.ts'
import { signStandard } from '../../src/standard-webhooks.ts'
import { conn, enc, fixture, NOW, OTHER_SECRET, raw, SECRET, signedReq } from './helpers.ts'

const generic = getIntegration('generic')
const BODY = '{"title":"hello"}'
const req = (headers: Record<string, string>, body = BODY) => ({
  headers,
  rawBody: enc(body),
  url: 'https://relay.example.com/hook/generic/cn_x',
  now: NOW,
})

describe('generic verifier', () => {
  it('accepts a Bearer secret and dedups on Idempotency-Key, else the body hash', async () => {
    const a = await generic.verify(req({ authorization: `Bearer ${SECRET}` }), { secrets: [SECRET], extra: {} })
    expect(a.ok && a.deliveryKey?.startsWith('body:')).toBe(true)
    const b = await generic.verify(req({ authorization: `Bearer ${SECRET}`, 'idempotency-key': 'k1' }), {
      secrets: [SECRET],
      extra: {},
    })
    expect(b).toEqual({ ok: true, deliveryKey: 'idem:k1' })
  })

  // A Google Calendar event ID can be 1,024 characters, so two keys may differ only far into the text.
  it.each([199, 200, 201, 255, 256, 257, 1100])('tells keys apart that differ only after %i characters', async (n) => {
    const c = { secrets: [SECRET], extra: {} }
    const keys = ['a', 'b', 'a'].map((end) => 'x'.repeat(n) + end)
    const verified = await Promise.all(
      keys.map((k) => generic.verify(req({ authorization: `Bearer ${SECRET}`, 'idempotency-key': k }), c)),
    )
    const delivery = verified.map((v) => (v.ok ? v.deliveryKey : undefined))
    expect(delivery[0]).toMatch(/^idem:/)
    expect(delivery[1]).not.toBe(delivery[0])
    expect(delivery[2]).toBe(delivery[0]) // a retry is still the same delivery
    for (const header of ['idempotency-key', 'webhook-id']) {
      const events = await Promise.all(
        keys.map((k) => generic.normalize(raw(JSON.parse(BODY), { [header]: k }), conn())),
      )
      const dedup = events.map((e) => e[0]?.dedup_key)
      expect(dedup[1], header).not.toBe(dedup[0])
      expect(dedup[2], header).toBe(dedup[0])
    }
  })

  it('rejects a wrong Bearer secret, a missing header and a malformed one', async () => {
    const c = { secrets: [SECRET], extra: {} }
    expect(await generic.verify(req({ authorization: `Bearer ${OTHER_SECRET}` }), c)).toEqual({
      ok: false,
      reason: 'secret_mismatch',
    })
    expect(await generic.verify(req({}), c)).toEqual({ ok: false, reason: 'missing_header' })
    expect(await generic.verify(req({ authorization: `Basic ${SECRET}` }), c)).toEqual({
      ok: false,
      reason: 'bad_authorization',
    })
  })

  it('accepts a rotated (old) Bearer secret alongside the new one', async () => {
    const c = { secrets: [OTHER_SECRET, SECRET], extra: {} }
    expect((await generic.verify(req({ authorization: `Bearer ${SECRET}` }), c)).ok).toBe(true)
    expect((await generic.verify(req({ authorization: `Bearer ${OTHER_SECRET}` }), c)).ok).toBe(true)
  })

  it('also accepts Standard Webhooks headers, and checks them strictly', async () => {
    const c = { secrets: [SECRET], extra: {} }
    expect((await generic.verify(signedReq(BODY), c)).ok).toBe(true)
    expect((await generic.verify({ ...signedReq(BODY), rawBody: enc('{"title":"x"}') }, c)).ok).toBe(false)
    const stale = { ...signedReq(BODY), headers: signStandard({ secret: SECRET, id: 'm1', timestampS: 1, body: BODY }) }
    expect(await generic.verify(stale, c)).toEqual({ ok: false, reason: 'stale_timestamp' })
  })
})

describe('generic normalizer', () => {
  const run = (name: string, c = conn()) =>
    generic.normalize(raw(fixture(`generic/fixtures/${name}.json`), { 'webhook-id': 'msg_1' }), c)

  it('drops a javascript: url instead of passing it on', async () => {
    const [e] = await run('javascript-url')
    expect(e).toBeDefined()
    expect(e?.url).toBeUndefined()
    expect(NormalizedEvent.safeParse(e).success).toBe(true)
  })

  it('maps fields with the JSON pointers the wizard stored', async () => {
    const [e] = await run(
      'nested',
      conn({ extra: { map_title: '/issue/title', map_summary: '/issue/body', map_url: '/issue/html_url' } }),
    )
    expect(e).toMatchObject({
      title: 'Login fails on Safari',
      summary: 'Steps to reproduce are attached.',
      url: 'https://example.com/issues/7',
    })
  })

  it('survives non-JSON, arrays, empty bodies and hostile text', async () => {
    for (const body of [
      'not json at all',
      '[1,2,3]',
      '',
      '"just a string"',
      '{"title":"\\u0000\\u202e evil \\n\\n title"}',
    ]) {
      const events = await generic.normalize(raw(body), conn())
      expect(events).toHaveLength(1)
      expect(NormalizedEvent.safeParse(events[0]).success, body).toBe(true)
      for (const ch of events[0]?.title ?? '')
        expect(ch.charCodeAt(0) >= 32 && ch !== String.fromCharCode(0x202e)).toBe(true)
    }
  })

  it('clamps long strings to the schema limits', async () => {
    const [e] = await generic.normalize(
      raw(JSON.stringify({ title: 'x'.repeat(900), summary: 'y'.repeat(900) })),
      conn(),
    )
    expect(e?.title.length).toBeLessThanOrEqual(200)
    expect(e?.summary.length).toBeLessThanOrEqual(280)
  })
})

describe('zapier, make and n8n', () => {
  it('maps a title inside a top-level array', async () => {
    const [event] = await generic.normalize(
      raw(JSON.stringify([{ subject: 'Build finished' }])),
      conn({ extra: { map_title: '/0/subject' } }),
    )
    expect(event?.title).toBe('Build finished')
  })
})
