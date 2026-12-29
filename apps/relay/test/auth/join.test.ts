import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type BridgeKeyPair,
  b64urlEncode,
  bridgeKeyFingerprintFromB64,
  generateBridgeKey,
  randomBytes,
  sha256Hex,
  signJoin,
  signJoinReplace,
} from '@talos-app/protocol'
import { FakeBridge, fakeClock } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resetAuthImplementation } from '../../src/auth/contract.ts'
import { seedJoinCode } from '../../src/auth/join-store.ts'
import { authState } from '../../src/auth/state.ts'
import { NoopTransport } from '../../src/core/push.ts'
import { loadEnv } from '../../src/env.ts'
import { type RunningRelay, startRelay } from '../../src/index.ts'
import { TEST_DATA_KEY } from '../helpers/fake-services.ts'

const HOST = 'relay.example.com'
const newCode = () => b64urlEncode(randomBytes(16))

type Up = { relay: RunningRelay; base: string; ws: string; clock: ReturnType<typeof fakeClock>; dir: string }
let up: Up | undefined

async function start(env: Record<string, string>, folder?: string): Promise<Up> {
  resetAuthImplementation()
  const dir = folder ?? mkdtempSync(join(tmpdir(), 'talos-join-'))
  if (env.JOIN_CODE && !env.JOIN_CODE_EXPIRES_AT)
    env = { ...env, JOIN_CODE_EXPIRES_AT: new Date(Date.now() + 3 * 24 * 3600_000).toISOString() }
  const clock = fakeClock(new Date().toISOString())
  const relay = await startRelay({
    env: loadEnv({
      NODE_ENV: 'test',
      DATA_DIR: dir,
      PUBLIC_ORIGIN: `https://${HOST}`,
      RP_ID: HOST,
      DATA_KEY: TEST_DATA_KEY,
      LOG_LEVEL: 'silent',
      ...env,
    }),
    host: '127.0.0.1',
    port: 0,
    clock,
    transport: new NoopTransport(),
  })
  up = { relay, base: `http://127.0.0.1:${relay.port}`, ws: `ws://127.0.0.1:${relay.port}`, clock, dir }
  return up
}

afterEach(async () => {
  if (!up) return
  await up.relay.stop()
  resetAuthImplementation()
  rmSync(up.dir, { recursive: true, force: true })
  up = undefined
})

/** The body a joiner sends: `host` is what it says, `signedHost` what its signature names (the same, unless a test says otherwise). */
async function joinBody(key: BridgeKeyPair, code: string, host = HOST, signedHost = host) {
  return { v: 1, host, code, pubkey: key.publicKeyB64, sig: await signJoin(key.privateKey, signedHost, code) }
}

/** Stops the relay but keeps its data folder (a restart on the same volume). */
async function stopKeepingData(u: Up) {
  await u.relay.stop()
  resetAuthImplementation()
  up = undefined
}
const post = (u: Up, body: unknown) =>
  fetch(`${u.base}/bridge/join`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

describe('POST /bridge/join', () => {
  it('joins with a good code: ok and the key fingerprint, then a normal signed hello works', async () => {
    const code = newCode()
    const u = await start({ JOIN_CODE: code })
    const key = await generateBridgeKey()
    const res = await post(u, await joinBody(key, code))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, fp: bridgeKeyFingerprintFromB64(key.publicKeyB64) })
    expect(authState(u.relay.services).core.activeKey()?.keyId).toBe(key.keyId)
    const bridge = new FakeBridge({ relayWs: u.ws, key })
    await bridge.connect()
    expect(bridge.connected).toBe(true)
    bridge.close()
  })

  it('refuses a bad signature: another key signing, another host, another code', async () => {
    const code = newCode()
    const u = await start({ JOIN_CODE: code })
    const key = await generateBridgeKey()
    const thief = await generateBridgeKey()
    const body = await joinBody(key, code)
    for (const sig of [
      await signJoin(thief.privateKey, HOST, code),
      await signJoin(key.privateKey, 'evil.example.net', code),
      await signJoin(key.privateKey, HOST, newCode()),
    ]) {
      const res = await post(u, { ...body, sig })
      expect(res.status).toBe(403)
      expect(await res.json()).toEqual({ ok: false, reason: 'invalid' })
    }
    // none of that burned the code
    expect((await post(u, body)).status).toBe(200)
  })

  it('an invite for another address is wrong_host, even when the signature matches that address, and burns nothing', async () => {
    const code = newCode()
    const u = await start({ JOIN_CODE: code })
    const key = await generateBridgeKey()
    const res = await post(u, await joinBody(key, code, 'other.example.net'))
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ ok: false, reason: 'wrong_host' })
    expect(authState(u.relay.services).core.activeKey()).toBeNull()
    expect((await post(u, await joinBody(key, code))).status).toBe(200)
  })

  it("JOIN_CODE_EXPIRES_AT is the code's end; a code already past it is stored as expired (a wiped data folder cannot re-arm it)", async () => {
    const code = newCode()
    const soon = new Date(Date.now() + 3 * 24 * 3600_000)
    const live = await start({ JOIN_CODE: code, JOIN_CODE_EXPIRES_AT: soon.toISOString() })
    const row = authState(live.relay.services).core.db.prepare('select expires_at from auth_join_codes').get() as {
      expires_at: number
    }
    expect(row.expires_at).toBe(soon.getTime())
    await live.relay.stop()
    resetAuthImplementation()
    rmSync(live.dir, { recursive: true, force: true })
    up = undefined

    const dead = await start({ JOIN_CODE: code, JOIN_CODE_EXPIRES_AT: new Date(Date.now() - 1000).toISOString() })
    const res = await post(dead, await joinBody(await generateBridgeKey(), code))
    expect(res.status).toBe(410)
    expect(await res.json()).toEqual({ ok: false, reason: 'expired' })
    expect(authState(dead.relay.services).core.activeKey()).toBeNull()
  })

  it('a restart on the same data folder keeps the code used and its end unchanged; another key is still told used', async () => {
    const code = newCode()
    const first = await start({ JOIN_CODE: code })
    const dir = first.dir
    const key = await generateBridgeKey()
    expect((await post(first, await joinBody(key, code))).status).toBe(200)
    const endBefore = authState(first.relay.services).core.db.prepare('select expires_at from auth_join_codes').get()
    await stopKeepingData(first)
    try {
      const again = await start({ JOIN_CODE: code }, dir)
      const res = await post(again, await joinBody(await generateBridgeKey(), code))
      expect(res.status).toBe(409)
      expect(await res.json()).toEqual({ ok: false, reason: 'used' })
      expect(authState(again.relay.services).core.db.prepare('select expires_at from auth_join_codes').get()).toEqual(
        endBefore,
      )
      // and the first key still recovers a lost answer after the restart
      expect(await (await post(again, await joinBody(key, code))).json()).toMatchObject({ ok: true })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('changing JOIN_CODE cancels the old unused code at the next boot: revoked, and the new one works', async () => {
    const oldCode = newCode()
    const newer = newCode()
    const first = await start({ JOIN_CODE: oldCode })
    const dir = first.dir
    await stopKeepingData(first)
    try {
      const again = await start({ JOIN_CODE: newer }, dir)
      const key = await generateBridgeKey()
      const res = await post(again, await joinBody(key, oldCode))
      expect(res.status).toBe(410)
      expect(await res.json()).toEqual({ ok: false, reason: 'revoked' })
      expect(authState(again.relay.services).core.activeKey()).toBeNull()
      expect((await post(again, await joinBody(key, newer))).status).toBe(200)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('is rate limited like the sign-in routes', async () => {
    const u = await start({ JOIN_CODE: newCode() })
    const key = await generateBridgeKey()
    const body = await joinBody(key, newCode())
    const codes: number[] = []
    for (let i = 0; i < 14; i++) codes.push((await post(u, body)).status)
    expect(codes).toContain(429)
  })
})

/** A relay whose Mac joined with `mac` by the first code, and a second invite (`code2`) seeded for the replacing joins. */
async function enrolled(env: Record<string, string> = {}) {
  const code1 = newCode()
  const u = await start({ JOIN_CODE: code1, ...env })
  const mac = await generateBridgeKey()
  expect((await post(u, await joinBody(mac, code1))).status).toBe(200)
  const invite = () => {
    const c = newCode()
    seedJoinCode(authState(u.relay.services).core.db, c, u.clock.now())
    return c
  }
  return { u, mac, invite, code2: invite() }
}
/** The body of `--replace`: the join body of the NEW key plus the CURRENT key's proof over host, code and that new key. */
async function replaceBody(
  next: BridgeKeyPair,
  code: string,
  signer: BridgeKeyPair,
  proofCode = code,
  proofFor = next,
) {
  return {
    ...(await joinBody(next, code)),
    replace_sig: await signJoinReplace(signer.privateKey, HOST, proofCode, proofFor.publicKeyB64),
  }
}
/** What the owner sets in JOIN_CODE_REPLACES for `code`: the first 8 hex characters of its sha256. */
const armFor = (code: string) => sha256Hex(code).slice(0, 8)
const trusted = (u: Up) =>
  authState(u.relay.services)
    .core.trustedKeys()
    .map((k) => k.keyId)
const burned = (u: Up, code: string) =>
  (
    authState(u.relay.services)
      .core.db.prepare('select consumed_at from auth_join_codes where code_hash = ?')
      .get(sha256Hex(code)) as { consumed_at: number | null }
  ).consumed_at !== null

describe('POST /bridge/join on a relay that has a Mac', () => {
  it('--replace with the enrolled key vouching: accepted, the new key is the only key, the old one no longer signs in', async () => {
    const { u, mac, code2 } = await enrolled()
    const next = await generateBridgeKey()
    const res = await post(u, await replaceBody(next, code2, mac))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, fp: bridgeKeyFingerprintFromB64(next.publicKeyB64) })
    expect(trusted(u)).toEqual([next.keyId]) // no grace window: the old key is not trusted for a second
    expect(authState(u.relay.services).core.isActiveKeyId(mac.keyId)).toBe(false)
    expect(burned(u, code2)).toBe(true)
    const fresh = new FakeBridge({ relayWs: u.ws, key: next })
    await fresh.connect()
    expect(fresh.connected).toBe(true)
    fresh.close()
    const old = new FakeBridge({ relayWs: u.ws, key: mac })
    expect(await old.connectExpectingRefusal()).toBeGreaterThan(0)
    old.close()
  })

  it('a proof for a key that is no longer the active one when the swap runs (it changed while the proof was checked) is has_mac', async () => {
    const { u, mac, code2 } = await enrolled()
    const core = authState(u.relay.services).core
    const next = await generateBridgeKey()
    const stale = await generateBridgeKey() // vouched for by a key id that is not the active one
    const r = core.redeemJoin(sha256Hex(code2), next.publicKeyB64, { keyId: stale.keyId })
    expect(r).toEqual({ ok: false, reason: 'has_mac' })
    expect(trusted(u)).toEqual([mac.keyId])
    expect(core.redeemJoin(sha256Hex(code2), next.publicKeyB64, { keyId: mac.keyId })).toMatchObject({ ok: true })
  })

  it('a replace_sig under BRIDGE_PUBKEY_FORCE is has_mac too (the env key would win back at the next start)', async () => {
    const code = newCode()
    const mac = await generateBridgeKey()
    const u = await start({ JOIN_CODE: code, BRIDGE_PUBKEY: mac.publicKeyB64, BRIDGE_PUBKEY_FORCE: '1' })
    const res = await post(u, await replaceBody(await generateBridgeKey(), code, mac))
    expect(await res.json()).toEqual({ ok: false, reason: 'has_mac' })
    expect(trusted(u)).toEqual([mac.keyId])
  })

  it('only the enrolled key can authorize replacement for this invite and this new key', async () => {
    const { u, mac, invite, code2 } = await enrolled()
    const next = await generateBridgeKey()
    const other = await generateBridgeKey()
    const code3 = invite()
    for (const body of [
      await joinBody(next, code2),
      await replaceBody(next, code2, other),
      await replaceBody(next, code2, mac, code3),
      await replaceBody(next, code2, mac, code2, other),
    ]) {
      const res = await post(u, body)
      expect(await res.json()).toEqual({ ok: false, reason: 'has_mac' })
    }
    expect(trusted(u)).toEqual([mac.keyId])
    expect(burned(u, code2)).toBe(false)
  })

  it('flag:JOIN_CODE_REPLACES names one invite: it retires the lost Mac key for that invite and no other', async () => {
    const code = newCode()
    const mac = await generateBridgeKey()
    const u = await start({ JOIN_CODE: code, BRIDGE_PUBKEY: mac.publicKeyB64, JOIN_CODE_REPLACES: armFor(code) })
    const stray = newCode()
    seedJoinCode(authState(u.relay.services).core.db, stray, u.clock.now())
    const next = await generateBridgeKey()
    expect(await (await post(u, await joinBody(next, stray))).json()).toEqual({ ok: false, reason: 'has_mac' })
    expect(trusted(u)).toEqual([mac.keyId])
    expect((await post(u, await joinBody(next, code))).status).toBe(200)
    expect(trusted(u)).toEqual([next.keyId])
  })

  it("a replace closes the old key's open bridge socket, as a rotation does", async () => {
    const { u, mac, code2 } = await enrolled()
    const old = new FakeBridge({ relayWs: u.ws, key: mac })
    await old.connect()
    expect(old.connected).toBe(true)
    const next = await generateBridgeKey()
    expect((await post(u, await replaceBody(next, code2, mac))).status).toBe(200)
    u.clock.advance(1500)
    await vi.waitFor(() => expect(old.connected).toBe(false))
    old.close()
  })
})
