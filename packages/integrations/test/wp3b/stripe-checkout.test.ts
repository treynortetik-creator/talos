import { describe, expect, it } from 'vitest'
import { getIntegration } from '../../src/index.ts'
import { STRIPE_EVENTS } from '../../src/stripe/index.ts'
import { conn, fixture, raw } from '../wp3/helpers.ts'

const stripe = getIntegration('stripe')
const run = async (name: string) => (await stripe.normalize(raw(fixture(`stripe/fixtures/${name}.json`)), conn()))[0]

describe('stripe checkout.session.completed follows payment_status', () => {
  it('paid says the payment was received', async () => {
    expect(await run('checkout-paid')).toMatchObject({
      kind: 'stripe.payment',
      title: 'Payment received: 25.00 USD',
      summary: 'Checkout completed: 25.00 USD',
    })
  })
  it('unpaid (an async method such as a bank debit) never says received: the payment is pending', async () => {
    const e = await run('checkout-unpaid')
    expect(e).toMatchObject({ kind: 'stripe.payment', priority: 'normal' })
    expect(e?.title).toBe('Checkout completed, payment pending: 25.00 USD')
    expect(`${e?.title} ${e?.summary}`).not.toMatch(/received/i)
    expect(e?.summary).toContain('pending')
  })
  it('no_payment_required says so and not that money arrived', async () => {
    const e = await run('checkout-nopay')
    expect(e?.title).toBe('Checkout completed, no payment required')
    expect(`${e?.title} ${e?.summary}`).not.toMatch(/received/i)
  })
  it('a session with no payment_status never claims a payment was received', async () => {
    const body = JSON.stringify({
      id: 'evt_x',
      type: 'checkout.session.completed',
      data: { object: { amount_total: 100, currency: 'usd' } },
    })
    const e = (await stripe.normalize(raw(body), conn()))[0]
    expect(e?.title).not.toMatch(/received/i)
  })
  it('invoice.paid still says received', async () => {
    const body = JSON.stringify({
      id: 'evt_i',
      type: 'invoice.paid',
      data: { object: { amount_paid: 1500, currency: 'eur' } },
    })
    expect((await stripe.normalize(raw(body), conn()))[0]?.title).toBe('Payment received: 15.00 EUR')
  })
  it('the delayed outcome of an unpaid checkout: succeeded says received, failed says failed (normal priority)', async () => {
    const ok = await run('checkout-async-succeeded')
    expect(ok).toMatchObject({ kind: 'stripe.payment', priority: 'normal', title: 'Payment received: 25.00 USD' })
    const bad = await run('checkout-async-failed')
    expect(bad).toMatchObject({ kind: 'stripe.payment', priority: 'normal', title: 'Payment failed: 25.00 USD' })
    expect(bad?.summary).not.toMatch(/received|paid/i)
  })
  it('the endpoint subscribes to both delayed-payment events, and the setup text names them', async () => {
    expect(STRIPE_EVENTS).toContain('checkout.session.async_payment_succeeded')
    expect(STRIPE_EVENTS).toContain('checkout.session.async_payment_failed')
    const text = JSON.stringify(getIntegration('stripe').setup.connect)
    for (const e of STRIPE_EVENTS) expect(text).toContain(e)
  })
})

it('displays the full amount of a zero-decimal XOF invoice', async () => {
  const invoice = { type: 'invoice.paid', id: 'evt_invoice', data: { object: { amount_paid: 1500, currency: 'xof' } } }
  const [payment] = await stripe.normalize(raw(JSON.stringify(invoice)), conn({ integration: 'stripe' }))
  expect(payment?.title).toBe('Payment received: 1500 XOF')
})
