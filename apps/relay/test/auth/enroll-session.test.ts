// WP-N0: setup-code sign-in for native shells (POST /api/auth/enroll/session). Everything here runs the REAL relay
// (startRelay, the real auth module, the real core routes) over real HTTP, with the repo's FakeBridge standing in for the
// Mac. No test-auth, no always-pinned session: the cookie comes from enroll/session and nothing else.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type BridgeKeyPair,
  bindingMac,
  createExtractableDeviceKeyForTests,
  deriveEnrollAuth,
  deriveEnrollBind,
  enrollAuthHash,
  enrollCodeId,
  generateBridgeKey,
  newEnrollCode,
  parseFrame,
  ROUTE_LIST,
  signBridgeHttp,
  signDeviceProof,
} from '@talos-app/protocol'
import { FakeBridge, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resetAuthImplementation } from '../../src/auth/contract.ts'
import { authState } from '../../src/auth/state.ts'
import { COOKIE_NAME } from '../../src/auth/util.ts'
import { NoopTransport } from '../../src/core/push.ts'
import { loadEnv } from '../../src/env.ts'
import { type RunningRelay, startRelay } from '../../src/index.ts'
import { TEST_DATA_KEY } from '../helpers/fake-services.ts'

const ORIGIN = 'https://relay.example.com'

type Rig = {
  relay: RunningRelay
  base: string
  bridgeKey: BridgeKeyPair
  logs: string[]
  skew: { ms: number }
  dir: string
  /** Registers a fresh one-time code the way `talos-app enroll` does (signed POST /bridge/enroll). */
  mintCode(ttlMs?: number): Promise<{ code: string; codeAuth: string; hash: string; codeId: string }>
  post(path: string, body: unknown, over?: { cookie?: string; headers?: Record<string, string> }): Promise<Response>
  get(path: string, cookie?: string): Promise<Response>
  stop(): Promise<void>
}

async function startRig(): Promise<Rig> {
  const dir = mkdtempSync(join(tmpdir(), 'talos-n0-'))
  const bridgeKey = await generateBridgeKey()
  const logs: string[] = []
  const skew = { ms: 0 }
  const clock = {
    now: () => Date.now() + skew.ms,
    setTimeout: (fn: () => void, ms: number) => {
      const h = setTimeout(fn, ms)
      h.unref?.()
      return h
    },
    clearTimeout: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>),
  }
  const rec = (level: string) => (o: unknown, m?: string) => logs.push(`${level} ${JSON.stringify(o)} ${m ?? ''}`)
  const log = { debug: rec('debug'), info: rec('info'), warn: rec('warn'), error: rec('error'), child: () => log }
  const relay = await startRelay({
    env: loadEnv({
      NODE_ENV: 'development', // NOT 'test': test-auth is refused here, so this is the production auth module
      DATA_DIR: dir,
      PUBLIC_ORIGIN: ORIGIN,
      RP_ID: 'relay.example.com',
      DATA_KEY: TEST_DATA_KEY,
      BRIDGE_PUBKEY: bridgeKey.publicKeyB64,
      LOG_LEVEL: 'debug',
    }),
    host: '127.0.0.1',
    port: 0,
    transport: new NoopTransport(),
    clock,
    log: log as never,
  })
  const base = `http://127.0.0.1:${relay.port}`
  const post: Rig['post'] = (path, body, over = {}) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: {
        origin: ORIGIN,
        'x-talos-csrf': '1',
        'content-type': 'application/json',
        'x-real-ip': '198.51.100.50', // the header the production edge sets; the lockout keys on it
        ...(over.cookie ? { cookie: over.cookie } : {}),
        ...over.headers,
      },
      body: JSON.stringify(body),
    })
  return {
    relay,
    base,
    bridgeKey,
    logs,
    skew,
    dir,
    post,
    get: (path, cookie) => fetch(`${base}${path}`, { headers: cookie ? { cookie } : {} }),
    async mintCode(ttlMs = 600_000) {
      const code = newEnrollCode()
      const codeAuth = deriveEnrollAuth(code)
      const hash = enrollAuthHash(codeAuth)
      const codeId = enrollCodeId(hash)
      const raw = JSON.stringify({
        code_id: codeId,
        code_auth_hash: hash,
        expires_at: new Date(clock.now() + ttlMs).toISOString(),
        label: 'n0',
      })
      const authorization = await signBridgeHttp({
        privateKey: bridgeKey.privateKey,
        keyId: bridgeKey.keyId,
        method: 'POST',
        pathWithQuery: '/bridge/enroll',
        body: raw,
        ts: Math.floor(clock.now() / 1000),
      })
      const res = await fetch(`${base}/bridge/enroll`, { method: 'POST', headers: { authorization }, body: raw })
      if (res.status !== 200) throw new Error(`bridge/enroll ${res.status}`)
      return { code, codeAuth, hash, codeId }
    },
    async stop() {
      await relay.stop()
      resetAuthImplementation()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

const cookieOf = (res: Response): string => {
  const raw = res.headers.get('set-cookie') ?? ''
  const m = new RegExp(`${COOKIE_NAME}=([A-Za-z0-9_-]+)`).exec(raw)
  if (!m) throw new Error(`no session cookie in: ${raw}`)
  return `${COOKIE_NAME}=${m[1]}`
}

async function deviceHalf(rig: Rig, code: string, cookie: string) {
  const dev = await createExtractableDeviceKeyForTests()
  const binding = bindingMac(deriveEnrollBind(code), dev.deviceId, dev.publicJwk)
  const res = await rig.post(
    '/api/auth/device/verify',
    {
      device: { id: dev.deviceId, name: 'Mac app', pubkey_jwk: dev.publicJwk },
      binding,
      code_auth: deriveEnrollAuth(code),
    },
    { cookie },
  )
  return { dev, binding, res }
}

let rig: Rig
beforeEach(async () => {
  rig = await startRig()
})
afterEach(async () => {
  await rig.stop()
})

describe('POST /api/auth/enroll/session', () => {
  it('code -> session -> 403 device_not_pinned -> device/verify -> the Mac pins -> 200', async () => {
    const bridge = await new FakeBridge({ relayWs: `ws://127.0.0.1:${rig.relay.port}`, key: rig.bridgeKey }).connect()
    try {
      const c = await rig.mintCode()
      const res = await rig.post('/api/auth/enroll/session', { code_auth: c.codeAuth })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ ok: true })
      const cookie = cookieOf(res)
      expect(res.headers.get('set-cookie')).toMatch(/Secure; HttpOnly; SameSite=Strict/)

      // The session exists and is unpinned with no passkey behind it; the code is NOT burned yet.
      const core = authState(rig.relay.services).core
      expect(core.db.prepare('select credential_id from auth_sessions').pluck().all()).toEqual([null])
      expect(core.findCode(c.codeAuth)).not.toBeNull()

      const me = await rig.get('/api/me', cookie)
      expect(await me.json()).toMatchObject({ device_pinned: false, has_passkey: false })
      // Half 2: the existing device/verify, no WebAuthn. It burns the code.
      const half = await deviceHalf(rig, c.code, cookie)
      expect(half.res.status).toBe(202)
      expect(core.findCode(c.codeAuth)).toBeNull()
      const enrolled = await bridge.expectFrame('device.enrolled', (f) => f.device.id === half.dev.deviceId, {
        direction: 'in',
      })
      // A native session has no passkey; the frame must still be one the real bridge accepts.
      expect(enrolled.credential_id.length).toBeGreaterThan(0)
      expect(parseFrame({ ...enrolled }, { direction: 'relay_to_bridge' }).ok).toBe(true)
      expect((await rig.get('/api/connections', cookie)).status).toBe(403) // still unpinned until the Mac answers

      // The Mac answers y.
      bridge.send({ type: 'device.pinned', device_id: half.dev.deviceId, ok: true })
      await waitFor(() => core.device(half.dev.deviceId)?.pinned === true, 3000, 'device pinned')
      const after = await rig.get('/api/connections', cookie)
      expect(after.status).toBe(200)
      expect(await (await rig.get('/api/me', cookie)).json()).toMatchObject({ device_pinned: true })
    } finally {
      await bridge.close()
    }
  })

  it('five bad codes from one network lock out that network only; every code stays alive', async () => {
    const good = await rig.mintCode()
    const bad = deriveEnrollAuth(newEnrollCode())
    const a = { 'x-real-ip': '198.51.100.1' }
    const b = { 'x-real-ip': '198.51.100.2' }
    for (let i = 0; i < 5; i++)
      expect((await rig.post('/api/auth/enroll/session', { code_auth: bad }, { headers: a })).status).toBe(410)
    const locked = await rig.post('/api/auth/enroll/session', { code_auth: good.codeAuth }, { headers: a })
    expect(locked.status).toBe(429)
    expect(await locked.json()).toEqual({ error: 'too_many_attempts' })
    expect((await rig.post('/api/auth/enroll/session', { code_auth: good.codeAuth }, { headers: b })).status).toBe(200)
    rig.skew.ms = 11 * 60_000 // the first code has expired by now; a fresh one works from A again
    const fresh = await rig.mintCode()
    expect((await rig.post('/api/auth/enroll/session', { code_auth: fresh.codeAuth }, { headers: a })).status).toBe(200)
  })

  it('a session minted from code A cannot pin with code B (refused, 410, nothing enrolled, code B untouched)', async () => {
    const a = await rig.mintCode()
    const b = await rig.mintCode()
    const core = authState(rig.relay.services).core
    const cookie = cookieOf(await rig.post('/api/auth/enroll/session', { code_auth: a.codeAuth }))
    const half = await deviceHalf(rig, b.code, cookie)
    expect(half.res.status).toBe(410)
    expect(await half.res.json()).toEqual({ error: 'code_invalid' })
    expect(core.device(half.dev.deviceId)).toBeNull()
    expect(core.findCode(b.codeAuth)).not.toBeNull() // B is not burned by someone else's session
    expect(core.findCode(a.codeAuth)).not.toBeNull()
    // The right code still works afterwards.
    expect((await deviceHalf(rig, a.code, cookie)).res.status).toBe(202)
  })

  describe('proof of possession for an already-pinned device (review F1)', () => {
    async function pinnedShell() {
      const bridge = await new FakeBridge({ relayWs: `ws://127.0.0.1:${rig.relay.port}`, key: rig.bridgeKey }).connect()
      const core = authState(rig.relay.services).core
      const a = await rig.mintCode()
      const cookieA = cookieOf(await rig.post('/api/auth/enroll/session', { code_auth: a.codeAuth }))
      const first = await deviceHalf(rig, a.code, cookieA)
      expect(first.res.status).toBe(202)
      bridge.send({ type: 'device.pinned', device_id: first.dev.deviceId, ok: true })
      await waitFor(() => core.device(first.dev.deviceId)?.pinned === true, 3000, 'pinned')
      return { bridge, core, dev: first.dev }
    }
    const body = (code: string, dev: Awaited<ReturnType<typeof createExtractableDeviceKeyForTests>>) => ({
      device: { id: dev.deviceId, name: 'Mac app', pubkey_jwk: dev.publicJwk },
      binding: bindingMac(deriveEnrollBind(code), dev.deviceId, dev.publicJwk),
      code_auth: deriveEnrollAuth(code),
    })

    it('a proof is bound to the session and the code: another session cannot use it, nor another code', async () => {
      const { bridge, dev } = await pinnedShell()
      try {
        const b = await rig.mintCode()
        const c2 = await rig.mintCode()
        const s1 = cookieOf(await rig.post('/api/auth/enroll/session', { code_auth: b.codeAuth }))
        const s2 = cookieOf(await rig.post('/api/auth/enroll/session', { code_auth: c2.codeAuth }))
        const { challenge } = (await (
          await rig.post('/api/auth/device/verify', body(b.code, dev), { cookie: s1 })
        ).json()) as {
          challenge: string
        }
        const sig = await signDeviceProof(dev.privateKey, {
          nonce: challenge,
          codeId: b.codeId,
          deviceId: dev.deviceId,
        })
        // a different session replaying it (with its own code)
        expect(
          (
            await rig.post(
              '/api/auth/device/verify',
              { ...body(c2.code, dev), proof: { nonce: challenge, sig } },
              { cookie: s2 },
            )
          ).status,
        ).toBe(409)
        // same session, signature made for a different code id
        const { challenge: ch2 } = (await (
          await rig.post('/api/auth/device/verify', body(b.code, dev), { cookie: s1 })
        ).json()) as {
          challenge: string
        }
        const wrong2 = await signDeviceProof(dev.privateKey, { nonce: ch2, codeId: c2.codeId, deviceId: dev.deviceId })
        expect(
          (
            await rig.post(
              '/api/auth/device/verify',
              { ...body(b.code, dev), proof: { nonce: ch2, sig: wrong2 } },
              { cookie: s1 },
            )
          ).status,
        ).toBe(409)
      } finally {
        await bridge.close()
      }
    })

    it("a device still waiting for the Mac needs the proof too: a second code cannot ride the owner's pending yes", async () => {
      const bridge = await new FakeBridge({ relayWs: `ws://127.0.0.1:${rig.relay.port}`, key: rig.bridgeKey }).connect()
      try {
        const core = authState(rig.relay.services).core
        const session = async (codeAuth: string) =>
          cookieOf(await rig.post('/api/auth/enroll/session', { code_auth: codeAuth }))
        const a = await rig.mintCode()
        const owner = await session(a.codeAuth)
        const { dev } = await deviceHalf(rig, a.code, owner)
        // someone with another live code and the owner's PUBLIC key
        const b = await rig.mintCode()
        const attacker = await session(b.codeAuth)
        expect((await rig.post('/api/auth/device/verify', body(b.code, dev), { cookie: attacker })).status).toBe(409)
        bridge.send({ type: 'device.pinned', device_id: dev.deviceId, ok: true })
        await waitFor(() => core.device(dev.deviceId)?.pinned === true, 3000, 'pinned')
        expect((await rig.get('/api/connections', attacker)).status).toBe(403)
        expect((await rig.get('/api/connections', owner)).status).toBe(200)
      } finally {
        await bridge.close()
      }
    })

    it('five wrong proofs burn the code they were sent with, from any address, and no other code', async () => {
      const { bridge, core, dev } = await pinnedShell()
      try {
        const held = await rig.mintCode()
        const other = await rig.mintCode()
        const cookie = cookieOf(await rig.post('/api/auth/enroll/session', { code_auth: held.codeAuth }))
        let proof: { nonce: string; sig: string } | undefined
        for (let i = 0; i <= 5; i++) {
          expect(core.findCode(held.codeAuth), `try ${i}`).not.toBeNull()
          const r = await rig.post(
            '/api/auth/device/verify',
            { ...body(held.code, dev), ...(proof && { proof }) },
            { cookie },
          )
          expect(r.status).toBe(409)
          proof = { nonce: ((await r.json()) as { challenge: string }).challenge, sig: 'A'.repeat(86) }
        }
        expect(core.findCode(held.codeAuth)).toBeNull()
        expect(core.findCode(other.codeAuth)).not.toBeNull()
        const elsewhere = { headers: { 'x-real-ip': '198.51.100.99' } }
        expect((await rig.post('/api/auth/enroll/session', { code_auth: held.codeAuth }, elsewhere)).status).toBe(410)
      } finally {
        await bridge.close()
      }
    })
  })

  it('two parallel device/verify calls on one code enroll exactly one device (review F2)', async () => {
    const c = await rig.mintCode()
    const cookie = cookieOf(await rig.post('/api/auth/enroll/session', { code_auth: c.codeAuth }))
    const [r1, r2] = await Promise.all([deviceHalf(rig, c.code, cookie), deviceHalf(rig, c.code, cookie)])
    expect([r1.res.status, r2.res.status].sort()).toEqual([202, 410])
  })

  it('never writes the code to the logs or the database in plaintext', async () => {
    const c = await rig.mintCode()
    const res = await rig.post('/api/auth/enroll/session', { code_auth: c.codeAuth })
    const cookie = cookieOf(res)
    await deviceHalf(rig, c.code, cookie)
    await rig.post('/api/auth/enroll/session', { code_auth: deriveEnrollAuth(newEnrollCode()) })
    const token = cookie.split('=')[1] as string
    const core = authState(rig.relay.services).core
    const tables = core.db.prepare("select name from sqlite_master where type = 'table'").pluck().all() as string[]
    const dump = tables.map((t) => JSON.stringify(core.db.prepare(`select * from "${t}"`).all())).join('\n')
    for (const secret of [c.code, c.codeAuth, token]) {
      expect(dump).not.toContain(secret)
      expect(rig.logs.join('\n')).not.toContain(secret)
    }
    expect(dump).toContain(c.hash) // only the hash is kept
  })

  it('the minted session cannot reach any data route before pinning', async () => {
    const c = await rig.mintCode()
    const cookie = cookieOf(await rig.post('/api/auth/enroll/session', { code_auth: c.codeAuth }))
    const allowed = new Set(['/api/me', '/api/auth/logout', '/api/auth/device/verify'])
    const fill = (p: string) => p.replace(/:[A-Za-z_]+/g, 'x0')
    for (const r of ROUTE_LIST) {
      if (r.auth !== 'session' || r.path === '/ws' || r.path === '/bridge' || allowed.has(r.path)) continue
      const res = await fetch(`${rig.base}${fill(r.path)}`, {
        method: r.method,
        headers: { cookie, origin: ORIGIN, 'x-talos-csrf': '1', 'content-type': 'application/json' },
        ...(r.method === 'GET' || r.method === 'DELETE' ? {} : { body: '{}' }),
      })
      expect(res.status, `${r.method} ${r.path}`).toBe(403)
      expect(await res.json(), `${r.method} ${r.path}`).toEqual({ error: 'device_not_pinned' })
    }
  })
})
