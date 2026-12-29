import {
  b64urlEncode,
  generateBridgeKey,
  newChallengeNonce,
  signBridgeHttp,
  signChallenge,
  signRotation,
} from '@talos-app/protocol'
import { FakeBridge, fakeClock } from '@talos-app/testkit'
import { afterEach, describe, expect, it } from 'vitest'
import type WebSocket from 'ws'
import { verifyBridgeHello } from '../../src/auth/contract.ts'
import { AuthCore } from '../../src/auth/core.ts'
import { type RealRelay, startRealRelay } from '../review/real-relay.ts'
import { afterEachReset, makeHarness } from './helpers.ts'

afterEach(afterEachReset)

const challengeFor = (h: Awaited<ReturnType<typeof makeHarness>>) => ({
  nonce: newChallengeNonce(),
  relay_host: 'relay.example.com',
  server_time: Math.floor(h.fake.clock.now() / 1000),
})

describe('bridge hello (Ed25519 challenge)', () => {
  it('rejects a wrong key (unknown key_id, and a known key_id with another key signing)', async () => {
    const h = await makeHarness()
    const other = await generateBridgeKey()
    const ch = challengeFor(h)
    const bySigner = await signChallenge(other.privateKey, ch)
    expect(
      (await verifyBridgeHello({ hello: { key_id: other.keyId, sig: bySigner }, challenge: ch, ip: 'a' })).ok,
    ).toBe(false)
    expect(
      (await verifyBridgeHello({ hello: { key_id: h.bridgeKey.keyId, sig: bySigner }, challenge: ch, ip: 'a' })).ok,
    ).toBe(false)
  })

  it("rejects a hello signed for another socket's nonce, and a nonce used twice", async () => {
    const h = await makeHarness()
    const a = challengeFor(h)
    const b = challengeFor(h)
    const sigA = await signChallenge(h.bridgeKey.privateKey, a)
    expect(
      (await verifyBridgeHello({ hello: { key_id: h.bridgeKey.keyId, sig: sigA }, challenge: b, ip: 'a' })).ok,
    ).toBe(false)
    expect(
      (await verifyBridgeHello({ hello: { key_id: h.bridgeKey.keyId, sig: sigA }, challenge: a, ip: 'a' })).ok,
    ).toBe(true)
    const again = await verifyBridgeHello({ hello: { key_id: h.bridgeKey.keyId, sig: sigA }, challenge: a, ip: 'a' })
    expect(again).toEqual({ ok: false, reason: 'nonce replayed' })
  })

  it('rejects a challenge for another relay host', async () => {
    const h = await makeHarness()
    const ch = { ...challengeFor(h), relay_host: 'evil.example.net' }
    const sig = await signChallenge(h.bridgeKey.privateKey, ch)
    expect((await verifyBridgeHello({ hello: { key_id: h.bridgeKey.keyId, sig }, challenge: ch, ip: 'a' })).ok).toBe(
      false,
    )
  })

  it('5 failed hellos in 10 minutes block the IP for an hour for strangers; the right key still gets in', async () => {
    const h = await makeHarness()
    const other = await generateBridgeKey()
    const attempt = async (key: typeof other, ip = '198.51.100.5') => {
      const challenge = challengeFor(h)
      const hello = { key_id: key.keyId, sig: await signChallenge(key.privateKey, challenge) }
      return verifyBridgeHello({ hello, challenge, ip })
    }
    for (let i = 0; i < 5; i++) await attempt(other)
    const blocked = { ok: false, reason: 'ip_blocked' }
    expect(await attempt(other)).toEqual(blocked)
    expect(await attempt(other, '198.51.100.6')).not.toEqual(blocked)
    expect((await attempt(h.bridgeKey)).ok).toBe(true)
    h.fake.clock.advance(3600_000 + 1000)
    expect(await attempt(other)).not.toEqual(blocked)
  })
})

describe('bridge HTTP signatures', () => {
  const enrollBody = (h: Awaited<ReturnType<typeof makeHarness>>) => ({
    code_id: '0'.repeat(16),
    code_auth_hash: '0'.repeat(64),
    expires_at: new Date(h.fake.clock.now() + 600_000).toISOString(),
  })

  it('a valid request passes; skew of 3 minutes is 401; a nonce replay is 401', async () => {
    const h = await makeHarness()
    const body = { ...enrollBody(h) }
    expect((await h.bridgePost('/bridge/enroll', body)).status).toBe(200)
    const now = Math.floor(h.fake.clock.now() / 1000)
    expect((await h.bridgePost('/bridge/enroll', body, { ts: now - 180 })).status).toBe(401)
    expect((await h.bridgePost('/bridge/enroll', body, { ts: now + 180 })).status).toBe(401)
    expect((await h.bridgePost('/bridge/enroll', body, { ts: now - 100 })).status).toBe(200)
    const nonce = b64urlEncode(crypto.getRandomValues(new Uint8Array(16)))
    expect((await h.bridgePost('/bridge/enroll', body, { nonce })).status).toBe(200)
    expect((await h.bridgePost('/bridge/enroll', body, { nonce })).status).toBe(401)
  })

  it('a body altered after signing, an unknown key and a missing header are 401', async () => {
    const h = await makeHarness()
    const other = await generateBridgeKey()
    expect((await h.bridgePost('/bridge/enroll', enrollBody(h), { key: other })).status).toBe(401)
    expect(
      (await h.app.request('/bridge/enroll', { method: 'POST', body: JSON.stringify(enrollBody(h)) })).status,
    ).toBe(401)
    // Control: the exact bytes that were signed go through; changing one field afterwards does not.
    const signedBody = JSON.stringify(enrollBody(h))
    const authorization = await signBridgeHttp({
      privateKey: h.bridgeKey.privateKey,
      keyId: h.bridgeKey.keyId,
      method: 'POST',
      pathWithQuery: '/bridge/enroll',
      body: signedBody,
      ts: Math.floor(h.fake.clock.now() / 1000),
    })
    const send = (body: string) =>
      h.app.request('/bridge/enroll', { method: 'POST', headers: { Authorization: authorization }, body })
    const tampered = JSON.stringify({ ...enrollBody(h), code_auth_hash: 'f'.repeat(64) })
    expect((await send(tampered)).status).toBe(401)
    expect((await send(signedBody)).status).toBe(200)
  })
})

describe('POST /bridge/rotate', () => {
  it('a previous key (inside its 5-minute grace) cannot rotate: the stolen key cannot take over', async () => {
    const h = await makeHarness()
    const stolen = h.bridgeKey
    const { next: ownerNew, res } = await rotate(h, stolen) // the owner rotates away from a leaked key
    expect(res.status).toBe(200)
    const { next: attackerKey, res: res2 } = await rotate(h, stolen) // the thief, 1 s later, with the old key
    expect(res2.status).toBe(401)
    h.fake.clock.advance(6 * 60_000)
    const trusted = h.state.core.trustedKeys().map((k) => k.keyId)
    expect(trusted).toEqual([ownerNew.keyId])
    expect(trusted).not.toContain(attackerKey.keyId)
  })

  async function rotate(h: Awaited<ReturnType<typeof makeHarness>>, signer = h.bridgeKey) {
    const next = await generateBridgeKey()
    const ts = Math.floor(h.fake.clock.now() / 1000)
    const res = await h.bridgePost(
      '/bridge/rotate',
      { new_pubkey: next.publicKeyB64, sig_new: await signRotation(next.privateKey, next.publicKeyB64, ts), ts },
      { key: signer },
    )
    return { next, res }
  }
  const ping = (h: Awaited<ReturnType<typeof makeHarness>>, key: Awaited<ReturnType<typeof generateBridgeKey>>) =>
    h.bridgePost('/bridge/devices/d_aaaaaaaaaaaaaaaaaaaa/revoke', {}, { key })

  it('the new key works, the old key works for 5 minutes then fails', async () => {
    const h = await makeHarness()
    const { next, res } = await rotate(h)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, key_id: next.keyId })
    // 404 (unknown device) proves the signature was accepted; 401 would be a rejected signature.
    expect((await ping(h, next)).status).toBe(404)
    expect((await ping(h, h.bridgeKey)).status).toBe(404)
    h.fake.clock.advance(4 * 60_000)
    expect((await ping(h, h.bridgeKey)).status).toBe(404)
    h.fake.clock.advance(61_000)
    expect((await ping(h, h.bridgeKey)).status).toBe(401)
    expect((await ping(h, next)).status).toBe(404)
  })

  it('sig_new made by the wrong key is 401 and changes nothing', async () => {
    const h = await makeHarness()
    const next = await generateBridgeKey()
    const ts = Math.floor(h.fake.clock.now() / 1000)
    // signed by the OLD key instead of the new one
    const res = await h.bridgePost('/bridge/rotate', {
      new_pubkey: next.publicKeyB64,
      sig_new: await signRotation(h.bridgeKey.privateKey, next.publicKeyB64, ts),
      ts,
    })
    expect(res.status).toBe(401)
    expect((await ping(h, next)).status).toBe(401)
    expect((await ping(h, h.bridgeKey)).status).toBe(404)
  })

  it('a FORCE boot makes the env key the active one and retires the rest, so turning FORCE off keeps it that way', async () => {
    const first = await makeHarness()
    const { next } = await rotate(first)
    expect(first.state.core.activeKey()?.keyId).toBe(next.keyId)
    // Reboot on the same database with FORCE on: a fresh AuthCore is what a relay start builds.
    const env = first.fake.services.env as { BRIDGE_PUBKEY_FORCE: boolean }
    env.BRIDGE_PUBKEY_FORCE = true
    const booted = new AuthCore(first.fake.services)
    const rows = first.fake.db.prepare('select key_id, status from auth_bridge_keys').all()
    expect(rows).toEqual([{ key_id: first.bridgeKey.keyId, status: 'active' }])
    // Operator removes FORCE and redeploys: the dead rotated key must not come back.
    env.BRIDGE_PUBKEY_FORCE = false
    expect(booted.trustedKeys().map((k) => k.keyId)).toEqual([first.bridgeKey.keyId])
    expect(booted.activeKey()?.keyId).toBe(first.bridgeKey.keyId)
    expect((await ping(first, next)).status).toBe(401)
    expect((await ping(first, first.bridgeKey)).status).toBe(404)
    // ...and rotation works again from the env key.
    const again = await rotate(first)
    expect(again.res.status).toBe(200)
  })
})

describe('a rotated bridge key takes the slot and the old key loses its socket', () => {
  let r: RealRelay | null = null
  afterEach(async () => {
    await r?.stop()
    r = null
  })

  const startAt = () => fakeClock(new Date().toISOString())
  const closeOf = (b: { ws: WebSocket | null }) =>
    new Promise<number>((done) => {
      const ws = b.ws as WebSocket
      if (ws.readyState === ws.CLOSED) return done(-1)
      ws.once('close', (c) => done(c))
    })

  it('a hello checked before a rotation that finishes while its signature is pending is refused, and the real bridge is not parked', async () => {
    const clock = startAt()
    r = await startRealRelay({ clock })
    const live = r.bridge()
    await live.connect() // the real bridge, on the old key
    const liveClosed = closeOf(live)
    const next = await generateBridgeKey()
    // the rotation lands right after the old key's signature checked out: useNonce runs after it, before the hello is let in
    const core = r.auth.core
    const useNonce = core.useNonce.bind(core)
    core.useNonce = (nonce: string) => {
      core.useNonce = useNonce
      const ok = useNonce(nonce)
      core.rotateBridgeKey(
        { keyId: r?.bridgeKey.keyId ?? '', publicKeyB64: r?.bridgeKey.publicKeyB64 ?? '' },
        next.publicKeyB64,
      )
      r?.relay.services.onBridgeKeyRotated?.(next.keyId)
      return ok
    }
    expect(await new FakeBridge({ relayWs: r.wsBase, key: r.bridgeKey }).connectExpectingRefusal()).toBe(4401)
    clock.advance(1500)
    expect(await liveClosed).toBe(1012) // closed by the rotation, never superseded (4409)
    const back = new FakeBridge({ relayWs: r.wsBase, key: next })
    await back.connect()
    expect(r.runtime.hub.bridgeOnline()).toBe(true)
    await back.close()
  })
})
