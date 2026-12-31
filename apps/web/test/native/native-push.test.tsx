// WP-I5 web: the iPhone shell's push plugin wrapper, the Settings row's states, signed registration, open-time refresh,
// notification taps. A fake window.Capacitor stands in for the shell; the relay is a fake fetch.
import { createDeviceKey, signOwnerFrame, verifyOwnerFrame } from '@talos-app/protocol'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NativePushRow } from '../../src/features/pwa/NativePushRow.tsx'
import {
  disableNativePush,
  enableNativePush,
  refreshNativeOnOpen,
  refreshNativePush,
  resetNativePushForTests,
  useNativePush,
} from '../../src/features/pwa/nativePush.ts'
import { ClientProvider, type TalosClient } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { createHttp } from '../../src/lib/http.ts'
import { nativePermission, onNativePushAction, registerNative } from '../../src/lib/nativePush.ts'

vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
)
const TOKEN = 'ab'.repeat(32)

beforeEach(() => {
  resetNativePushForTests()
  useNativePush.setState({ view: { kind: 'checking' }, busy: false, note: null })
})
afterEach(cleanup)

type Calls = Array<{ method: string; args?: unknown }>
function shell(
  o: { permission?: string; register?: (a: unknown) => Promise<unknown>; extra?: Record<string, unknown> } = {},
) {
  const calls: Calls = []
  const listeners: Array<(e: unknown) => void> = []
  let permission = o.permission ?? 'prompt'
  const plugin = {
    getStatus: async () => ({ permission }),
    register: async (a: unknown) => {
      calls.push({ method: 'register', args: a })
      const r = await (o.register ? o.register(a) : { token: TOKEN, env: 'sandbox' })
      permission = 'granted' // the owner tapped Allow
      return r
    },
    unregister: async () => void calls.push({ method: 'unregister' }),
    addListener: async (_e: string, cb: (e: unknown) => void) => {
      listeners.push(cb)
      return { remove: () => {} }
    },
    ...o.extra,
  }
  const scope = {
    Capacitor: { isNativePlatform: () => true, getPlatform: () => 'ios', Plugins: { TalosPush: plugin } },
  }
  return { scope, calls, listeners }
}

type Req = { method: string; path: string; body?: Record<string, unknown> }
function relay(o: { registered?: boolean; post?: (b: Record<string, unknown>) => Response } = {}) {
  const reqs: Req[] = []
  let registered = o.registered ?? false
  const fn = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const path = String(url)
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined
    reqs.push({ method, path, ...(body ? { body } : {}) })
    if (path === '/api/push/apns' && method === 'GET') {
      return Response.json({ configured: true, registered, accepts_mark: true })
    }
    if (path === '/api/push/apns' && method === 'POST') {
      if (o.post) return o.post(body ?? {})
      registered = body?.op === 'register'
      return new Response(null, { status: 204 })
    }
    return new Response(null, { status: 204 })
  })
  return { fn, reqs, http: createHttp(fn as unknown as typeof fetch) }
}

function row(r: ReturnType<typeof relay>, scope: unknown) {
  render(
    <ClientProvider client={createFakeClient()}>
      <NativePushRow http={r.http} scope={scope} />
    </ClientProvider>,
  )
}

describe('plugin wrapper', () => {
  it('a token the page cannot trust is refused: junk, uppercase, too short, wrong type, unknown env', async () => {
    const bad = [
      { token: 'zz'.repeat(32), env: 'sandbox' },
      { token: 'AB'.repeat(32), env: 'sandbox' },
      { token: 'ab', env: 'sandbox' },
      { token: 42, env: 'sandbox' },
      { token: TOKEN, env: 'staging' },
      { token: TOKEN },
      null,
      'ok',
    ]
    for (const r of bad) {
      const s = shell({ register: async () => r })
      await expect(registerNative({ prompt: true }, s.scope)).rejects.toMatchObject({ code: 'invalid' })
    }
  })

  it('permission: anything but granted/denied reads as prompt, never as granted', async () => {
    expect(await nativePermission(shell({ permission: 'granted' }).scope)).toBe('granted')
    expect(await nativePermission(shell({ permission: 'denied' }).scope)).toBe('denied')
    expect(await nativePermission(shell({ permission: 'provisional' }).scope)).toBe('prompt')
    expect(
      await nativePermission(shell({ extra: { getStatus: async () => Promise.reject(new Error('x')) } }).scope),
    ).toBe('prompt')
  })

  it('a tap navigates to the in-app path; anything else a page could be handed is dropped', async () => {
    const s = shell()
    const nav = vi.fn()
    const off = onNativePushAction(nav, s.scope)
    await Promise.resolve()
    const fire = s.listeners[0]
    expect(fire).toBeDefined()
    fire?.({ action: 'open', navigate: '/t/general' })
    expect(nav.mock.calls[0]?.[0]).toBe('/t/general')
    nav.mockClear()
    for (const navigate of [
      '//evil.example',
      'https://evil.example',
      'javascript:alert(1)',
      '/api/devices',
      '/media/x',
      '/%6dedia/x',
      '\\x',
      42,
      undefined,
      null,
    ])
      fire?.({ action: 'approve', navigate })
    fire?.(null)
    fire?.('/t/general')
    expect(nav).not.toHaveBeenCalled()
    off()
    await Promise.resolve()
  })
})

describe('turning it on', () => {
  it('a tap asks iOS (with the prompt), signs the token with the device key and posts exactly the signed frame', async () => {
    const mark = 'm'.repeat(22)
    const s = shell({ register: async () => ({ token: TOKEN, env: 'sandbox', mark }) })
    const r = relay()
    const key = await createDeviceKey()
    const client = {
      ...createFakeClient(),
      signOwnerFrame: (f: Record<string, unknown>) => signOwnerFrame({ ...f, device_id: key.deviceId }, key.privateKey),
    } as unknown as TalosClient
    render(
      <ClientProvider client={client}>
        <NativePushRow http={r.http} scope={s.scope} />
      </ClientProvider>,
    )
    await userEvent.click(await screen.findByRole('button', { name: 'Turn on notifications' }))
    await waitFor(() => expect(screen.getByTestId('native-push-status').textContent).toContain('On'))
    expect(s.calls).toEqual([{ method: 'register', args: { prompt: true } }])
    const post = r.reqs.find((q) => q.method === 'POST')
    expect(post?.path).toBe('/api/push/apns')
    expect(post?.body).toMatchObject({ v: 1, type: 'push.apns', op: 'register', token: TOKEN, env: 'sandbox', mark })
    // the signature is the device's, over the raw body (a real verification, not a shape check)
    expect(await verifyOwnerFrame(post?.body ?? {}, key.publicJwk)).toBe(true)
    expect(post?.body).not.toHaveProperty('relay')
  })

  it('the owner says No to the iOS dialog: Blocked, nothing sent to the server', async () => {
    const s = shell({ register: () => Promise.reject({ code: 'denied' }) })
    const r = relay()
    row(r, s.scope)
    await userEvent.click(await screen.findByRole('button', { name: 'Turn on notifications' }))
    await waitFor(() => expect(screen.getByTestId('native-push-status').textContent).toContain('Blocked'))
    expect(r.reqs.filter((q) => q.method === 'POST')).toHaveLength(0)
  })
})

describe('Approve and Open taps', () => {
  const CARD = 'c_01JBF3V7Q8K2M4N6P8R0S2T4V6'
  it('Approve arms only a bare /card/<id> path; Open and every other path never do', async () => {
    const s = shell()
    const nav = vi.fn()
    onNativePushAction(nav, s.scope)
    await Promise.resolve()
    const fire = s.listeners[0]
    const approve = `${'A'.repeat(42)}Q`
    const path = `/card/${CARD}`
    fire?.({ action: 'approve', navigate: path, approve })
    expect(nav).toHaveBeenCalledWith(path, { arm: CARD, approve })
    nav.mockClear()
    fire?.({ action: 'open', navigate: path, approve })
    fire?.({ action: 'approve', navigate: `${path}?x=1`, approve })
    fire?.({ action: 'approve', navigate: '/card/not-an-id', approve })
    expect(nav.mock.calls.map(([, opts]) => opts)).toEqual([undefined, undefined, undefined])
    fire?.({ action: 'approve', navigate: path, approve: 'invalid' })
    expect(nav).toHaveBeenLastCalledWith(path, { arm: CARD })
  })
})

describe('Turn off during an in-flight refresh', () => {
  it('unregisters after a refresh POST already on its way to the relay', async () => {
    const r = relay({ registered: true })
    const sent = Promise.withResolvers<void>()
    const deliver = Promise.withResolvers<void>()
    const http = createHttp(async (url, init) => {
      if (init?.body && JSON.parse(String(init.body)).op === 'register') {
        sent.resolve()
        await deliver.promise
      }
      return r.fn(url, init)
    })
    const client = createFakeClient()
    const signedOff = Promise.withResolvers<void>()
    const sign = client.signOwnerFrame.bind(client)
    vi.spyOn(client, 'signOwnerFrame').mockImplementation(async (frame) => {
      const signed = await sign(frame)
      if (frame.op === 'unregister') signedOff.resolve()
      return signed
    })
    const d = { client, scope: shell({ permission: 'granted' }).scope, http }
    const refresh = refreshNativeOnOpen(d)
    await sent.promise
    const disable = disableNativePush(d)
    await signedOff.promise
    // Let the unregister signature reach the caller while the earlier POST is still in flight.
    await new Promise<void>((resolve) => setImmediate(resolve))
    deliver.resolve()
    await Promise.all([refresh, disable])
    expect(r.reqs.filter((q) => q.method === 'POST').map((q) => q.body?.op)).toEqual(['register', 'unregister'])
    expect((await refreshNativePush(d)).kind).toBe('off')
  })

  it('the refresh that was already waiting on iOS does not put the token back', async () => {
    const requested = Promise.withResolvers<void>()
    let release: (v: unknown) => void = () => {}
    let first = true
    const s = shell({
      permission: 'granted',
      register: (a) => {
        const isFirst = first
        first = false
        return isFirst
          ? Promise.resolve({ token: TOKEN, env: 'sandbox' })
          : new Promise((res) => {
              release = res
              requested.resolve()
              void a
            })
      },
    })
    const r = relay({ registered: false })
    const d = { client: createFakeClient(), http: r.http, scope: s.scope }
    await enableNativePush(d)
    r.reqs.length = 0
    const open = refreshNativeOnOpen(d)
    await requested.promise
    await disableNativePush(d)
    release({ token: TOKEN, env: 'sandbox' })
    await open
    expect(r.reqs.filter((q) => q.method === 'POST').map((q) => q.body?.op)).toEqual(['unregister'])
  })
})

describe('turning it off', () => {
  it('off while the server is unreachable: stays On and says so (no false Off)', async () => {
    row(
      relay({ registered: true, post: () => new Response('x', { status: 503 }) }),
      shell({ permission: 'granted' }).scope,
    )
    await userEvent.click(await screen.findByRole('button', { name: 'Turn off' }))
    await waitFor(() => expect(screen.getByTestId('native-push-status').textContent).toContain("Couldn't check"))
  })
})

describe('on every open', () => {
  const deps = (r: ReturnType<typeof relay>, scope: unknown) => ({ client: createFakeClient(), http: r.http, scope })

  it('stays quiet for a phone the owner turned off, and for one he never turned on', async () => {
    const s = shell({ permission: 'granted' })
    const r = relay({ registered: true })
    await refreshNativeOnOpen(deps(r, s.scope)) // never turned on
    await enableNativePush(deps(r, s.scope))
    await disableNativePush(deps(r, s.scope))
    s.calls.length = 0
    r.reqs.length = 0
    await refreshNativeOnOpen(deps(r, s.scope))
    expect(s.calls).toEqual([])
    expect(r.reqs.filter((q) => q.method === 'POST')).toHaveLength(0)
  })

  it('iOS says denied while the relay holds a token: one signed unregister, nothing else', async () => {
    const s = shell({ permission: 'denied' })
    const r = relay({ registered: true })
    await refreshNativeOnOpen(deps(r, s.scope))
    expect(r.reqs.filter((q) => q.method === 'POST').map((q) => q.body?.op)).toEqual(['unregister'])
    expect(s.calls).toEqual([])
  })
})
