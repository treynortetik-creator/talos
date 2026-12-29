import { NormalizedEvent } from '@talos-app/protocol'
import { describe, expect, it } from 'vitest'
import { safeUrl, toIso } from '../../src/generic/common.ts'
import { getIntegration } from '../../src/index.ts'
import { conn, enc, fixture, NOW, OTHER_SECRET, raw, SECRET } from './helpers.ts'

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
})

it('drops only links that grow beyond the event limit when escaped', () => {
  expect(safeUrl(`https://example.com/post/${'文章'.repeat(150)}`)).toBeUndefined()
  expect(safeUrl('https://example.com/文')).toBe('https://example.com/%E6%96%87')
})

it('converts epoch seconds and substitutes receipt time for dates outside the protocol', () => {
  expect(toIso(1_700_000_000, NOW)).toBe('2023-11-14T22:13:20.000Z')
  expect(toIso(253402300800000, NOW)).toBe(new Date(NOW).toISOString())
})
