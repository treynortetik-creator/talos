// A new Mac takes over without the old Mac's key (src/auth/new-mac.ts): who can ask, who can answer, and that only one yes, to this request,
// with a passkey in that moment and the device's own key, changes the Mac.
import {
  type BridgeKeyPair,
  generateBridgeKey,
  newMacProofId,
  newMacWords,
  readCloseMoved,
  signBridgeHttp,
  signDeviceProof,
  signNewMac,
} from '@talos-app/protocol'
import { FakeBridge } from '@talos-app/testkit'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { implFor } from '../../src/auth/impl.ts'
import { MAC_APP_NAME, startNewMac } from '../../src/auth/new-mac-store.ts'
import { closeCodeWithin, startRealRelay } from '../review/real-relay.ts'
import { afterEachReset, type Harness, makeHarness, newDevice, registerPasskey } from './helpers.ts'
import { softAuthenticator } from './soft-passkey.ts'

const HOST = 'relay.example.com'
type Phone = {
  cookie: string
  passkey: ReturnType<typeof softAuthenticator>
  dev: Awaited<ReturnType<typeof newDevice>>
}
type Asked = { id: string; pubkey: string }

let h: Harness
let closed: string[]
beforeEach(async () => {
  h = await makeHarness()
  closed = []
  h.fake.services.onBridgeKeyRotated = (id) => void closed.push(id)
})
afterEach(afterEachReset)

const active = () => h.state.core.activeKey()?.keyId
const code = async (r: Response) => ({ status: r.status, error: ((await r.json()) as { error?: string }).error })
const status = async (p: Phone, extra: Record<string, string> = {}) =>
  (await (await h.app.request('/api/new-mac', { headers: { Cookie: p.cookie, ...extra } })).json()) as {
    asking: { id: string; words?: string[]; pubkey?: string; name: string } | null
    moved: { by: string; here: boolean } | null
  }

/** A paired device; `name` is what the page calls it. */
async function phone(name = 'Phone'): Promise<Phone> {
  const passkey = softAuthenticator()
  await registerPasskey(h, passkey)
  const dev = await newDevice()
  const { core } = h.state
  const d = { id: dev.id as never, name, pubkeyJwk: dev.jwk, credentialId: passkey.credId, binding: 'b' }
  core.upsertDevice({ ...d, codeId: `c-${dev.id}` })
  core.setPinned(dev.id, true)
  return { passkey, dev, cookie: h.login(passkey.credId, dev.id) }
}

async function mac(
  key: BridgeKeyPair,
  over: { id?: string; ts?: number; name?: string; signer?: BridgeKeyPair; ip?: string } = {},
) {
  const ts = over.ts ?? Math.floor(h.fake.clock.now() / 1000)
  const r = { host: HOST, pubkey: key.publicKeyB64, ts, id: over.id ?? '', name: over.name ?? 'New Mac' }
  const sig = await signNewMac((over.signer ?? key).privateKey, r)
  return h.app.request('/bridge/new-mac', {
    method: 'POST',
    headers: { 'X-Forwarded-For': over.ip ?? '203.0.113.50' },
    body: JSON.stringify({ v: 1, ...r, sig }),
  })
}
const started = async (key: BridgeKeyPair, name?: string): Promise<Asked & { nonce: string }> => {
  const r = (await (await mac(key, name ? { name } : {})).json()) as { id: string; nonce: string }
  return { ...r, pubkey: key.publicKeyB64 }
}
/** The owner signs in on the new Mac. */
async function signIn(a: Asked, passkey: Phone['passkey']) {
  const { id, pubkey } = a
  const o = await h.post('/api/auth/new-mac/options', { id, pubkey })
  if (o.status !== 200) return o
  const { options } = (await o.json()) as { options: { challenge: string } }
  return h.post('/api/auth/new-mac/verify', { id, pubkey, response: passkey.assert(options.challenge) })
}
async function asking(p: Phone, key?: BridgeKeyPair) {
  const k = key ?? (await generateBridgeKey())
  const a = await started(k)
  expect((await signIn(a, p.passkey)).status).toBe(200)
  return { ...a, key: k }
}
let n = 0 // each call from its own address: the per-address limit is not what these tests are about
const from = () => ({ 'X-Forwarded-For': `198.51.100.${n++ % 250}` })
async function challenge(p: Phone, id: string) {
  const r = await h.post('/api/new-mac/options', { id }, p.cookie, from())
  return ((await r.json()) as { challenge: string }).challenge
}
async function yesBody(
  p: Phone,
  a: Asked,
  ch: string,
  by: { passkey?: Phone['passkey']; dev?: Phone['dev']; signed?: Asked } = {},
) {
  const s = by.signed ?? a
  const sig = await signDeviceProof((by.dev ?? p.dev).key.privateKey, {
    nonce: ch,
    codeId: newMacProofId(s.id, s.pubkey),
    deviceId: p.dev.id,
  })
  return { id: a.id, yes: true, response: (by.passkey ?? p.passkey).assert(ch), sig }
}
const yes = async (p: Phone, a: Asked) =>
  h.post('/api/new-mac/answer', await yesBody(p, a, await challenge(p, a.id)), p.cookie)

it('asks only after the owner signed in on the new Mac; a yes with the passkey swaps the key at once and the others hear of it', async () => {
  const [p, browser] = [await phone(), await phone('Desktop browser')]
  const old = active()
  const key = await generateBridgeKey()
  const a = await started(key, 'Studio\u202e\nMac')
  expect((await status(p)).asking).toBeNull() // a key alone shows nobody anything
  expect((await signIn(a, p.passkey)).status).toBe(200)
  const seen = (await status(browser)).asking
  expect(seen).toMatchObject({ id: a.id, name: 'Studio Mac', words: newMacWords(a) })
  expect(active()).toBe(old)
  expect(await (await mac(key, { id: a.id })).json()).not.toHaveProperty('devices')
  const removed = await phone('Removed')
  h.state.core.revokeDevice(removed.dev.id)
  expect((await yes(p, a)).status).toBe(200)
  expect(h.state.core.trustedKeys().map((k) => k.keyId)).toEqual([key.keyId])
  expect(closed).toEqual([key.keyId])
  // the new Mac hears which devices stay connected, with their keys; a removed one is not among them
  const devices = [p, browser].map((d) => ({ id: d.dev.id, pubkey_jwk: d.dev.jwk }))
  expect(await (await mac(key, { id: a.id })).json()).toMatchObject({ ok: true, state: 'yes', devices })
  expect((await status(browser)).moved).toMatchObject({ by: 'Phone', here: false })
  h.state.core.db.prepare('update auth_devices set name = ? where id = ?').run(MAC_APP_NAME, browser.dev.id)
  expect((await status(browser)).moved).toBeNull() // the new Mac's own window is told nothing
  expect(h.fake.push.intents.filter((i) => /new_mac|agent_moved/.test(i.template))).toEqual([
    { template: 'new_mac' },
    { template: 'agent_moved', except_device: p.dev.id },
  ])
  // the old Mac, coming back: its signed calls are refused
  expect((await h.bridgePost('/bridge/rotate', {})).status).toBe(401)
  expect((await signIn(await started(h.bridgeKey), softAuthenticator())).status).toBe(403)
  expect(active()).toBe(key.keyId)
})

it('a yes counts only with this passkey, this device key, this request, this session, and once', async () => {
  const [p, other] = [await phone(), await phone('Other')]
  const a = await asking(p)
  const old = active()
  const send = (body: unknown, cookie = p.cookie) => h.post('/api/new-mac/answer', body, cookie, from()).then(code)
  const failed = { status: 403, error: 'passkey_failed' }
  const ch = () => challenge(p, a.id)
  expect(await send(await yesBody(p, a, await ch(), { passkey: softAuthenticator() }))).toEqual(failed) // unknown passkey
  expect(await send(await yesBody(p, a, await ch(), { passkey: other.passkey }))).toEqual(failed) // another device's passkey
  const wrongKey = await yesBody(p, a, await ch(), { dev: other.dev })
  expect(await send(wrongKey)).toEqual({ status: 403, error: 'device_proof_invalid' })
  const otherMac = { id: a.id, pubkey: (await generateBridgeKey()).publicKeyB64 }
  const signedElse = await yesBody(p, a, await ch(), { signed: otherMac })
  expect(await send(signedElse)).toEqual({ status: 403, error: 'device_proof_invalid' })
  expect(await send(signedElse)).toEqual(failed) // its challenge is spent
  expect(await send(await yesBody(p, a, await challenge(other, a.id)))).toEqual(failed) // another session's challenge
  const login = (await (await h.post('/api/auth/login/options', {})).json()) as { challenge: string }
  expect(await send(await yesBody(p, a, login.challenge))).toEqual(failed) // a sign-in's challenge
  expect(active()).toBe(old)
  // two answers at the same moment, then a replay: one counts
  const [one, two] = [await yesBody(p, a, await ch()), await yesBody(other, a, await challenge(other, a.id))]
  const both = await Promise.all([send(one), send(two, other.cookie)])
  expect(both.map((r) => r.status).sort()).toEqual([200, 410])
  expect(await send(one)).toEqual({ status: 410, error: 'gone' })
  expect(closed).toHaveLength(1)
})

it('a no and ten minutes end the request for good; a second Mac waits its turn; three an hour', async () => {
  const p = await phone()
  const old = active()
  const a = await asking(p)
  const second = await started(await generateBridgeKey())
  expect(await signIn(second, p.passkey).then(code)).toEqual({ status: 409, error: 'other_asking' })
  const ready = await yesBody(p, a, await challenge(p, a.id))
  expect((await h.post('/api/new-mac/answer', { id: a.id, yes: false }, p.cookie)).status).toBe(200)
  expect(await h.post('/api/new-mac/answer', ready, p.cookie).then(code)).toEqual({ status: 410, error: 'gone' })
  expect(await (await mac(a.key, { id: a.id })).json()).toMatchObject({ state: 'no' })
  const b = await asking(p)
  const late = await yesBody(p, b, await challenge(p, b.id))
  h.fake.clock.advance(10 * 60_000)
  expect((await status(p)).asking).toBeNull()
  expect((await h.post('/api/new-mac/answer', late, p.cookie)).status).toBe(410)
  expect(await (await mac(b.key, { id: b.id })).json()).toMatchObject({ state: 'expired' })
  await asking(p, b.key)
  const again = await started(b.key)
  expect(await signIn(again, p.passkey).then(code)).toEqual({ status: 429, error: 'too_many' })
  expect(active()).toBe(old)
})

it('nobody asks without the new key, the address, the clock and a paired passkey', async () => {
  const key = await generateBridgeKey()
  const ts = Math.floor(h.fake.clock.now() / 1000)
  expect((await mac(key, { signer: h.bridgeKey })).status).toBe(403)
  expect((await mac(key, { ts: ts - 121 })).status).toBe(403)
  const p = await phone()
  const a = await started(key)
  expect((await mac(await generateBridgeKey(), { id: a.id })).status).toBe(410) // another key learns nothing of it
  const halfPaired = softAuthenticator() // registered through a link the Mac never said yes to
  await registerPasskey(h, halfPaired)
  expect(await signIn(a, halfPaired).then(code)).toEqual({ status: 403, error: 'passkey_failed' })
  for (let i = 0; i < 6; i++) await mac(key, { ip: '203.0.113.60' })
  expect((await mac(key, { ip: '203.0.113.60' })).status).toBe(429)
  // with every device signed out nobody is left to answer, and the new Mac is told
  h.state.core.deleteAllSessions()
  expect(await signIn(a, p.passkey).then(code)).toEqual({ status: 409, error: 'no_device' })
  expect(await (await mac(key, { id: a.id })).json()).toMatchObject({ state: 'new', no_device: true })
})

it('a removed device, a waiting one, the Mac app window and the Mac itself neither see the words nor answer', async () => {
  const [p, gone, window] = [await phone(), await phone('Gone'), await phone('Mac app')]
  const old = active()
  const a = await asking(p)
  const ready = await yesBody(gone, a, await challenge(gone, a.id))
  h.state.core.revokeDevice(gone.dev.id)
  expect((await h.post('/api/new-mac/answer', ready, gone.cookie)).status).toBe(401)
  const waiting = h.login(p.passkey.credId) // a passkey sign-in with no paired device
  expect((await h.app.request('/api/new-mac', { headers: { Cookie: waiting } })).status).toBe(403)
  const inWindow = (await status(window)).asking
  expect([inWindow?.id, inWindow?.words, inWindow?.pubkey]).toEqual([a.id, undefined, undefined])
  expect(await h.post('/api/new-mac/answer', { id: a.id, yes: false }, window.cookie).then(code)).toEqual({
    status: 403,
    error: 'other_device',
  })
  expect((await h.bridgePost('/api/new-mac/answer', { id: a.id, yes: false })).status).toBe(401) // the Mac's own signature opens nothing here
  expect(h.fake.bus.toBridgeLog).toEqual([])
  expect([(await status(p)).asking?.id, active()]).toEqual([a.id, old])
})

it('a yes prepared before the key changed in another way changes nothing', async () => {
  const p = await phone()
  const a = await asking(p)
  const body = await yesBody(p, a, await challenge(p, a.id))
  const rotated = await generateBridgeKey()
  h.state.core.rotateBridgeKey(h.bridgeKey, rotated.publicKeyB64)
  expect((await h.post('/api/new-mac/answer', body, p.cookie)).status).toBe(410)
  expect(active()).toBe(rotated.keyId)
})

it('over real sockets: the yes ends the old Mac and the window of its app at once; each is turned away, the phone stays', async () => {
  const real = await startRealRelay()
  try {
    const { core } = real.auth
    const passkey = softAuthenticator()
    core.addCredential({ credentialId: passkey.credId, publicKey: passkey.publicKey, counter: 0, deviceName: 'Phone' })
    const [p, w] = [await real.owner({ credentialId: passkey.credId }), await real.owner({ credentialId: 'mac' })]
    core.db.prepare('update auth_devices set name = ? where id = ?').run(MAC_APP_NAME, w.device.deviceId)
    const [old, window, app, next] = [real.bridge(), real.app(w), real.app(p), await generateBridgeKey()]
    await Promise.all([old.connect(), window.connect(), app.connect()])
    const [pubkey, now] = [next.publicKeyB64, Date.now()]
    const { id } = startNewMac(core.db, { pubkey, name: 'New', oldKeyId: real.bridgeKey.keyId, now })
    core.db.prepare("update auth_new_macs set state = 'asking', asked_at = ?").run(now)
    const o = (await (await real.post('/api/new-mac/options', { id }, p)).json()) as { challenge: string }
    const dev = { id: p.device.deviceId, key: p.device }
    const me = { cookie: p.cookie, passkey, dev } as unknown as Phone
    const ended = closeCodeWithin(window, 5000)
    const closing = (b: FakeBridge) =>
      new Promise((done) => b.ws?.once('close', (_c, why) => done(readCloseMoved(`${why}`))))
    const told = closing(old)
    expect((await real.post('/api/new-mac/answer', await yesBody(me, { id, pubkey }, o.challenge), p)).status).toBe(200)
    expect(await ended).toBe(4401)
    expect(await window.connectExpectingRefusal()).toBe(401)
    const get = (cookie: string) => fetch(`${real.httpBase}/api/me`, { headers: { Cookie: cookie } })
    expect([(await get(w.cookie)).status, (await get(p.cookie)).status, app.connected]).toEqual([401, 200, true])
    await vi.waitFor(() => expect(old.connected).toBe(false))
    const back = real.bridge()
    const refused = back.connectExpectingRefusal()
    const why = closing(back)
    const to = { at: expect.any(String), name: 'New' }
    expect([await refused, await why, await told]).toEqual([4401, to, to])
    // the same key by HTTP, and somebody who only knows the key's id: that one is not told where the agent went
    const http = (k: BridgeKeyPair) =>
      signBridgeHttp({ ...k, keyId: real.bridgeKey.keyId, method: 'POST', pathWithQuery: gone })
    const gone = `/bridge/devices/${p.device.deviceId}/revoke`
    const said = async (k: BridgeKeyPair) =>
      (await fetch(real.httpBase + gone, { method: 'POST', headers: { authorization: await http(k) } })).json()
    expect(await said(real.bridgeKey)).toMatchObject({ message: expect.stringMatching(/^moved .* New$/) })
    expect(await said(next)).toEqual({ error: 'unauthorized' })
    expect(implFor(real.auth).bridgeAuthRefusedAt?.()).toBeNull() // no break-in
    const live = new FakeBridge({ relayWs: real.wsBase, key: next })
    await live.connect()
    await vi.waitFor(() =>
      expect(live.rec.of('device.revoked', 'in')).toMatchObject([{ device_id: w.device.deviceId }]),
    )
    for (const s of [live, app]) s.close()
  } finally {
    await real.stop()
  }
})
