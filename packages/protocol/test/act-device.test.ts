// gate-reads: packages/protocol/fixtures/act-device/*
import { describe, expect, it } from 'vitest'
import V from '../fixtures/act-device/vectors.json' with { type: 'json' }
import { actCardSigningInput, actCertAppOnly, checkNativeAct } from '../src/index.ts'

const NOW = Date.parse(V.now)

describe('committed vectors', () => {
  it('the frame passes the whole chain, and the signed string is the documented one', async () => {
    const r = await checkNativeAct(V.frame, V.device_pub as never, NOW)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.cert?.act_pub).toBe(JSON.parse(V.cert_json).act_pub)
    expect(
      actCardSigningInput({
        device_id: V.frame.device_id,
        id: V.frame.id,
        ts: V.frame.ts,
        grant_osig: JSON.parse(V.frame.grant).osig,
        cert_osig: JSON.parse(V.cert_json).osig,
        body: V.frame.body,
      }),
    ).toBe(V.signing_input)
  })

  for (const r of V.rejects) {
    it(`refuses: ${r.name}`, async () => {
      const out = await checkNativeAct(r.frame, V.device_pub as never, NOW)
      expect(out).toEqual({ ok: false, reason: r.reason })
    })
  }
})

describe('actCertAppOnly: cards whose yes needs the app’s own signed tap', () => {
  const card = (over: Record<string, unknown>) =>
    ({
      kind: 'generic',
      title: 'Card',
      primary_label: 'Yes',
      destination: [],
      fields: [],
      payload: undefined,
      ...over,
    }) as never
  it('is true for a dialog card and for the bridge’s app-only payloads', () => {
    for (const kind of ['dialog', 'secret', 'undo']) expect(actCertAppOnly(card({ kind })), kind).toBe(true)
    expect(actCertAppOnly(card({ kind: 'config', payload: { thread_offer: {} } }))).toBe(true)
    for (const k of ['permission_mode', 'update_resend', 'session_error', 'peer_address', 'screen_allow', 'slack_send'])
      expect(actCertAppOnly(card({ payload: { v: 1, [k]: {} } })), k).toBe(true)
    expect(actCertAppOnly(card({ fields: [{ key: 'talos_cli', label: 'x', value: 'y' }] }))).toBe(true)
  })
})
