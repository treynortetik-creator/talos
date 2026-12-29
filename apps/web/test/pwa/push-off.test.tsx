// Audit D51: the web push row can be turned off, and it stays off across opens.
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enablePush, isPushOff, resubscribeOnOpen, usePushState } from '../../src/features/pwa/push.ts'
import { NotificationsSection } from '../../src/features/settings/sections.tsx'
import { type Platform, setPlatform, webPlatform } from '../../src/lib/platform.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

const SUB = { endpoint: 'https://push.example.com/abc', keys: { p256dh: 'p', auth: 'a' } }
const calls: string[] = []
let fetches: Array<{ method: string; url: string; body: unknown }> = []

function platform(): Platform {
  return {
    ...webPlatform,
    push: {
      permission: () => 'granted',
      subscribe: async () => {
        calls.push('subscribe')
        return SUB
      },
      unsubscribe: async () => void calls.push('unsubscribe'),
      resubscribe: async () => {
        calls.push('resubscribe')
        return SUB
      },
    },
  }
}

beforeEach(() => {
  calls.length = 0
  fetches = []
  localStorage.clear()
  vi.stubEnv('VITE_VAPID_PUBLIC_KEY', 'k')
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    fetches.push({ method: init?.method ?? 'GET', url, body: init?.body ? JSON.parse(String(init.body)) : undefined })
    return new Response(null, { status: 204 })
  })
  setPlatform(platform())
  usePushState.setState({ permission: 'granted', off: false, refreshFailed: false, busy: false, message: null })
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  setPlatform(webPlatform)
})

describe('web push Turn off', () => {
  it('stays off at the next open: no resubscribe while permission is still granted', async () => {
    renderWith(<NotificationsSection readOnly={false} />, setup())
    await userEvent.click(screen.getByRole('button', { name: 'Turn off' }))
    await waitFor(() => expect(isPushOff()).toBe(true))
    expect(calls).toContain('unsubscribe')
    expect(fetches).toContainEqual(expect.objectContaining({ method: 'DELETE', body: { endpoint: SUB.endpoint } }))
    calls.length = 0
    fetches = []
    await resubscribeOnOpen()
    expect(calls).not.toContain('resubscribe')
    expect(fetches.filter((f) => f.method === 'POST')).toEqual([])
    expect(usePushState.getState().off).toBe(true)
  })

  it('a relay that does not confirm is said out loud, and the device still stays off', async () => {
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 500 }))
    renderWith(<NotificationsSection readOnly={false} />, setup())
    await userEvent.click(screen.getByRole('button', { name: 'Turn off' }))
    expect(await screen.findByText(/server hasn't confirmed/)).toBeTruthy()
    expect(isPushOff()).toBe(true)
    expect(screen.queryByText(/Try again/)).toBeNull() // no control sits behind it, so it must not promise one
  })

  it('a browser that will not unsubscribe is not reported as off, and Turn off stays on screen', async () => {
    setPlatform({
      ...platform(),
      push: {
        ...platform().push,
        unsubscribe: async () => {
          throw new Error('nope')
        },
      },
    })
    renderWith(<NotificationsSection readOnly={false} />, setup())
    await userEvent.click(screen.getByRole('button', { name: 'Turn off' }))
    expect(await screen.findByText(/Couldn't turn notifications off/)).toBeTruthy()
    expect(isPushOff()).toBe(false)
    expect(screen.getByTestId('push-status').textContent).toBe('On')
    expect(screen.getByRole('button', { name: 'Turn off' })).toBeTruthy() // the retry control is still there
    expect(fetches.filter((f) => f.method === 'DELETE')).toEqual([])
  })
})

// 'full' refuses only new values; 'blocked' refuses every call, reads included.
describe.each(['full', 'blocked'] as const)('browser storage that is %s', (kind) => {
  beforeEach(() => {
    const refuse = () => {
      throw new DOMException('refused', kind === 'full' ? 'QuotaExceededError' : 'SecurityError')
    }
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(refuse)
    if (kind === 'full') return
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(refuse)
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(refuse)
  })
  afterEach(async () => {
    vi.stubGlobal('fetch', async () => new Response(null, { status: 204 }))
    await enablePush() // a Turn on that works ends the switch-off, so it cannot reach the next test
    vi.restoreAllMocks()
  })

  it('a failed Turn on reads Off in Settings, stays Off when the app is reopened, and a retry turns it on', async () => {
    const working = globalThis.fetch
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 503 }))
    await enablePush()
    renderWith(<NotificationsSection readOnly={false} />, setup())
    expect(screen.getByTestId('push-status').textContent).toBe('Off')
    calls.length = 0
    await resubscribeOnOpen()
    expect(calls).toEqual([])
    expect(screen.getByTestId('push-status').textContent).toBe('Off')
    vi.stubGlobal('fetch', working)
    await userEvent.click(screen.getByRole('button', { name: 'Turn on notifications' }))
    await waitFor(() => expect(screen.getByTestId('push-status').textContent).toBe('On'))
    expect(isPushOff()).toBe(false)
  })
})

describe('push refresh against Turn off from elsewhere', () => {
  // R2-2: another tab turns push off while this refresh's POST is out.
  it('a flag set while the refresh POST is held: the refresh unsubscribes and deletes the endpoint it just posted', async () => {
    const posted = Promise.withResolvers<void>()
    const answer = Promise.withResolvers<Response>()
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      fetches.push({ method: init.method ?? 'GET', url, body: init.body ? JSON.parse(String(init.body)) : undefined })
      if (init.method !== 'POST') return Promise.resolve(new Response(null, { status: 204 }))
      posted.resolve()
      return answer.promise
    })
    const opening = resubscribeOnOpen()
    await posted.promise
    localStorage.setItem('talos.push.off', '1') // another tab: Turn off
    answer.resolve(new Response(null, { status: 204 }))
    await opening
    expect(calls).toContain('unsubscribe')
    const deletes = fetches.filter((f) => f.method === 'DELETE')
    expect(deletes).toHaveLength(1)
    expect(deletes[0]?.body).toEqual({ endpoint: SUB.endpoint })
  })
})
