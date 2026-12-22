// gate-reads: packages/protocol/fixtures/act-device/*
// The act-device certificate and a card Approve signed by the key it names: the committed vectors, then every way the chain
// must refuse. Keys here are throwaway software keys; on a phone the act key lives in the Secure Enclave.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import V from '../fixtures/act-device/vectors.json' with { type: 'json' }
import {
  APP_SIGNED_PAYLOADS,
  actCardSigningInput,
  actCertAppOnly,
  checkActCert,
  checkNativeAct,
  createDeviceKey,
  createPhoneKeys,
  newUlid,
  signActDeviceCert,
  signNativeAct,
  signNativeGrant,
} from '../src/index.ts'

const NOW = Date.parse(V.now)

describe('committed vectors', () => {
  it('the certificate verifies under the device key, with no expiry', async () => {
    const c = await checkActCert(JSON.parse(V.cert_json), V.device_pub as never)
    expect(c.ok).toBe(true)
    expect(Object.keys(JSON.parse(V.cert_json)).sort()).toEqual(
      ['act_pub', 'device_id', 'nonce', 'osig', 'ts', 'type', 'v'].sort(),
    )
    // years later it still verifies: device revoke is the only off switch
    expect((await checkActCert(JSON.parse(V.cert_json), V.device_pub as never)).ok).toBe(true)
  })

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

async function world() {
  const dev = await createDeviceKey()
  const phone = await createPhoneKeys()
  const enclave = await createPhoneKeys() // stands in for the Secure Enclave key
  const grant = await signNativeGrant({
    deviceId: dev.deviceId,
    devicePrivateKey: dev.privateKey,
    encPub: phone.encPub,
    actPub: phone.actPub,
    nowMs: NOW,
    scopes: ['reply'], // an act certificate needs no approve_low
  })
  const cert = await signActDeviceCert({
    deviceId: dev.deviceId,
    devicePrivateKey: dev.privateKey,
    actPub: enclave.actPub,
    nowMs: NOW,
  })
  const approve = {
    a: 'approve' as const,
    card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4V7',
    payload_hash: `sha256:${'a'.repeat(64)}`,
    shown: `sha256:${'b'.repeat(64)}`,
    shown_v: '3' as const,
  }
  const sign = (over: Partial<Parameters<typeof signNativeAct>[0]> = {}) =>
    signNativeAct({
      deviceId: dev.deviceId,
      id: newUlid(),
      ts: new Date(NOW).toISOString(),
      grant,
      body: approve,
      cert,
      actPrivateKey: enclave.act.privateKey,
      ...over,
    })
  return { dev, phone, enclave, grant, cert, approve, sign }
}

describe('checkNativeAct with a certificate', () => {
  it('refuses a certificate signed by another key than the pinned device', async () => {
    const w = await world()
    const stranger = await createDeviceKey()
    const forged = await signActDeviceCert({
      deviceId: w.dev.deviceId,
      devicePrivateKey: stranger.privateKey,
      actPub: w.enclave.actPub,
      nowMs: NOW,
    })
    expect(await checkNativeAct(await w.sign({ cert: forged }), w.dev.publicJwk, NOW)).toEqual({
      ok: false,
      reason: 'bad_cert',
    })
  })

  it('does not let the signature move to another card, hash or certificate', async () => {
    const w = await world()
    const f = await w.sign()
    const other = JSON.stringify({ ...w.approve, card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4V8' })
    expect(await checkNativeAct({ ...f, body: other }, w.dev.publicJwk, NOW)).toEqual({
      ok: false,
      reason: 'bad_act_signature',
    })
    const hash = JSON.stringify({ ...w.approve, payload_hash: `sha256:${'c'.repeat(64)}` })
    expect((await checkNativeAct({ ...f, body: hash }, w.dev.publicJwk, NOW)).ok).toBe(false)
    const second = await signActDeviceCert({
      deviceId: w.dev.deviceId,
      devicePrivateKey: w.dev.privateKey,
      actPub: w.enclave.actPub,
      nowMs: NOW,
    })
    expect(await checkNativeAct({ ...f, cert: JSON.stringify(second) }, w.dev.publicJwk, NOW)).toEqual({
      ok: false,
      reason: 'bad_act_signature',
    })
  })

  it('does not let a certificate be stripped to pass as a notification-key tap', async () => {
    const w = await world()
    const { cert: _gone, ...stripped } = await w.sign()
    expect((await checkNativeAct(stripped, w.dev.publicJwk, NOW)).ok).toBe(false)
  })

  it('approves only: a Reply signed with the certified key is out of scope', async () => {
    const w = await world()
    const f = await w.sign({ body: { a: 'reply', thread_id: 'general', text: 'hi' } })
    expect(await checkNativeAct(f, w.dev.publicJwk, NOW)).toEqual({ ok: false, reason: 'scope' })
  })

  it('keeps the tap age rule', async () => {
    const w = await world()
    const f = await w.sign()
    expect(await checkNativeAct(f, w.dev.publicJwk, NOW + 11 * 60_000)).toEqual({ ok: false, reason: 'act_stale' })
  })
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
  it('is false for every ordinary kind', () => {
    for (const kind of ['decision', 'generic', 'email', 'deploy', 'purchase', 'publish', 'message', 'delete', 'config'])
      expect(actCertAppOnly(card({ kind })), kind).toBe(false)
  })
  it('is true for a dialog card and for the bridge’s app-only payloads', () => {
    expect(actCertAppOnly(card({ kind: 'dialog' }))).toBe(true)
    for (const k of ['permission_mode', 'update_resend', 'session_error', 'peer_address', 'screen_allow', 'slack_send'])
      expect(actCertAppOnly(card({ payload: { v: 1, [k]: {} } })), k).toBe(true)
    expect(actCertAppOnly(card({ fields: [{ key: 'talos_cli', label: 'x', value: 'y' }] }))).toBe(true)
  })
})

describe('the docs name every card a notification cannot approve', () => {
  // Keyed by the code's own list, so a new app-only kind fails here until both documents say it.
  const NAMED: Record<
    (typeof APP_SIGNED_PAYLOADS)[number] | 'dialog' | 'talos_cli' | 'repeated_id' | 'hidden_words',
    RegExp
  > = {
    hidden_words: /words the notification hides/i,
    dialog: /menu/i,
    talos_cli: /(Talos|`talos-app`) commands/i,
    repeated_id: /(request id repeated|repeated request id)/i,
    permission_mode: /permission-mode change/i,
    update_resend: /send a turn again/i,
    session_error: /session error/i,
    peer_address: /peer address/i,
    screen_allow: /screen-access consent/i,
    slack_send: /Slack reply/i,
  }
  const part = (file: string, from: string, to: string) => {
    const text = readFileSync(new URL(`../../../${file}`, import.meta.url), 'utf8')
    const start = text.indexOf(from)
    expect(start, `${file}: ${from}`).toBeGreaterThanOrEqual(0)
    return text.slice(start, text.indexOf(to, start + from.length)).replace(/\s+/g, ' ')
  }
  it.each([
    ['CHANGELOG.md', '## Approve any card straight from its iPhone notification', '\n## '],
    ['docs/SECURITY.md', '**Still answered in the app:**', '\n- **'],
  ])('%s', (file, from, to) => {
    const text = part(file, from, to)
    for (const k of APP_SIGNED_PAYLOADS) expect(Object.keys(NAMED)).toContain(k)
    for (const [kind, words] of Object.entries(NAMED)) expect(text, kind).toMatch(words)
  })
})
