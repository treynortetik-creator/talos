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
  signJoin,
} from '@talos-app/protocol'
import { FakeBridge, fakeClock } from '@talos-app/testkit'
import { afterEach, describe, expect, it } from 'vitest'
import { resetAuthImplementation } from '../../src/auth/contract.ts'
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
