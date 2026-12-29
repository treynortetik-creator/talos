import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { catalog } from '../../src/index.ts'
import { parseSigHeader } from '../../src/stripe/index.ts'
import { conn, fixture, NOW, raw } from '../wp3/helpers.ts'

const enc = (s: string) => new TextEncoder().encode(s)
const nowS = Math.floor(NOW / 1000)
const vr = (headers: Record<string, string>, body: string, now = NOW) => ({
  headers,
  rawBody: enc(body),
  url: 'u',
  now,
})

describe('linear', () => {
  const linear = catalog.linear
  const S = 'lin_wh_secret_example'
  const body = fixture('linear/fixtures/issue.json')
  const h = (b: string, secret = S) => ({
    'linear-signature': createHmac('sha256', secret).update(b).digest('hex'),
    'linear-delivery': 'del-1',
  })
  const c = { secrets: [S], extra: {} }
  it('verifies hex HMAC of the raw body and the 60 s webhookTimestamp window', async () => {
    expect(await linear.verify(vr(h(body), body), c)).toEqual({ ok: true, deliveryKey: 'linear:del-1' })
    expect((await linear.verify(vr(h(body), `${body} `), c)).ok).toBe(false)
    expect((await linear.verify(vr(h(body, 'x'), body), c)).ok).toBe(false)
    expect(await linear.verify(vr({}, body), c)).toEqual({ ok: false, reason: 'missing_header' })
    expect(await linear.verify(vr(h(body), body, NOW + 61_000), c)).toEqual({ ok: false, reason: 'stale_timestamp' })
    expect((await linear.verify(vr(h(body), body, NOW + 59_000), c)).ok).toBe(true)
    const noTs = '{"type":"Issue"}'
    expect(await linear.verify(vr(h(noTs), noTs), c)).toEqual({ ok: false, reason: 'missing_timestamp' })
    expect((await linear.verify(vr(h(body, 'old'), body), { secrets: [S, 'old'], extra: {} })).ok).toBe(true)
  })
})

describe('stripe', () => {
  const stripe = catalog.stripe
  const S = 'whsec_test_example_secret_value'
  const body = fixture('stripe/fixtures/dispute.json')
  const sh = (b: string, t = nowS, secret = S) =>
    `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${b}`).digest('hex')}`
  const c = { secrets: [S], extra: {} }
  it('verifies t=…,v1=… over "{t}.{body}"; any v1 may match; other schemes are ignored', async () => {
    expect(await stripe.verify(vr({ 'stripe-signature': sh(body) }, body), c)).toEqual({
      ok: true,
      deliveryKey: 'stripe:evt_0EXAMPLE1',
    })
    const multi = `${sh(body)},v1=${'0'.repeat(64)},v0=junk`
    expect((await stripe.verify(vr({ 'stripe-signature': multi }, body), c)).ok).toBe(true)
    const onlyBad = `t=${nowS},v1=${'0'.repeat(64)},v0=${createHmac('sha256', S).update(`${nowS}.${body}`).digest('hex')}`
    expect((await stripe.verify(vr({ 'stripe-signature': onlyBad }, body), c)).ok).toBe(false)
    expect((await stripe.verify(vr({ 'stripe-signature': sh(body) }, `${body} `), c)).ok).toBe(false)
    expect((await stripe.verify(vr({ 'stripe-signature': sh(body, nowS, 'x') }, body), c)).ok).toBe(false)
    expect(await stripe.verify(vr({ 'stripe-signature': sh(body, nowS - 301) }, body), c)).toEqual({
      ok: false,
      reason: 'stale_timestamp',
    })
    expect(await stripe.verify(vr({}, body), c)).toEqual({ ok: false, reason: 'missing_header' })
    expect(
      (await stripe.verify(vr({ 'stripe-signature': sh(body, nowS, 'old') }, body), { secrets: [S, 'old'], extra: {} }))
        .ok,
    ).toBe(true)
    expect(parseSigHeader('garbage')).toBeNull()
  })
  it.each([
    ['checkout-unpaid', 'pending'],
    ['checkout-async-succeeded', 'received'],
    ['checkout-async-failed', 'failed'],
  ])('reports %s with the right payment state', async (name, state) => {
    const [event] = await stripe.normalize(raw(fixture(`stripe/fixtures/${name}.json`)), conn())
    expect(event?.title.toLowerCase()).toContain(state)
    expect(event?.title).toContain('25.00 USD')
    if (state !== 'received') expect(`${event?.title} ${event?.summary}`).not.toMatch(/received/i)
  })
  it.each([
    ['eur', '15.00 EUR'],
    ['xof', '1500 XOF'],
    ['kwd', '1.500 KWD'],
  ])('uses the correct minor units for %s', async (currency, amount) => {
    const invoice = { type: 'invoice.paid', id: 'evt_invoice', data: { object: { amount_paid: 1500, currency } } }
    const [event] = await stripe.normalize(raw(JSON.stringify(invoice)), conn({ integration: 'stripe' }))
    expect(event?.title).toContain(amount)
  })
  it('a new subscription is told as a payment once, and a free trial never', async () => {
    const title = async (type: string, object: object) =>
      (await stripe.normalize(raw(JSON.stringify({ type, id: 'e', data: { object } })), conn()))[0]?.title
    const session = { mode: 'subscription', payment_status: 'paid', amount_total: 2000, currency: 'usd' }
    expect(await title('checkout.session.completed', session)).toBe('New subscription: 20.00 USD')
    expect(await title('invoice.paid', { amount_paid: 0, currency: 'usd' })).toBe('Invoice closed, nothing paid')
  })
})

describe('calendly', () => {
  const calendly = catalog.calendly
  const S = 'calendly-signing-key-example'
  const body = fixture('calendly/fixtures/booked.json')
  const sh = (b: string, t = nowS, secret = S) =>
    `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${b}`).digest('hex')}`
  const c = { secrets: [S], extra: {} }
  it('verifies over "{t}.{body}" within 3 minutes', async () => {
    const r = await calendly.verify(vr({ 'calendly-webhook-signature': sh(body) }, body), c)
    expect(r).toMatchObject({ ok: true })
    expect((await calendly.verify(vr({ 'calendly-webhook-signature': sh(body) }, `${body} `), c)).ok).toBe(false)
    expect((await calendly.verify(vr({ 'calendly-webhook-signature': sh(body, nowS, 'x') }, body), c)).ok).toBe(false)
    expect(await calendly.verify(vr({ 'calendly-webhook-signature': sh(body, nowS - 181) }, body), c)).toEqual({
      ok: false,
      reason: 'stale_timestamp',
    })
    expect((await calendly.verify(vr({ 'calendly-webhook-signature': sh(body, nowS - 179) }, body), c)).ok).toBe(true)
    expect(await calendly.verify(vr({}, body), c)).toEqual({ ok: false, reason: 'missing_header' })
  })
  it('replay: the same booking has the same delivery and dedup keys', async () => {
    const a = await calendly.verify(vr({ 'calendly-webhook-signature': sh(body) }, body), c)
    const b = await calendly.verify(vr({ 'calendly-webhook-signature': sh(body, nowS + 5) }, body), c)
    expect(a).toEqual(b)
    // The key is really there (two empty results would also be equal) and names this booking.
    expect(a).toMatchObject({ ok: true })
    const key = (a as { deliveryKey?: string }).deliveryKey
    expect(typeof key).toBe('string')
    expect(key).toBe('calendly:invitee.created:https://api.calendly.com/scheduled_events/E1/invitees/I1')
    // A different booking gets a different key, so a replay is told apart from a new delivery.
    const other = body.replace('/invitees/I1', '/invitees/I2')
    expect(other).not.toBe(body)
    const c2 = await calendly.verify(vr({ 'calendly-webhook-signature': sh(other) }, other), c)
    expect((c2 as { deliveryKey?: string }).deliveryKey).not.toBe(key)
  })
})
