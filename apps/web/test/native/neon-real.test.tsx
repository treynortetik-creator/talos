// Review fixes for the notification row: a failed revoke stays on the row after Turn off, a refresh that was out during a tap
// never overwrites the tap's state, and a phone that rejects the key wipe is logged, never swallowed, never blocks sign-out.
import { createDeviceKey, signOwnerFrame } from '@talos-app/protocol'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearLocalData } from '../../src/features/auth/session.ts'
import { reportCaught } from '../../src/features/problems/controller.ts'
import { NativePushRow } from '../../src/features/pwa/NativePushRow.tsx'
import {
  disableNativePush,
  enableNativePush,
  refreshNativePush,
  resetNativePushForTests,
  setNativeText,
  useNativePush,
} from '../../src/features/pwa/nativePush.ts'
import { ClientProvider, type TalosClient } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { createHttp } from '../../src/lib/http.ts'
import { clearNativeGrant } from '../../src/lib/nativePush.ts'
import { createMemoryStorage as memoryStorage } from '../../src/lib/storage.ts'

vi.mock('../../src/features/problems/controller.ts', async (orig) => ({
  ...(await orig<typeof import('../../src/features/problems/controller.ts')>()),
  reportCaught: vi.fn(),
}))
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
)

const TOKEN = 'ab'.repeat(32)
const ENC = 'B'.padEnd(87, 'e')
const ACT = 'B'.padEnd(87, 'a')

beforeEach(() => {
  resetNativePushForTests()
  useNativePush.setState({ view: { kind: 'checking' }, busy: false, note: null, rich: null, pendingRevoke: false })
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.mocked(reportCaught).mockClear()
})

async function world(o: { clearRejects?: boolean | string } = {}) {
  const key = await createDeviceKey()
  let registered = true
  let grant = false
  let revokeOffline = false
  let gate: { path: string; p: Promise<void>; hit: () => void } | null = null
  const plugin = {
    getStatus: async () => ({ permission: 'granted' }),
    register: async () => ({ token: TOKEN, env: 'sandbox' }),
    unregister: async () => {},
    addListener: async () => ({ remove: () => {} }),
    nativeKeys: async () => ({ enc_pub: ENC, act_pub: ACT }),
    storeGrant: async () => {},
    clearGrant: async () => {
      if (o.clearRejects) throw new Error(o.clearRejects === true ? 'key wipe failed' : o.clearRejects)
    },
  }
  const fn = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const path = String(url)
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined
    if (path === '/api/push/apns' && method === 'GET') {
      const answer = { configured: true, registered }
      const g = gate?.path === path ? gate : null
      if (g) gate = null // one-shot: only the first read waits
      g?.hit()
      if (g) await g.p
      return Response.json(answer)
    }
    if (path === '/api/push/apns') {
      registered = body?.op === 'register'
      return new Response(null, { status: 204 })
    }
    if (path === '/api/push/grant' && method === 'GET') {
      const answer = grant ? { registered: true, exp: '2099-01-01T00:00:00.000Z' } : { registered: false }
      const g = gate?.path === path ? gate : null
      if (g) gate = null
      g?.hit()
      if (g) await g.p // the answer was read before the wait: a stale one
      return Response.json(answer)
    }
    if (path === '/api/push/grant') {
      if (revokeOffline) throw new TypeError('offline')
      grant = body?.type === 'native.grant'
      return new Response(null, { status: 204 })
    }
    return new Response(null, { status: 404 })
  })
  const client = {
    ...createFakeClient(),
    signOwnerFrame: (f: Record<string, unknown>) => signOwnerFrame({ ...f, device_id: key.deviceId }, key.privateKey),
  } as unknown as TalosClient
  const scope = {
    Capacitor: { isNativePlatform: () => true, getPlatform: () => 'ios', Plugins: { TalosPush: plugin } },
  }
  return {
    deps: { client, http: createHttp(fn as unknown as typeof fetch), scope },
    scope,
    setOffline: (v: boolean) => {
      revokeOffline = v
    },
    hold: (path: string) => {
      let release = () => {}
      let hit = () => {}
      const reached = new Promise<void>((r) => {
        hit = r
      })
      gate = {
        path,
        hit,
        p: new Promise<void>((r) => {
          release = r
        }),
      }
      return { release, reached }
    },
  }
}

describe('a failed revoke stays on the row after Turn off', () => {
  it('pendingRevoke is still true once the refresh after Turn off has run, and the row can show it', async () => {
    const w = await world()
    localStorage.setItem('talos.nativePush.choice', 'on')
    w.setOffline(true)
    await disableNativePush(w.deps)
    expect(useNativePush.getState().view.kind).toBe('off')
    expect(useNativePush.getState().pendingRevoke).toBe(true)
  })
})

describe('the row shows the pending revoke when the view is off', () => {
  it('after a failed revoke on Turn off, the pending line is on screen', async () => {
    const w = await world()
    localStorage.setItem('talos.nativePush.choice', 'on')
    w.setOffline(true)
    await disableNativePush(w.deps)
    render(
      <ClientProvider client={w.deps.client}>
        <NativePushRow http={w.deps.http} scope={w.scope} />
      </ClientProvider>,
    )
    expect(await screen.findByTestId('native-push-pending')).toBeTruthy()
    expect(useNativePush.getState().view.kind).toBe('off')
  })
})

describe('a background refresh does not overwrite a tap', () => {
  it('Turn off finishes while an older refresh waits on the relay: the late answer does not bring the row back to on', async () => {
    const w = await world()
    localStorage.setItem('talos.nativePush.choice', 'on')
    const { release, reached } = w.hold('/api/push/apns')
    const late = refreshNativePush(w.deps) // read "registered" and is now waiting
    await reached
    await disableNativePush(w.deps)
    expect(useNativePush.getState().view.kind).toBe('off')
    release()
    await late
    expect(useNativePush.getState().view.kind).toBe('off')
    expect(useNativePush.getState().note).toBe('Notifications are off.')
  })

  it('Turn off keeps its result when a background refresh starts during the tap', async () => {
    const w = await world()
    localStorage.setItem('talos.nativePush.choice', 'on')
    await refreshNativePush(w.deps)
    let release = () => {}
    const answer = new Promise<void>((resolve) => {
      release = resolve
    })
    const http = createHttp(async () => {
      await answer
      return Response.json({ configured: true, registered: true })
    })

    const turnOff = disableNativePush(w.deps)
    expect(useNativePush.getState().busy).toBe(true)
    const late = refreshNativePush({ ...w.deps, http })
    await turnOff
    release()
    await late

    expect(useNativePush.getState().view.kind).toBe('off')
    expect(useNativePush.getState().note).toBe('Notifications are off.')
  })

  it('a sign-out while an older refresh waits: the late answer writes nothing', async () => {
    const w = await world()
    localStorage.setItem('talos.nativePush.choice', 'on')
    const { release, reached } = w.hold('/api/push/apns')
    const late = refreshNativePush(w.deps)
    await reached
    await clearLocalData(memoryStorage()) // bumps the sign-out generation, not the tap epoch
    useNativePush.setState({ view: { kind: 'hidden' } })
    release()
    await late
    expect(useNativePush.getState().view.kind).toBe('hidden')
  })

  it('Show message text finishes while an older refresh waits on the grant read: the late answer does not turn text back off', async () => {
    const w = await world()
    await enableNativePush(w.deps)
    await setNativeText(w.deps, false) // on, fixed phrase, the relay holds no grant
    expect(useNativePush.getState().view.kind).toBe('on')
    const { release, reached } = w.hold('/api/push/grant')
    const late = refreshNativePush(w.deps) // read "no grant" and is now waiting
    await reached
    await setNativeText(w.deps, true)
    expect(useNativePush.getState().rich).toBe(true)
    release()
    await late
    expect(useNativePush.getState().rich).toBe(true)
  })
})

describe('a phone that rejects the key wipe', () => {
  it('is logged and reported by clearNativeGrant, which returns false and does not throw', async () => {
    const w = await world({ clearRejects: true })
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await clearNativeGrant(w.scope)).toBe(false)
    expect(err).toHaveBeenCalledTimes(1)
    expect(reportCaught).toHaveBeenCalledTimes(1)
  })

  it.each(['no relay', 'not allowed from this page'])(
    '"%s" is an expected state: still false, never reported',
    async (m) => {
      const w = await world({ clearRejects: m })
      vi.spyOn(console, 'error').mockImplementation(() => {})
      expect(await clearNativeGrant(w.scope)).toBe(false)
      expect(reportCaught).not.toHaveBeenCalled()
    },
  )

  it('Turn off still finishes and says so in the log', async () => {
    const w = await world({ clearRejects: true })
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    localStorage.setItem('talos.nativePush.choice', 'on')
    await enableNativePush(w.deps)
    await disableNativePush(w.deps)
    expect(useNativePush.getState().view.kind).toBe('off')
    expect(useNativePush.getState().busy).toBe(false)
    expect(err).toHaveBeenCalled()
  })

  it('sign-out is not blocked by it, and the failure is logged', async () => {
    const w = await world({ clearRejects: true })
    const g = globalThis as unknown as { Capacitor?: unknown }
    const before = g.Capacitor
    g.Capacitor = w.scope.Capacitor
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await clearLocalData(memoryStorage())
      await vi.waitFor(() => expect(err).toHaveBeenCalled())
    } finally {
      g.Capacitor = before
    }
  })
})
