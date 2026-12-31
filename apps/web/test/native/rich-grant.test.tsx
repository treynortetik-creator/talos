// Rich iPhone notifications, the web half: the grant that lets a phone show message text and press Reply / Approve without
// opening the app (docs/IOS-PUSH.md "Message text and quick actions"). A fake shell stands in for the iPhone app; the relay
// fake checks the grant with the REAL protocol check (checkGrant / verifyOwnerFrame), so a wrong signature or key is refused.
import {
  checkGrant,
  createDeviceKey,
  GRANT_MAX_LIFETIME_MS,
  NativeGrant,
  NativeGrantRevoke,
  signOwnerFrame,
  verifyOwnerFrame,
} from '@talos-app/protocol'
import { waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { clearLocalData } from '../../src/features/auth/session.ts'
import {
  disableNativePush,
  enableNativePush,
  refreshNativeOnOpen,
  resetNativePushForTests,
  setNativeText,
  useNativePush,
} from '../../src/features/pwa/nativePush.ts'
import type { TalosClient } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { createHttp } from '../../src/lib/http.ts'
import { createMemoryStorage as memoryStorage } from '../../src/lib/storage.ts'

const TOKEN = 'ab'.repeat(32)
const ENC = 'B'.padEnd(87, 'e')
const ACT = 'B'.padEnd(87, 'a')
const DAY = 86_400_000

beforeEach(() => {
  localStorage.clear()
  resetNativePushForTests()
  useNativePush.setState({ view: { kind: 'checking' }, busy: false, note: null, rich: null, pendingRevoke: false })
})

/** A shell that has the new calls. `log` records them in order, with the grant string it was handed. */
function shell(
  o: { storeFails?: boolean; permission?: string; keysGate?: Promise<void>; storeGate?: Promise<void> } = {},
) {
  const log: Array<{ call: string; grant?: string }> = []
  let permission = o.permission ?? 'prompt'
  const plugin: Record<string, unknown> = {
    getStatus: async () => ({ permission }),
    register: async () => {
      permission = 'granted'
      return { token: TOKEN, env: 'sandbox' }
    },
    unregister: async () => void log.push({ call: 'unregister' }),
    addListener: async () => ({ remove: () => {} }),
  }
  plugin.nativeKeys = async () => {
    log.push({ call: 'nativeKeys' })
    await o.keysGate
    return { enc_pub: ENC, act_pub: ACT }
  }
  plugin.storeGrant = async (a: { grant: string }) => {
    log.push({ call: 'storeGrant', grant: a.grant })
    await o.storeGate
    if (o.storeFails) throw new Error('invalid')
  }
  plugin.clearGrant = async () => void log.push({ call: 'clearGrant' })
  const scope = {
    Capacitor: { isNativePlatform: () => true, getPlatform: () => 'ios', Plugins: { TalosPush: plugin } },
  }
  return {
    scope,
    log,
  }
}

/** The relay: token registration as before, and /api/push/grant checked with the protocol's own functions. */
function relay(
  devicePub: Parameters<typeof checkGrant>[1],
  o: { grantExpIn?: number; registered?: boolean; now: () => number },
) {
  const posts: Array<{ path: string; body: Record<string, unknown> }> = []
  let grant: { raw: string; exp: number } | null =
    o.grantExpIn !== undefined ? { raw: '{}', exp: o.now() + o.grantExpIn } : null
  let registered = o.registered ?? false
  const fn = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const path = String(url)
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined
    if (path === '/api/push/apns' && method === 'GET') return Response.json({ configured: true, registered })
    if (path === '/api/push/apns' && method === 'POST') {
      registered = body?.op === 'register'
      return new Response(null, { status: 204 })
    }
    if (path === '/api/push/grant' && method === 'GET')
      return Response.json(grant ? { registered: true, exp: new Date(grant.exp).toISOString() } : { registered: false })
    if (path === '/api/push/grant' && method === 'POST') {
      posts.push({ path, body: body ?? {} })
      if (NativeGrantRevoke.safeParse(body).success) {
        if (!(await verifyOwnerFrame(body ?? {}, devicePub)))
          return Response.json({ error: 'bad_signature' }, { status: 401 })
        grant = null
        return new Response(null, { status: 204 })
      }
      const g = await checkGrant(body, devicePub, o.now())
      if (!g.ok) return Response.json({ error: g.reason }, { status: 400 })
      grant = { raw: JSON.stringify(body), exp: Date.parse(g.grant.exp) }
      return new Response(null, { status: 204 })
    }
    return new Response(null, { status: 404 })
  })
  return { http: createHttp(fn as unknown as typeof fetch), posts, grantHeld: () => grant, fn }
}

async function world(
  o: Parameters<typeof relay>[1] extends infer T ? Omit<Extract<T, object>, 'now'> : never = {},
  shellOpts = {},
) {
  const key = await createDeviceKey()
  const clock = { t: Date.parse('2026-11-01T18:00:00.000Z') }
  const now = () => clock.t
  const r = relay(key.publicJwk, { ...o, now })
  const s = shell(shellOpts)
  const client = {
    ...createFakeClient(),
    signOwnerFrame: (f: Record<string, unknown>) => signOwnerFrame({ ...f, device_id: key.deviceId }, key.privateKey),
  } as unknown as TalosClient
  const deps = { client, http: r.http, scope: s.scope, now: () => new Date(clock.t) }
  return { key, r, s, deps }
}

describe('Consent to show message text', () => {
  it("Turn off then Turn on keeps the owner's decision: a fixed phrase chosen stays a fixed phrase", async () => {
    const w = await world()
    await enableNativePush(w.deps)
    await setNativeText(w.deps, false)
    await disableNativePush(w.deps)
    await enableNativePush(w.deps)
    expect(w.r.grantHeld()).toBeNull()
    expect(useNativePush.getState().rich).toBe(false)
    await refreshNativeOnOpen(w.deps)
    expect(w.r.grantHeld()).toBeNull()
  })

  it('"Show message text" signs the two keys the shell made with the device key, the relay accepts it, and only then the shell keeps it', async () => {
    const w = await world()
    await enableNativePush(w.deps)
    await setNativeText(w.deps, true)
    const grantPost = w.r.posts.filter((p) => NativeGrant.safeParse(p.body).success).at(-1)
    expect(grantPost).toBeTruthy()
    expect(grantPost?.body).toMatchObject({
      type: 'native.grant',
      enc_pub: ENC,
      act_pub: ACT,
      device_id: w.key.deviceId,
    })
    expect(grantPost?.body.scopes).toEqual(['reply', 'approve_low'])
    const life = Date.parse(String(grantPost?.body.exp)) - Date.parse(String(grantPost?.body.ts))
    expect(life).toBe(GRANT_MAX_LIFETIME_MS)
    // the shell holds the exact bytes the relay holds: the relay compares them byte for byte when a tap arrives
    const stored = w.s.log.filter((c) => c.call === 'storeGrant').at(-1)
    expect(stored?.grant).toBe(w.r.grantHeld()?.raw)
    expect(w.s.log.map((c) => c.call).indexOf('storeGrant')).toBeGreaterThan(
      w.s.log.map((c) => c.call).indexOf('nativeKeys'),
    )
    expect(useNativePush.getState().rich).toBe(true)
  })
})

describe('Turn off, sign out and the open-time renewal', () => {
  it('Turn off deletes the keys on the phone first, then revokes at the relay with a signed frame', async () => {
    const w = await world()
    await enableNativePush(w.deps)
    await setNativeText(w.deps, true)
    w.s.log.length = 0
    await disableNativePush(w.deps)
    expect(w.s.log.map((c) => c.call)).toEqual(['clearGrant', 'unregister'])
    const revoke = w.r.posts.filter((p) => NativeGrantRevoke.safeParse(p.body).success).at(-1)
    expect(await verifyOwnerFrame(revoke?.body ?? {}, w.key.publicJwk)).toBe(true)
    expect(w.r.grantHeld()).toBeNull()
    expect(useNativePush.getState().rich).toBeNull()
  })

  it('signing out clears the grant and the keys out of the iPhone Keychain', async () => {
    const { scope, log } = shell()
    vi.stubGlobal('Capacitor', scope.Capacitor)
    try {
      await clearLocalData(memoryStorage())
      await waitFor(() => expect(log).toEqual([{ call: 'clearGrant' }]))
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('opening the app renews a grant with under 20 days left, leaves a healthy one alone, and makes one when none exists', async () => {
    for (const [expIn, renews] of [
      [25 * DAY, false],
      [5 * DAY, true],
      [undefined, true],
    ] as const) {
      resetNativePushForTests()
      const w = await world(expIn === undefined ? {} : { grantExpIn: expIn }, { permission: 'granted' })
      // the owner turned notifications on earlier, with message text
      localStorage.setItem('talos.nativePush.choice', 'on')
      localStorage.setItem('talos.nativePush.text', 'on')
      localStorage.setItem('talos.nativePush.grantStored', '1') // the phone holds the keys that go with the relay's grant
      await refreshNativeOnOpen(w.deps)
      const made = w.r.posts.some((p) => NativeGrant.safeParse(p.body).success)
      expect(made, `exp in ${expIn}`).toBe(renews)
    }
  })

  it('Turn off during a renewal wins: no grant comes back at the relay or in the Keychain, and the row is not rewritten', async () => {
    let open!: () => void
    const keysGate = new Promise<void>((r) => {
      open = r
    })
    const w = await world({}, { permission: 'granted', keysGate })
    localStorage.setItem('talos.nativePush.choice', 'on')
    localStorage.setItem('talos.nativePush.text', 'on')
    const renewing = refreshNativeOnOpen(w.deps)
    await waitFor(() => expect(w.s.log.some((c) => c.call === 'nativeKeys')).toBe(true))
    await disableNativePush(w.deps) // owner taps Turn off while the phone is still making keys
    w.s.log.length = 0
    open()
    await renewing
    expect(w.s.log.map((c) => c.call)).not.toContain('storeGrant')
    expect(w.r.grantHeld()).toBeNull()
    expect(useNativePush.getState().rich).toBeNull()
  })
})

const grantPosts = (w: { r: { posts: Array<{ body: Record<string, unknown> }> } }) =>
  w.r.posts.filter((p) => NativeGrant.safeParse(p.body).success)

describe('Grant revocation and storage', () => {
  it('sign-out, then pairing the same phone again: no grant is made on open, and the relay copy is taken back', async () => {
    const w = await world({}, { permission: 'granted' })
    await enableNativePush(w.deps)
    await setNativeText(w.deps, true)
    expect(w.r.grantHeld()).not.toBeNull()
    const before = grantPosts(w).length
    await clearLocalData(memoryStorage()) // sign-out, or a revoke, or a 401
    expect(localStorage.getItem('talos.nativePush.text')).toBe('off')
    expect(localStorage.getItem('talos.nativePush.grantStored')).toBeNull()
    // the same phone is paired again; the owner has to turn notifications on again or the old choice might still say 'on'
    localStorage.setItem('talos.nativePush.choice', 'on')
    await refreshNativeOnOpen(w.deps)
    await refreshNativeOnOpen(w.deps)
    expect(grantPosts(w).length).toBe(before)
    expect(w.r.grantHeld()).toBeNull() // the grant idle expiry left at the relay is revoked
    expect(useNativePush.getState().pendingRevoke).toBe(false)
  })

  it('"Use a fixed phrase only" offline: the phone is cleared, the note says the server has not confirmed, and the next open retries until it lands', async () => {
    localStorage.setItem('talos.nativePush.choice', 'on') // a page from before 0.11 that recorded text as off
    localStorage.setItem('talos.nativePush.text', 'off')
    const w = await world({}, { permission: 'granted' })
    await enableNativePush(w.deps)
    await setNativeText(w.deps, true)
    const real = w.r.fn.getMockImplementation()
    let offline = true
    w.r.fn.mockImplementation(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (offline && String(url) === '/api/push/grant' && init?.method === 'POST') throw new TypeError('offline')
      return real?.(url, init) as Promise<Response>
    })
    await setNativeText(w.deps, false)
    expect(w.s.log.map((c) => c.call)).toContain('clearGrant')
    expect(w.r.grantHeld()).not.toBeNull() // still held by the server
    expect(useNativePush.getState().note).toMatch(/hasn't confirmed/)
    expect(useNativePush.getState().pendingRevoke).toBe(true)
    expect(useNativePush.getState().rich).toBe(false)
    // still offline at the next open: still pending, no grant comes back
    await refreshNativeOnOpen(w.deps)
    expect(w.r.grantHeld()).not.toBeNull()
    expect(useNativePush.getState().pendingRevoke).toBe(true)
    expect(grantPosts(w).length).toBe(1)
    // back online: the stored choice is sent again
    offline = false
    await refreshNativeOnOpen(w.deps)
    expect(w.r.grantHeld()).toBeNull()
    expect(useNativePush.getState().pendingRevoke).toBe(false)
  })

  it('the phone refuses to keep a grant the relay accepted: the relay copy is revoked and the row says text is off', async () => {
    const w = await world({}, { permission: 'granted', storeFails: true })
    await enableNativePush(w.deps)
    await setNativeText(w.deps, true)
    expect(w.r.grantHeld()).toBeNull()
    expect(useNativePush.getState().rich).toBe(false)
    expect(useNativePush.getState().note).toMatch(/Try turning on message text again/)
  })
})

describe('text stays off after a block, a failed write and a sign-out race', () => {
  const live = (w: Awaited<ReturnType<typeof world>>) => {
    localStorage.setItem('talos.nativePush.choice', 'on')
    localStorage.setItem('talos.nativePush.text', 'on')
    localStorage.setItem('talos.nativePush.grantStored', '1')
    expect(w.r.grantHeld()).not.toBeNull()
  }

  it('an offline open still reads the permission first: a block ends the text choice and clears the keys with no network at all', async () => {
    const w = await world({ grantExpIn: 25 * DAY, registered: true }, { permission: 'denied' })
    live(w)
    w.r.fn.mockImplementation(async () => {
      throw new TypeError('offline')
    })
    await refreshNativeOnOpen(w.deps)
    expect(localStorage.getItem('talos.nativePush.text')).toBe('off')
    expect(localStorage.getItem('talos.nativePush.grantStored')).toBeNull()
    expect(w.s.log.map((c) => c.call)).toContain('clearGrant')
  })

  it('a failed write of "off" cannot leave "on" standing: the choice fails toward off', async () => {
    const w = await world({}, { permission: 'granted' })
    await enableNativePush(w.deps)
    await setNativeText(w.deps, true)
    expect(localStorage.getItem('talos.nativePush.text')).toBe('on')
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota')
    })
    try {
      await setNativeText(w.deps, false) // the write of off fails; storage still says on
      expect(localStorage.getItem('talos.nativePush.text')).toBe('on')
      const before = grantPosts(w).length
      await refreshNativeOnOpen(w.deps) // must not renew
      expect(grantPosts(w).length).toBe(before)
      expect(w.r.grantHeld()).toBeNull()
    } finally {
      spy.mockRestore()
    }
  })

  it('sign-out landing during the grant POST: nothing is stored on the phone and the relay copy is taken back', async () => {
    localStorage.setItem('talos.nativePush.choice', 'on') // a page from before 0.11 that recorded text as off
    localStorage.setItem('talos.nativePush.text', 'off')
    const w = await world({}, { permission: 'granted' })
    await enableNativePush(w.deps)
    const real = w.r.fn.getMockImplementation()
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => {
      release = r
    })
    w.r.fn.mockImplementation(async (url: RequestInfo | URL, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {}
      if (String(url) === '/api/push/grant' && init?.method === 'POST' && NativeGrant.safeParse(body).success) {
        const res = await real?.(url, init)
        await gate
        return res as Response
      }
      return real?.(url, init) as Promise<Response>
    })
    const pending = setNativeText(w.deps, true)
    await waitFor(() => expect(w.r.grantHeld()).not.toBeNull())
    await clearLocalData(memoryStorage()) // sign-out while the relay is answering
    release()
    await pending
    expect(w.s.log.map((c) => c.call)).not.toContain('storeGrant')
    expect(localStorage.getItem('talos.nativePush.text')).toBe('off')
    expect(localStorage.getItem('talos.nativePush.grantStored')).toBeNull()
    expect(w.r.grantHeld()).toBeNull()
  })
})

describe('Sign-out during the Keychain write', () => {
  for (const [name, start] of [
    ['Turn on', (w: Awaited<ReturnType<typeof world>>) => enableNativePush(w.deps)],
    ['Show message text', (w: Awaited<ReturnType<typeof world>>) => setNativeText(w.deps, true)],
  ] as const) {
    it(`${name}: a sign-out while the phone is storing the grant leaves no words on and no keys behind`, async () => {
      let release = () => {}
      const gate = new Promise<void>((r) => {
        release = r
      })
      if (name === 'Show message text') localStorage.setItem('talos.nativePush.text', 'off') // kept off: Turn on makes no grant itself
      if (name === 'Show message text') localStorage.setItem('talos.nativePush.choice', 'on')
      const w = await world({}, { storeGate: gate, permission: 'granted' })
      const turning = start(w)
      await waitFor(() => expect(w.s.log.map((c) => c.call)).toContain('storeGrant'))
      await clearLocalData(memoryStorage()) // sign-out, with the Keychain write still open
      release()
      await turning
      expect(localStorage.getItem('talos.nativePush.text')).not.toBe('on')
      expect(localStorage.getItem('talos.nativePush.grantStored')).toBeNull()
      expect(useNativePush.getState().rich).not.toBe(true)
      expect(w.r.grantHeld()).toBeNull()
      const calls = w.s.log.map((c) => c.call)
      expect(calls.lastIndexOf('clearGrant')).toBeGreaterThan(calls.lastIndexOf('storeGrant'))
    })
  }
})
