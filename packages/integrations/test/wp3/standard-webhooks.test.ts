import { describe, expect, it } from 'vitest'
import { signStandard, verifyStandard } from '../../src/standard-webhooks.ts'
import { enc, NOW, OTHER_SECRET, SECRET, signedReq } from './helpers.ts'

const BODY = '{"test": 2432232314}'

describe('Standard Webhooks verifier', () => {
  it('reproduces the published test vector', () => {
    const h = signStandard({ secret: SECRET, id: 'msg_p5jXN8AQM9LWM0D4loKWxJek', timestampS: 1614265330, body: BODY })
    expect(h['webhook-signature']).toBe('v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=')
    const res = verifyStandard(
      { headers: h, rawBody: enc(BODY), url: 'https://x.example.com', now: 1614265330 * 1000 },
      { secrets: [SECRET] },
    )
    expect(res).toEqual({ ok: true, deliveryKey: 'wh:msg_p5jXN8AQM9LWM0D4loKWxJek' })
  })

  it('rejects a tampered body', () => {
    const req = signedReq(BODY)
    expect(verifyStandard({ ...req, rawBody: enc(`${BODY} `) }, { secrets: [SECRET] })).toEqual({
      ok: false,
      reason: 'signature_mismatch',
    })
  })

  it('rejects the wrong secret', () => {
    expect(verifyStandard(signedReq(BODY), { secrets: [OTHER_SECRET] })).toEqual({
      ok: false,
      reason: 'signature_mismatch',
    })
  })

  it('rejects missing headers', () => {
    const req = signedReq(BODY)
    for (const h of ['webhook-id', 'webhook-timestamp', 'webhook-signature']) {
      const headers = { ...req.headers }
      delete headers[h]
      expect(verifyStandard({ ...req, headers }, { secrets: [SECRET] })).toEqual({
        ok: false,
        reason: 'missing_header',
      })
    }
  })

  it('rejects a stale or future timestamp but allows the edge of the window', () => {
    const old = signedReq(BODY, SECRET, { tsS: Math.floor(NOW / 1000) - 301 })
    const future = signedReq(BODY, SECRET, { tsS: Math.floor(NOW / 1000) + 301 })
    const edge = signedReq(BODY, SECRET, { tsS: Math.floor(NOW / 1000) - 299 })
    expect(verifyStandard(old, { secrets: [SECRET] })).toEqual({ ok: false, reason: 'stale_timestamp' })
    expect(verifyStandard(future, { secrets: [SECRET] })).toEqual({ ok: false, reason: 'stale_timestamp' })
    expect(verifyStandard(edge, { secrets: [SECRET] }).ok).toBe(true)
  })

  it('a rotated secret: both the new and the old one verify', () => {
    const signedWithOld = signedReq(BODY, SECRET)
    const signedWithNew = signedReq(BODY, OTHER_SECRET)
    const secrets = [OTHER_SECRET, SECRET]
    expect(verifyStandard(signedWithOld, { secrets }).ok).toBe(true)
    expect(verifyStandard(signedWithNew, { secrets }).ok).toBe(true)
    expect(verifyStandard(signedWithOld, { secrets: [OTHER_SECRET] }).ok).toBe(false)
  })
})
