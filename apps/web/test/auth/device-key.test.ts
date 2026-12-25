import {
  createExtractableDeviceKeyForTests,
  deriveEnrollAuth,
  enrollAuthHash,
  enrollCodeId,
  newEnrollCode,
  verifyDeviceProof,
} from '@talos-app/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runEnrollment } from '../../src/features/auth/passkeys.ts'
import { useSession } from '../../src/features/auth/session.ts'
import { startOwnerClient } from '../../src/features/auth/startClient.ts'
import { DeviceKeyUnreadableError, ensureDeviceKey, loadDeviceKey } from '../../src/lib/deviceKey.ts'
import type { SocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'

// A stored device key the browser cannot read is not a missing one. WebKit answers `null` (no error) for a saved row whose
// CryptoKey it cannot unwrap (it needs a Keychain item to do so); a row that was never saved answers `undefined`.
describe('device key unreadable', () => {
  afterEach(() => vi.restoreAllMocks())

  /** Memory storage whose first `fails` reads of the key answer as WebKit does for a row it cannot read. */
  async function unreadableFor(fails: number, bad: unknown = null) {
    const inner = createMemoryStorage()
    const key = await ensureDeviceKey(inner)
    let left = fails
    let puts = 0
    const storage: Storage = {
      ...inner,
      async get<T>(store: Parameters<Storage['get']>[0], k: string) {
        if (store === 'keys' && left > 0) {
          left--
          return bad as T
        }
        return inner.get<T>(store, k)
      },
      async put(store, k, v) {
        if (store === 'keys') puts++
        return inner.put(store, k, v)
      },
    }
    return { storage, inner, key, puts: () => puts }
  }

  const clientOn = (storage: Storage) => ({
    deviceKey: () => loadDeviceKey(storage),
    start: vi.fn(async () => {}),
  })
  const noPause = async () => {}
  const run = (storage: Storage, pinned: boolean, client = clientOn(storage)) =>
    startOwnerClient({ client, storage, pinned, isGone: () => false, pause: noPause })

  describe('a device key that cannot be read', () => {
    it.each([
      ['null', null],
      ['a row without its private key', { deviceId: 'dev_1', publicJwk: {}, privateKey: null }],
    ])('%s is a failed read, never "no key"', async (_name, bad) => {
      const { storage } = await unreadableFor(1, bad)
      await expect(loadDeviceKey(storage)).rejects.toThrow(/could not be read/)
    })

    it('a row that was never saved is "no key"', async () => {
      expect(await loadDeviceKey(createMemoryStorage())).toBeNull()
    })

    it('is never replaced by a new key', async () => {
      const { storage, inner, key, puts } = await unreadableFor(10)
      await expect(ensureDeviceKey(storage)).rejects.toThrow(/could not be read/)
      expect(puts()).toBe(0)
      expect((await loadDeviceKey(inner))?.deviceId).toBe(key.deviceId)
    })

    it.each([true, false])('is read again and the app starts once it reads (pinned: %s)', async (pinned) => {
      const { storage } = await unreadableFor(2)
      expect(await run(storage, pinned)).toBe('started')
    })

    it('that stays unreadable is reported as such, never as "no key"', async () => {
      const { storage } = await unreadableFor(1000)
      expect(await run(storage, true)).toBe('key')
    })

    it('an empty answer on a session the server says is paired is read again before it is believed', async () => {
      const { key } = await unreadableFor(0)
      const client = {
        deviceKey: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValue(key),
        start: vi.fn(async () => {}),
      }
      expect(await run(createMemoryStorage(), true, client)).toBe('started')
    })

    it('a key that really is gone still ends in "no key", paired session or not', async () => {
      expect(await run(createMemoryStorage(), true)).toBe('no-key')
      expect(await run(createMemoryStorage(), false)).toBe('no-key')
    })

    it('a hidden app waits to be in front before it reads again', async () => {
      const { storage } = await unreadableFor(1)
      const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
      const client = clientOn(storage)
      let result: string | null = null
      const done = startOwnerClient({ client, storage, pinned: true, isGone: () => false }).then((r) => {
        result = r
      })
      await new Promise((r) => setTimeout(r, 20)) // timing-ok: nothing is scheduled while hidden, so this only lets reads settle
      expect(result).toBeNull()
      visibility.mockReturnValue('visible')
      document.dispatchEvent(new Event('visibilitychange'))
      await done
      expect(result).toBe('started')
    })
  })

  describe('pairing with a new link on a phone whose key never reads', () => {
    afterEach(() => vi.unstubAllGlobals())

    it('replaces that key, and only then', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => Response.json({ signed_in: true, device_pinned: false })),
      )
      const key = await ensureDeviceKey(createMemoryStorage())
      const ensureDevice = vi.fn(async (opts?: { replace?: boolean }) => {
        if (!opts?.replace) throw new DeviceKeyUnreadableError()
        return key
      })
      const done = await runEnrollment(newEnrollCode(), { ensureDevice } as unknown as SocketClient)
      expect(done.deviceId).toBe(key.deviceId)
      expect(ensureDevice.mock.calls).toEqual([[], [{ replace: true }]])
    })
  })
})

// #1218: the relay accepted device/verify but the browser lost the response. The owner approved on the computer, so the
// session is now pinned and the setup code is spent. Retrying must recognize the pinned device, not say "This link expired".
describe('enroll lost response', () => {
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

  beforeEach(() => {
    useSession.setState({ status: 'loading', me: null, offline: false })
  })
  afterEach(() => vi.unstubAllGlobals())

  type Opts = { me?: Record<string, unknown>; meStatus?: number; enrollOptionsStatus?: number }

  async function run(verifyStatus: number, pinned: boolean, o: Opts = {}) {
    const key = await createExtractableDeviceKeyForTests()
    const calls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        calls.push(url)
        if (url === '/api/me')
          return json(o.meStatus ?? 200, o.me ?? { device_id: key.deviceId, device_pinned: pinned, has_passkey: true })
        if (url === '/api/auth/device/verify') return json(verifyStatus, {})
        if (url === '/api/auth/enroll/options') return json(o.enrollOptionsStatus ?? 404, {})
        return json(404, {})
      }),
    )
    const client = { ensureDevice: async () => key, reconnect: () => {} } as unknown as SocketClient
    const result = await runEnrollment(newEnrollCode(), client).then(
      (r) => (r.alreadyPinned ? 'ok:alreadyPinned' : 'ok'),
      (e: Error & { kind?: string }) => `${e.name}:${e.message}`,
    )
    return { result, calls }
  }

  it('neither the setup code nor a key reaches the reason behind Details', async () => {
    vi.stubGlobal('fetch', async () => json(200, { device_pinned: false, has_passkey: true }))
    vi.spyOn(console, 'warn').mockImplementationOnce(() => {})
    const [code, key] = [newEnrollCode(), ['sk', 'ant', 'abcd1234efgh'].join('-')]
    const ensureDevice = async () => Promise.reject(new Error(`Refused ${code} from /enroll#${code} ${key}`))
    const client = { ensureDevice, reconnect: () => {} } as unknown as SocketClient
    const e = await runEnrollment(code, client).catch((e: unknown) => e as { why?: string })
    expect(e).toHaveProperty('why', 'Refused [redacted] from /enroll#[redacted] [redacted]')
  })

  describe('runEnrollment retry after a lost device/verify response', () => {
    it.each([401, 403, 404, 410])(
      'a spent code (%i) on an already pinned session pairs, flagged alreadyPinned',
      async (status) => {
        expect((await run(status, true)).result).toBe('ok:alreadyPinned')
      },
    )
    it('a spent code on an unpinned session still says the link expired', async () => {
      expect((await run(410, false)).result).toContain('This link expired.')
    })
    it('a session pinned to a DIFFERENT device is not this key paired: the link expired', async () => {
      const r = await run(410, true, { me: { device_id: 'other', device_pinned: true, has_passkey: true } })
      expect(r.result).toContain('This link expired.')
    })
    it('a session with no device id is not this key paired', async () => {
      const r = await run(410, true, { me: { device_pinned: true, has_passkey: true } })
      expect(r.result).toContain('This link expired.')
    })
    it('no key yet (setup options refused 410 while signed out) says expired and never asks /api/me again', async () => {
      const r = await run(410, true, { meStatus: 401, me: {}, enrollOptionsStatus: 410 })
      expect(r.result).toContain('This link expired.')
      expect(r.calls.filter((u) => u === '/api/me')).toHaveLength(1) // the first status check only
    })
  })
})

// The start sequence behind the session gate: finish an owed wipe, then start the socket client. If the gate's effect was
// torn down while the wipe was running (sign-out, route change, a second run), the client must not be started by the old run.
describe('start owner client', () => {
  beforeEach(() => localStorage.setItem('talos-app:wipe-pending', 'all'))
  afterEach(() => localStorage.removeItem('talos-app:wipe-pending'))

  const fakeClient = (key: unknown = { deviceId: 'dev_1' }) => ({
    deviceKey: vi.fn(async () => key),
    start: vi.fn(async () => {}),
  })

  describe('startOwnerClient', () => {
    it('does not start the client when the gate went away while the owed wipe was running', async () => {
      const client = fakeClient()
      let gone = false
      const storage = createMemoryStorage()
      const realClear = storage.clear.bind(storage)
      storage.clear = async (name) => {
        gone = true // the effect is cleaned up mid-wipe
        return realClear(name)
      }
      const result = await startOwnerClient({ client, storage, pinned: false, isGone: () => gone })
      expect(result).toBe('gone')
      expect(client.start).not.toHaveBeenCalled()
    })

    it('starts the client after a finished wipe', async () => {
      const client = fakeClient()
      const result = await startOwnerClient({
        client,
        storage: createMemoryStorage(),
        pinned: true,
        isGone: () => false,
      })
      expect(result).toBe('started')
      expect(client.start).toHaveBeenCalledWith({ pinned: true })
    })

    it('reports a wipe that cannot finish, and a storage that will not open', async () => {
      const storage = createMemoryStorage()
      storage.clear = async () => {
        throw new Error('denied')
      }
      expect(await startOwnerClient({ client: fakeClient(), storage, pinned: false, isGone: () => false })).toBe('wipe')
      localStorage.removeItem('talos-app:wipe-pending')
      const broken = { deviceKey: vi.fn(async () => Promise.reject(new Error('no'))), start: vi.fn() }
      expect(
        await startOwnerClient({
          client: broken,
          storage: createMemoryStorage(),
          pinned: false,
          isGone: () => false,
          pause: async () => {},
        }),
      ).toBe('storage')
    })

    it('says there is no key so the gate can send the owner to enroll', async () => {
      expect(
        await startOwnerClient({
          client: fakeClient(null),
          storage: createMemoryStorage(),
          pinned: false,
          isGone: () => false,
        }),
      ).toBe('no-key')
    })
  })
})

// WP-N0 review F1, web side: signing in again on a device the Mac already pinned answers 409 device_proof_required with a
// nonce; the page signs it with the device key and sends the same request again.
describe('auth device proof', () => {
  afterEach(() => vi.unstubAllGlobals())

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

  describe('runEnrollment: proof of possession', () => {
    it('signs the relay challenge with the device key and resends', async () => {
      const key = await createExtractableDeviceKeyForTests()
      const code = newEnrollCode()
      const nonce = 'A'.repeat(43)
      const sent: Array<Record<string, unknown>> = []
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: RequestInit) => {
          if (url === '/api/me') return json(200, { device_pinned: false, has_passkey: false })
          if (url === '/api/auth/device/verify') {
            const body = JSON.parse(String(init?.body)) as Record<string, unknown>
            sent.push(body)
            return body.proof
              ? json(202, { accepted: true })
              : json(409, { error: 'device_proof_required', challenge: nonce })
          }
          return json(404, {})
        }),
      )
      const client = { ensureDevice: async () => key } as unknown as SocketClient
      const out = await runEnrollment(code, client)
      expect(out.deviceId).toBe(key.deviceId)
      expect(sent).toHaveLength(2)
      expect(sent[0]?.proof).toBeUndefined()
      const proof = sent[1]?.proof as { nonce: string; sig: string }
      expect(proof.nonce).toBe(nonce)
      const codeId = enrollCodeId(enrollAuthHash(deriveEnrollAuth(code)))
      expect(await verifyDeviceProof(key.publicJwk, { nonce, codeId, deviceId: key.deviceId, sig: proof.sig })).toBe(
        true,
      )
    })

    it('does not retry on any other 409', async () => {
      const key = await createExtractableDeviceKeyForTests()
      const calls: string[] = []
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          calls.push(url)
          if (url === '/api/me') return json(200, { device_pinned: false, has_passkey: false })
          return json(409, { error: 'some_other_conflict' })
        }),
      )
      await expect(
        runEnrollment(newEnrollCode(), { ensureDevice: async () => key } as unknown as SocketClient),
      ).rejects.toThrow()
      expect(calls.filter((u) => u === '/api/auth/device/verify')).toHaveLength(1)
    })
  })
})

// PR #100 review, finding 9: a native shell that still holds the session of an EARLIER setup code (burned, expired, or the
// Mac said N) is "signed in" but unpinned. The relay pins a setup-code session only with the code that minted it, so the new
// code sent on that old session was refused 410 and each retry counted toward burning the new code. The shell now trades the
// new code for a fresh session first. A pinned session, and a browser with a passkey session, are left alone.
describe('auth leftover session', () => {
  const g = globalThis as Record<string, unknown>
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

  beforeEach(() => {
    useSession.setState({ status: 'loading', me: null, offline: false })
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    delete g.Capacitor
  })

  async function run(opts: { shell: boolean; pinned: boolean }) {
    const reconnects: string[] = []
    if (opts.shell) g.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'ios' }
    const key = await createExtractableDeviceKeyForTests()
    const calls: string[] = []
    let session = 'old' // which session the cookie jar holds
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        calls.push(url)
        if (url === '/api/me') return json(200, { device_pinned: opts.pinned && session === 'old', has_passkey: false })
        if (url === '/api/auth/enroll/session') {
          session = 'fresh'
          return json(200, { ok: true })
        }
        // the relay: a session made by another code cannot pin with this one
        if (url === '/api/auth/device/verify')
          return session === 'fresh' ? json(202, { accepted: true }) : json(410, {})
        return json(404, {})
      }),
    )
    const client = {
      ensureDevice: async () => key,
      reconnect: () => reconnects.push(session),
    } as unknown as SocketClient
    const out = await runEnrollment(newEnrollCode(), client).then(
      () => 'ok',
      (e: Error) => e.name,
    )
    return { calls, out, reconnects }
  }

  describe('runEnrollment in a native shell that kept an old unpinned session', () => {
    it('trades the new code for a fresh session BEFORE device/verify, and pairs', async () => {
      const r = await run({ shell: true, pinned: false })
      expect(r.out).toBe('ok')
      const order = r.calls.filter((u) => u !== '/api/me')
      expect(order).toEqual(['/api/auth/enroll/session', '/api/auth/device/verify'])
    })

    it('reconnects the socket after the session swap, so a limited socket on the old session is replaced', async () => {
      const r = await run({ shell: true, pinned: false })
      expect(r.reconnects).toEqual(['fresh'])
    })

    it('a pinned session in the shell is left alone: no enroll/session', async () => {
      const r = await run({ shell: true, pinned: true })
      expect(r.calls).not.toContain('/api/auth/enroll/session')
    })

    it('a browser with an existing passkey session is left alone: no enroll/session', async () => {
      const r = await run({ shell: false, pinned: false })
      expect(r.calls).not.toContain('/api/auth/enroll/session')
      expect(r.calls).toContain('/api/auth/device/verify')
    })
  })
})
