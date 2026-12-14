// POST /bridge/join over real HTTP on a relay with NO bridge key yet: the happy path, a wrong code, an expired code, a code used by
// another key, the same key asking again, a bad signature, a Mac already enrolled, and a normal signed hello after the join.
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

/** What the relay logged as a warning (a stand-in logger; everything else is dropped). */
const warnings: Array<{ fields: Record<string, unknown>; msg: string }> = []
const capture = {
  warn: (fields: Record<string, unknown>, msg: string) => warnings.push({ fields, msg }),
  info() {},
  error() {},
  debug() {},
  trace() {},
  fatal() {},
  child() {
    return capture
  },
}

async function start(env: Record<string, string>, folder?: string): Promise<Up> {
  warnings.length = 0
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
    log: capture as never,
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

/** Moves every stored code's end into the past (stepping the fake clock seven days fires every timer on the way, and is slow). */
const expire = (u: Up) =>
  authState(u.relay.services)
    .core.db.prepare('update auth_join_codes set expires_at = ?')
    .run(u.clock.now() - 1)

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

  it('refuses a wrong code and a malformed body', async () => {
    const u = await start({ JOIN_CODE: newCode() })
    const key = await generateBridgeKey()
    const wrong = await post(u, await joinBody(key, newCode()))
    expect(wrong.status).toBe(403)
    expect(await wrong.json()).toEqual({ ok: false, reason: 'invalid' })
    const bad = await post(u, { v: 1, code: 'x' })
    expect(bad.status).toBe(400)
    expect(await bad.json()).toEqual({ ok: false, reason: 'invalid' })
    expect(authState(u.relay.services).core.activeKey()).toBeNull()
  })

  it('an anonymous caller (no cookie, no signature): an empty or empty-object body is 400, a made-up code of the right shape is 403, never 200', async () => {
    for (const env of [{ JOIN_CODE: newCode() }, {}] as Array<Record<string, string>>) {
      const u = await start(env)
      const raw = (body: string) =>
        fetch(`${u.base}/bridge/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body })
      for (const body of ['', '{}']) {
        const res = await raw(body)
        expect(res.status, `body ${JSON.stringify(body)}`).toBe(400)
        expect(await res.json()).toEqual({ ok: false, reason: 'invalid' })
      }
      const shaped = await raw(
        JSON.stringify({ v: 1, host: HOST, code: 'A'.repeat(32), pubkey: 'A'.repeat(43), sig: 'A'.repeat(86) }),
      )
      expect(shaped.status).toBe(403)
      expect(await shaped.json()).toEqual({ ok: false, reason: 'invalid' })
      expect(authState(u.relay.services).core.activeKey()).toBeNull()
      await u.relay.stop()
      resetAuthImplementation()
      rmSync(u.dir, { recursive: true, force: true })
      up = undefined
    }
  })

  it('refuses an expired code and keeps no key', async () => {
    const code = newCode()
    const u = await start({ JOIN_CODE: code })
    const key = await generateBridgeKey()
    expire(u)
    const res = await post(u, await joinBody(key, code))
    expect(res.status).toBe(410)
    expect(await res.json()).toEqual({ ok: false, reason: 'expired' })
    expect(authState(u.relay.services).core.activeKey()).toBeNull()
  })

  it('a code used by one key is "used" for another key, and the first key stays the only one', async () => {
    const code = newCode()
    const u = await start({ JOIN_CODE: code })
    const first = await generateBridgeKey()
    const other = await generateBridgeKey()
    expect((await post(u, await joinBody(first, code))).status).toBe(200)
    const res = await post(u, await joinBody(other, code))
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ ok: false, reason: 'used' })
    expect(
      authState(u.relay.services)
        .core.trustedKeys()
        .map((k) => k.keyId),
    ).toEqual([first.keyId])
  })

  it('the same key asking again (a lost response) is told ok again with the same fingerprint, even after expiry', async () => {
    const code = newCode()
    const u = await start({ JOIN_CODE: code })
    const key = await generateBridgeKey()
    const a = await (await post(u, await joinBody(key, code))).json()
    expire(u)
    const b = await (await post(u, await joinBody(key, code))).json()
    expect(b).toEqual(a)
    expect(b).toMatchObject({ ok: true })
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

  it('a relay with no JOIN_CODE answers invalid to any code', async () => {
    const u = await start({})
    const res = await post(u, await joinBody(await generateBridgeKey(), newCode()))
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ ok: false, reason: 'invalid' })
    expect(authState(u.relay.services).core.db.prepare('select count(*) as n from auth_join_codes').get()).toEqual({
      n: 0,
    })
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

  it('JOIN_CODE_EXPIRES_AT is never later than seven days from first boot', async () => {
    const u = await start({
      JOIN_CODE: newCode(),
      JOIN_CODE_EXPIRES_AT: new Date(Date.now() + 90 * 24 * 3600_000).toISOString(),
    })
    const row = authState(u.relay.services).core.db.prepare('select expires_at from auth_join_codes').get() as {
      expires_at: number
    }
    expect(row.expires_at - u.clock.now()).toBe(7 * 24 * 3600_000)
  })

  it('wrong_host is logged with the host this relay expected', async () => {
    const code = newCode()
    const u = await start({ JOIN_CODE: code })
    await post(u, await joinBody(await generateBridgeKey(), code, 'other.example.net'))
    const w = warnings.find((x) => /another host/.test(x.msg))
    expect(w?.fields).toMatchObject({ expected_host: HOST, got_host: 'other.example.net' })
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

  it('removing JOIN_CODE cancels every unused code, and a used code stays recoverable by its own key', async () => {
    const used = newCode()
    const first = await start({ JOIN_CODE: used })
    const dir = first.dir
    const key = await generateBridgeKey()
    expect((await post(first, await joinBody(key, used))).status).toBe(200)
    const db = authState(first.relay.services).core.db
    const unused = newCode()
    const { seedJoinCode } = await import('../../src/auth/join-store.ts')
    seedJoinCode(db, unused, first.clock.now(), first.clock.now() + 3600_000)
    await stopKeepingData(first)
    try {
      const again = await start({}, dir)
      const res = await post(again, await joinBody(await generateBridgeKey(), unused))
      expect(await res.json()).toEqual({ ok: false, reason: 'revoked' })
      expect(await (await post(again, await joinBody(key, used))).json()).toMatchObject({ ok: true })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('a relay that already has a Mac (BRIDGE_PUBKEY) answers has_mac and enrols nothing', async () => {
    const code = newCode()
    const mac = await generateBridgeKey()
    const u = await start({ JOIN_CODE: code, BRIDGE_PUBKEY: mac.publicKeyB64 })
    const key = await generateBridgeKey()
    const res = await post(u, await joinBody(key, code))
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ ok: false, reason: 'has_mac' })
    expect(
      authState(u.relay.services)
        .core.trustedKeys()
        .map((k) => k.keyId),
    ).toEqual([mac.keyId])
  })

  it('a new code after a Mac joined is has_mac, not a second Mac', async () => {
    const code = newCode()
    const u = await start({ JOIN_CODE: code })
    const first = await generateBridgeKey()
    expect((await post(u, await joinBody(first, code))).status).toBe(200)
    const code2 = newCode()
    const { seedJoinCode } = await import('../../src/auth/join-store.ts')
    seedJoinCode(authState(u.relay.services).core.db, code2, u.clock.now())
    const res = await post(u, await joinBody(await generateBridgeKey(), code2))
    expect(await res.json()).toEqual({ ok: false, reason: 'has_mac' })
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
  it('a plain invite from another key still answers has_mac: nothing replaced, the code not burned', async () => {
    const { u, mac, code2 } = await enrolled()
    const res = await post(u, await joinBody(await generateBridgeKey(), code2))
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ ok: false, reason: 'has_mac' })
    expect(trusted(u)).toEqual([mac.keyId])
    expect(burned(u, code2)).toBe(false)
  })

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

  it('a Mac that joins again with the key it already has is accepted (no new key needed)', async () => {
    const { u, mac, code2 } = await enrolled()
    const res = await post(u, await joinBody(mac, code2))
    expect(res.status).toBe(200)
    expect(trusted(u)).toEqual([mac.keyId])
    expect(burned(u, code2)).toBe(true)
  })

  it('a proof for the BRIDGE_PUBKEY key replaces it too', async () => {
    const code = newCode()
    const mac = await generateBridgeKey()
    const u = await start({ JOIN_CODE: code, BRIDGE_PUBKEY: mac.publicKeyB64 })
    const next = await generateBridgeKey()
    expect((await post(u, await replaceBody(next, code, mac))).status).toBe(200)
    expect(trusted(u)).toEqual([next.keyId])
  })

  it('a proof by a key the relay does not trust is has_mac: nothing replaced, the code not burned', async () => {
    const { u, mac, code2 } = await enrolled()
    const next = await generateBridgeKey()
    const thief = await generateBridgeKey()
    const res = await post(u, await replaceBody(next, code2, thief))
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ ok: false, reason: 'has_mac' })
    expect(trusted(u)).toEqual([mac.keyId])
    expect(burned(u, code2)).toBe(false)
  })

  it('a proof is good for one invite and one new key: another code or another new key is has_mac', async () => {
    const { u, mac, invite, code2 } = await enrolled()
    const next = await generateBridgeKey()
    const other = await generateBridgeKey()
    const code3 = invite()
    // signed for code3, sent with code2; and signed for `other`, sent for `next`
    for (const body of [
      await replaceBody(next, code2, mac, code3),
      await replaceBody(next, code2, mac, code2, other),
    ]) {
      const res = await post(u, body)
      expect(await res.json()).toEqual({ ok: false, reason: 'has_mac' })
    }
    expect(trusted(u)).toEqual([mac.keyId])
  })

  it('a replayed proof changes nothing: the same body again is answered ok and rotates nothing; the proof with another new key is turned away', async () => {
    const { u, mac, code2 } = await enrolled()
    const next = await generateBridgeKey()
    const body = await replaceBody(next, code2, mac)
    expect((await post(u, body)).status).toBe(200)
    const rows = () => authState(u.relay.services).core.db.prepare('select count(*) as n from auth_bridge_keys').get()
    const before = rows()
    expect((await post(u, body)).status).toBe(200) // a lost answer, recovered by the same new key
    expect(rows()).toEqual(before)
    expect(trusted(u)).toEqual([next.keyId])
    // an attacker who copied the proof puts his own key in: the proof names another key, and the code is spent
    const evil = await generateBridgeKey()
    const stolen = { ...(await joinBody(evil, code2)), replace_sig: body.replace_sig }
    const res = await post(u, stolen)
    expect(await res.json()).toEqual({ ok: false, reason: 'used' })
    expect(trusted(u)).toEqual([next.keyId])
  })

  it('after a replace, the old key cannot vouch for anything: a proof by it on a new invite is has_mac', async () => {
    const { u, mac, invite, code2 } = await enrolled()
    const next = await generateBridgeKey()
    expect((await post(u, await replaceBody(next, code2, mac))).status).toBe(200)
    const grab = await generateBridgeKey()
    const res = await post(u, await replaceBody(grab, invite(), mac))
    expect(await res.json()).toEqual({ ok: false, reason: 'has_mac' })
    expect(trusted(u)).toEqual([next.keyId])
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

  it('flag:JOIN_CODE_REPLACES unset: the JOIN_CODE invite does not replace a Mac', async () => {
    const code = newCode()
    const mac = await generateBridgeKey()
    const u = await start({ JOIN_CODE: code, BRIDGE_PUBKEY: mac.publicKeyB64 })
    const res = await post(u, await joinBody(await generateBridgeKey(), code))
    expect(await res.json()).toEqual({ ok: false, reason: 'has_mac' })
    expect(trusted(u)).toEqual([mac.keyId])
  })

  it('flag:JOIN_CODE_REPLACES names one invite: it retires the lost Mac key for that invite and no other; the boot says it is on', async () => {
    const code = newCode()
    const mac = await generateBridgeKey()
    const u = await start({ JOIN_CODE: code, BRIDGE_PUBKEY: mac.publicKeyB64, JOIN_CODE_REPLACES: armFor(code) })
    expect(warnings.some((w) => /JOIN_CODE_REPLACES is on/.test(w.msg))).toBe(true)
    const stray = newCode()
    seedJoinCode(authState(u.relay.services).core.db, stray, u.clock.now())
    const next = await generateBridgeKey()
    expect(await (await post(u, await joinBody(next, stray))).json()).toEqual({ ok: false, reason: 'has_mac' })
    expect(trusted(u)).toEqual([mac.keyId])
    expect((await post(u, await joinBody(next, code))).status).toBe(200)
    expect(trusted(u)).toEqual([next.keyId])
  })

  it('flag:JOIN_CODE_REPLACES left behind from an old invite does nothing for the next one, and the boot says so', async () => {
    const oldCode = newCode()
    const fresh = newCode()
    const mac = await generateBridgeKey()
    const u = await start({ JOIN_CODE: fresh, BRIDGE_PUBKEY: mac.publicKeyB64, JOIN_CODE_REPLACES: armFor(oldCode) })
    expect(warnings.some((w) => /does not match the current JOIN_CODE/.test(w.msg))).toBe(true)
    expect(warnings.some((w) => /JOIN_CODE_REPLACES is on/.test(w.msg))).toBe(false)
    const res = await post(u, await joinBody(await generateBridgeKey(), fresh))
    expect(await res.json()).toEqual({ ok: false, reason: 'has_mac' })
    expect(trusted(u)).toEqual([mac.keyId])
  })

  it('flag:JOIN_CODE_REPLACES is ignored while BRIDGE_PUBKEY_FORCE holds the env key', async () => {
    const code = newCode()
    const mac = await generateBridgeKey()
    const u = await start({
      JOIN_CODE: code,
      BRIDGE_PUBKEY: mac.publicKeyB64,
      BRIDGE_PUBKEY_FORCE: '1',
      JOIN_CODE_REPLACES: armFor(code),
    })
    const res = await post(u, await joinBody(await generateBridgeKey(), code))
    expect(await res.json()).toEqual({ ok: false, reason: 'has_mac' })
    expect(trusted(u)).toEqual([mac.keyId])
  })

  it('a replace_sig under BRIDGE_PUBKEY_FORCE is has_mac too (the env key would win back at the next start)', async () => {
    const code = newCode()
    const mac = await generateBridgeKey()
    const u = await start({ JOIN_CODE: code, BRIDGE_PUBKEY: mac.publicKeyB64, BRIDGE_PUBKEY_FORCE: '1' })
    const res = await post(u, await replaceBody(await generateBridgeKey(), code, mac))
    expect(await res.json()).toEqual({ ok: false, reason: 'has_mac' })
    expect(trusted(u)).toEqual([mac.keyId])
  })

  it('a replace inside a rotation grace window: the previous key stops with the active one, and cannot vouch', async () => {
    const { u, mac, invite, code2 } = await enrolled()
    const core = authState(u.relay.services).core
    const rotated = await generateBridgeKey()
    core.rotateBridgeKey({ keyId: mac.keyId, publicKeyB64: mac.publicKeyB64 }, rotated.publicKeyB64)
    expect(trusted(u).sort()).toEqual([mac.keyId, rotated.keyId].sort()) // inside the five minutes both sign HTTP calls
    const next = await generateBridgeKey()
    expect((await post(u, await replaceBody(next, code2, rotated))).status).toBe(200)
    expect(trusted(u)).toEqual([next.keyId]) // the grace-window key is gone as well
    const grab = await generateBridgeKey()
    const again = await post(u, await replaceBody(grab, invite(), mac)) // a proof by the previous key
    expect(await again.json()).toEqual({ ok: false, reason: 'has_mac' })
    expect(trusted(u)).toEqual([next.keyId])
  })

  it("a replace closes the old key's open bridge socket, as a rotation does", async () => {
    const { u, mac, code2 } = await enrolled()
    const old = new FakeBridge({ relayWs: u.ws, key: mac })
    await old.connect()
    expect(old.connected).toBe(true)
    const next = await generateBridgeKey()
    expect((await post(u, await replaceBody(next, code2, mac))).status).toBe(200)
    expect(old.connected).toBe(true) // the close is delayed a moment, as after a rotation
    u.clock.advance(1500)
    await vi.waitFor(() => expect(old.connected).toBe(false))
    old.close()
  })

  it('a late replay of an old, spent join does not close the socket of the key the Mac has now', async () => {
    const code = newCode()
    const u = await start({ JOIN_CODE: code })
    const k1 = await generateBridgeKey()
    const first = await joinBody(k1, code)
    expect((await post(u, first)).status).toBe(200)
    const k2 = await generateBridgeKey()
    const core = authState(u.relay.services).core
    core.rotateBridgeKey({ keyId: k1.keyId, publicKeyB64: k1.publicKeyB64 }, k2.publicKeyB64)
    const live = new FakeBridge({ relayWs: u.ws, key: k2 })
    await live.connect()
    const closed: string[] = []
    u.relay.services.onBridgeKeyRotated = (id) => closed.push(id) // what would close the live socket
    expect((await post(u, first)).status).toBe(200) // the answer to a replay is ok, for K1
    expect(closed).toEqual([])
    u.clock.advance(1500)
    expect(live.connected).toBe(true)
    expect(core.activeKey()?.keyId).toBe(k2.keyId)
    live.close()
  })

  it('a replayed replace (a lost answer retried) closes nothing again', async () => {
    const { u, mac, code2 } = await enrolled()
    const next = await generateBridgeKey()
    const body = await replaceBody(next, code2, mac)
    expect((await post(u, body)).status).toBe(200)
    const live = new FakeBridge({ relayWs: u.ws, key: next })
    await live.connect()
    const seen: string[] = []
    u.relay.services.onBridgeKeyRotated = (id) => seen.push(id)
    expect((await post(u, body)).status).toBe(200)
    expect(seen).toEqual([])
    expect(live.connected).toBe(true)
    live.close()
  })
})
