// Stripe (personal): `Stripe-Signature: t=…,v1=…[,v1=…]`, hex HMAC-SHA256(whsec, `{t}.{raw body}`), any v1 may match,
// other schemes ignored, 5 minute window. Dedup on `event.id`.
import type { NormalizedEventT } from '@talos-app/protocol'
import type { ModuleExtras } from '../generic/common.ts'
import { clean, isRecord, makeEvent, parseJson, toIso } from '../generic/common.ts'
import { hmacSha256, REPLAY_WINDOW_MS, safeEqual } from '../standard-webhooks.ts'
import type {
  IntegrationModule,
  NormalizeConnection,
  RawDelivery,
  VerifyConnection,
  VerifyRequest,
  VerifyResult,
} from '../types.ts'
import { stripeSetup } from './setup.ts'

/** Parses `t=…,v1=…,v1=…`; unknown schemes (v0 and the like) are ignored. */
export function parseSigHeader(h: string): { t: string; v1: string[] } | null {
  let t = ''
  const v1: string[] = []
  for (const part of h.split(',')) {
    const i = part.indexOf('=')
    if (i < 0) continue
    const k = part.slice(0, i).trim()
    const v = part.slice(i + 1).trim()
    if (k === 't') t = v
    else if (k === 'v1') v1.push(v)
  }
  return /^\d{1,12}$/.test(t) && v1.length > 0 ? { t, v1 } : null
}

/** Shared by Stripe and Calendly: `t=…,v1=…`, HMAC over `{t}.{body}`. Secrets are used as raw strings. */
export function verifyTimestampedHex(
  header: string | undefined,
  req: VerifyRequest,
  secrets: string[],
  windowMs: number,
): VerifyResult {
  if (!header) return { ok: false, reason: 'missing_header' }
  const p = parseSigHeader(header)
  if (!p) return { ok: false, reason: 'bad_signature_format' }
  if (Math.abs(req.now - Number(p.t) * 1000) > windowMs) return { ok: false, reason: 'stale_timestamp' }
  if (secrets.length === 0) return { ok: false, reason: 'no_valid_secret' }
  for (const s of secrets) {
    const expected = hmacSha256(s, `${p.t}.`, req.rawBody).toString('hex')
    for (const given of p.v1) if (safeEqual(expected, given)) return { ok: true }
  }
  return { ok: false, reason: 'signature_mismatch' }
}

function verify(req: VerifyRequest, conn: VerifyConnection): VerifyResult {
  const r = verifyTimestampedHex(req.headers['stripe-signature'], req, conn.secrets, REPLAY_WINDOW_MS)
  if (!r.ok) return r
  let id = ''
  try {
    const j: unknown = JSON.parse(new TextDecoder().decode(req.rawBody))
    if (isRecord(j) && typeof j.id === 'string') id = j.id
  } catch {
    /* no key */
  }
  return { ok: true, ...(id ? { deliveryKey: `stripe:${id.slice(0, 100)}` } : {}) }
}

// Stripe charge units (https://docs.stripe.com/currencies#zero-decimal). ISK and UGX use hundredths in the API.
const ZERO_DECIMAL_CURRENCIES = new Set([
  'bif',
  'clp',
  'djf',
  'gnf',
  'jpy',
  'kmf',
  'krw',
  'mga',
  'pyg',
  'rwf',
  'vnd',
  'vuv',
  'xaf',
  'xof',
  'xpf',
])

const THREE_DECIMAL_CURRENCIES = new Set(['bhd', 'jod', 'kwd', 'omr', 'tnd'])

function money(minor: unknown, currency: unknown): string {
  if (typeof minor !== 'number' || typeof currency !== 'string' || !/^[A-Za-z]{3}$/.test(currency)) return ''
  const c = currency.toLowerCase()
  const digits = ZERO_DECIMAL_CURRENCIES.has(c) ? 0 : THREE_DECIMAL_CURRENCIES.has(c) ? 3 : 2
  const amount = (minor / 10 ** digits).toFixed(digits)
  return `${amount} ${c.toUpperCase()}`
}

function normalize(raw: RawDelivery, conn: NormalizeConnection): NormalizedEventT[] {
  const j = parseJson(raw)
  if (!isRecord(j) || typeof j.type !== 'string') return []
  const obj = isRecord(j.data) && isRecord(j.data.object) ? j.data.object : {}
  const base = {
    ts: toIso(j.created, raw.receivedAt),
    dedup_key: `stripe:${clean(j.id, 100) || `${j.type}:${raw.receivedAt}`}`,
  }
  const email =
    typeof obj.customer_email === 'string'
      ? obj.customer_email
      : isRecord(obj.customer_details) && typeof obj.customer_details.email === 'string'
        ? obj.customer_details.email
        : undefined
  const actor = email ? { email } : {}
  // the payment of a subscription is told by its invoice.paid
  const received = obj.mode === 'subscription' ? 'New subscription' : 'Payment received'
  if (j.type === 'checkout.session.completed') {
    // A completed checkout is not always a paid one: bank debits and other async methods report 'unpaid' and settle later.
    const amt = money(obj.amount_total, obj.currency)
    const tail = amt ? `: ${amt}` : ''
    const status = obj.payment_status
    const [title, summary] =
      status === 'paid'
        ? [`${received}${tail}`, `Checkout completed${tail}`]
        : status === 'no_payment_required'
          ? ['Checkout completed, no payment required', 'Checkout completed. No payment was due.']
          : status === 'unpaid'
            ? [
                `Checkout completed, payment pending${tail}`,
                `Checkout completed${tail}. The payment is still pending and may yet fail.`,
              ]
            : [`Checkout completed${tail}`, `Checkout completed${tail}. Stripe did not say whether it was paid.`]
    return [makeEvent(conn, 'stripe', { kind: 'stripe.payment', title, summary, actor, priority: 'normal', ...base })]
  }
  if (j.type === 'checkout.session.async_payment_succeeded' || j.type === 'checkout.session.async_payment_failed') {
    const ok = j.type === 'checkout.session.async_payment_succeeded'
    const amt = money(obj.amount_total, obj.currency)
    const tail = amt ? `: ${amt}` : ''
    return [
      makeEvent(conn, 'stripe', {
        kind: 'stripe.payment',
        title: ok ? `${received}${tail}` : `Payment failed${tail}`,
        summary: ok
          ? `A checkout that was waiting for its payment has been paid${tail}`
          : `A checkout that was waiting for its payment did not go through${tail}. The customer was not charged.`,
        actor,
        priority: 'normal',
        ...base,
      }),
    ]
  }
  if (j.type === 'invoice.paid') {
    const amt = money(obj.amount_paid, obj.currency)
    const nothing = obj.amount_paid === 0
    return [
      makeEvent(conn, 'stripe', {
        kind: 'stripe.payment',
        title: nothing ? 'Invoice closed, nothing paid' : amt ? `Payment received: ${amt}` : 'Payment received',
        summary: nothing
          ? 'Stripe closed an invoice without a payment, as it does when a free trial starts.'
          : `Invoice paid${amt ? `: ${amt}` : ''}`,
        url: obj.hosted_invoice_url,
        actor,
        priority: 'normal',
        ...base,
      }),
    ]
  }
  if (j.type === 'charge.dispute.created') {
    const amt = money(obj.amount, obj.currency)
    return [
      makeEvent(conn, 'stripe', {
        kind: 'stripe.dispute',
        title: amt ? `Dispute opened: ${amt}` : 'Dispute opened',
        summary: `A customer disputed a charge${amt ? ` of ${amt}` : ''}${typeof obj.reason === 'string' ? ` (reason: ${clean(obj.reason, 60)})` : ''}. Evidence deadlines are short.`,
        actor,
        priority: 'high',
        ...base,
      }),
    ]
  }
  return [
    makeEvent(conn, 'stripe', {
      kind: 'stripe.event',
      title: clean(j.type, 100),
      summary: `Stripe event: ${clean(j.type, 100)}`,
      actor,
      priority: 'low',
      ...base,
    }),
  ]
}

export const integration: IntegrationModule & ModuleExtras = {
  id: 'stripe',
  setup: stripeSetup,
  verify,
  normalize,
  verifySecretField: 'signing_secret',
  toggle(key, enabled, event) {
    if (key === 'payments') return event.kind === 'stripe.payment' ? enabled : true
    if (key === 'disputes') return event.kind === 'stripe.dispute' ? enabled : true
    if (key === 'other') return event.kind === 'stripe.event' ? enabled : true
    return true
  },
}
