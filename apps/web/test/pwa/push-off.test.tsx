// Audit D51: the web push row can be turned off, and it stays off across opens.
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  disablePush,
  enablePush,
  isPushOff,
  PUSH_POST_CAP_MS,
  resubscribeOnOpen,
  usePushState,
} from '../../src/features/pwa/push.ts'
import { NotificationsSection } from '../../src/features/settings/sections.tsx'
import { getPlatform, type Platform, setPlatform, webPlatform } from '../../src/lib/platform.ts'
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
  it('unsubscribes the browser, deletes the endpoint at the relay, and reads Off', async () => {
    renderWith(<NotificationsSection readOnly={false} />, setup())
    expect(screen.getByTestId('push-status').textContent).toBe('On')
    await userEvent.click(screen.getByRole('button', { name: 'Turn off' }))
    await waitFor(() => expect(screen.getByTestId('push-status').textContent).toBe('Off'))
    expect(calls).toContain('unsubscribe')
    expect(fetches.find((f) => f.method === 'DELETE')).toMatchObject({
      url: '/api/push/subscribe',
      body: { endpoint: SUB.endpoint },
    })
    expect(screen.getByRole('button', { name: 'Turn on notifications' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Send a test notification' })).toBeNull()
  })

  it('stays off at the next open: no resubscribe while permission is still granted', async () => {
    renderWith(<NotificationsSection readOnly={false} />, setup())
    await userEvent.click(screen.getByRole('button', { name: 'Turn off' }))
    await waitFor(() => expect(isPushOff()).toBe(true))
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

  it('Turn on clears the flag and subscribes again', async () => {
    localStorage.setItem('talos.push.off', '1')
    usePushState.getState().refresh()
    renderWith(<NotificationsSection readOnly={false} />, setup())
    expect(screen.getByTestId('push-status').textContent).toBe('Off')
    await userEvent.click(screen.getByRole('button', { name: 'Turn on notifications' }))
    await waitFor(() => expect(screen.getByTestId('push-status').textContent).toBe('On'))
    expect(isPushOff()).toBe(false)
    expect(fetches.find((f) => f.method === 'POST')).toMatchObject({ url: '/api/push/subscribe', body: SUB })
  })

  it.each([
    ['a device that was switched off', true],
    ['a fresh browser that just granted permission', false],
  ])('a relay that refuses the subscription never reads On: %s', async (_name, wasOff) => {
    if (wasOff) localStorage.setItem('talos.push.off', '1')
    else {
      let granted = false // the prompt is answered by the subscribe call
      setPlatform({
        ...platform(),
        push: {
          ...platform().push,
          permission: () => (granted ? 'granted' : 'default'),
          subscribe: async () => {
            granted = true
            return SUB
          },
        },
      })
    }
    usePushState.getState().refresh()
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 503 }))
    renderWith(<NotificationsSection readOnly={false} />, setup())
    await userEvent.click(screen.getByRole('button', { name: 'Turn on notifications' }))
    expect(await screen.findByText(/Couldn't turn notifications on/)).toBeTruthy()
    expect(screen.getByTestId('push-status').textContent).toBe('Off')
    expect(isPushOff()).toBe(true)
    expect(screen.getByRole('button', { name: 'Turn on notifications' })).toBeTruthy()
  })

  it('a subscribe that throws after permission was granted stays Off, also after the next open', async () => {
    let granted = false
    setPlatform({
      ...platform(),
      push: {
        ...platform().push,
        permission: () => (granted ? 'granted' : 'default'),
        subscribe: async () => {
          granted = true // the prompt was answered, then the browser's subscription failed
          throw new Error('push service unavailable')
        },
      },
    })
    usePushState.getState().refresh()
    renderWith(<NotificationsSection readOnly={false} />, setup())
    await userEvent.click(screen.getByRole('button', { name: 'Turn on notifications' }))
    expect(await screen.findByText(/Couldn't turn notifications on/)).toBeTruthy()
    expect(screen.getByTestId('push-status').textContent).toBe('Off')
    calls.length = 0
    await resubscribeOnOpen() // the next open must not quietly subscribe and read On
    expect(calls).not.toContain('resubscribe')
    expect(screen.getByTestId('push-status').textContent).toBe('Off')
    expect(isPushOff()).toBe(true)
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

it('keeps Home Screen push off when the opening key lookup completes late', async () => {
  vi.stubEnv('VITE_VAPID_PUBLIC_KEY', '')
  const firstKey = Promise.withResolvers<Response>()
  let reads = 0
  let endpoint: typeof SUB | null = SUB
  let registered = true
  const subscription = {
    toJSON: () => SUB,
    unsubscribe: async () => {
      endpoint = null
      return true
    },
  }
  vi.stubGlobal('Notification', { permission: 'granted' })
  vi.stubGlobal('PushManager', class {})
  vi.stubGlobal('navigator', {
    serviceWorker: {
      ready: Promise.resolve({
        pushManager: {
          getSubscription: async () => endpoint && subscription,
          subscribe: async () => {
            endpoint = SUB
            return subscription
          },
        },
      }),
    },
  })
  setPlatform(webPlatform)
  const key = () => Response.json({ vapid_public_key: 'aw' })
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url === '/api/me') return ++reads === 1 ? firstKey.promise : key()
    registered = init.method === 'POST'
    return new Response(null, { status: 204 })
  })
  const opening = resubscribeOnOpen()
  await disablePush()
  expect([endpoint, registered, isPushOff()]).toEqual([null, false, true])
  firstKey.resolve(key())
  await opening
  expect([endpoint, registered, isPushOff()]).toEqual([null, false, true])
})

it.each(['browser subscription', 'relay POST'])('finishes Turn off after an in-flight %s', async (stage) => {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const unsubscribed = Promise.withResolvers<void>()
  let endpoint: typeof SUB | null = null
  let registered = false
  const pause = async (at: string) => {
    if (stage !== at) return
    started.resolve()
    await release.promise
  }
  const push = platform().push
  setPlatform({
    ...webPlatform,
    push: {
      ...push,
      resubscribe: async () => {
        if (calls.length === 0) {
          calls.push('resubscribe')
          await pause('browser subscription')
        }
        endpoint = SUB
        return endpoint
      },
      unsubscribe: async () => {
        endpoint = null
        unsubscribed.resolve()
      },
    },
  })
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    if (init.method === 'POST') await pause('relay POST')
    registered = init.method === 'POST'
    return new Response(null, { status: 204 })
  })

  const opening = resubscribeOnOpen()
  await started.promise
  const turningOff = disablePush()
  await unsubscribed.promise // Turn off has dropped the browser subscription while the opening request is still held.
  release.resolve()
  await Promise.all([opening, turningOff])
  expect([endpoint, registered, isPushOff()]).toEqual([null, false, true])
})

// A refresh held at the browser, with a platform that tracks one subscription the way a browser does.
function heldRefresh(opts: { failUnsubscribe?: boolean } = {}) {
  const held = Promise.withResolvers<void>()
  const reached = Promise.withResolvers<void>()
  let subscribed = true
  let first = true
  const unsubscribes: string[] = []
  setPlatform({
    ...webPlatform,
    push: {
      ...platform().push,
      subscribe: async () => {
        subscribed = true
        return SUB
      },
      resubscribe: async () => {
        if (first) {
          first = false
          reached.resolve()
          await held.promise
        }
        subscribed = true
        return SUB
      },
      unsubscribe: async () => {
        if (opts.failUnsubscribe) throw new Error('nope')
        subscribed = false
        unsubscribes.push('unsubscribe')
      },
    },
  })
  return { held, reached, unsubscribes, isSubscribed: () => subscribed }
}

describe('push refresh against Turn off from elsewhere', () => {
  it('a refresh that finishes after another tab turned push off sends no POST and drops its subscription', async () => {
    const h = heldRefresh()
    const opening = resubscribeOnOpen()
    await h.reached.promise
    localStorage.setItem('talos.push.off', '1') // tab A: unsubscribed, deleted, flagged
    h.held.resolve()
    await opening
    expect(fetches.filter((f) => f.method === 'POST')).toEqual([])
    expect(h.unsubscribes).toEqual(['unsubscribe'])
    expect(h.isSubscribed()).toBe(false)
  })

  it('Turn off does not wait for a relay POST that never answers, and still deletes the endpoint', async () => {
    vi.useFakeTimers()
    try {
      const posted = Promise.withResolvers<void>()
      vi.stubGlobal('fetch', (_url: string, init: RequestInit) => {
        fetches.push({ method: init.method ?? 'GET', url: _url, body: undefined })
        if (init.method === 'POST') {
          posted.resolve()
          return new Promise<Response>(() => {}) // never answers, ignores the abort too
        }
        return Promise.resolve(new Response(null, { status: 204 }))
      })
      const opening = resubscribeOnOpen()
      await posted.promise
      const turningOff = disablePush()
      await vi.advanceTimersByTimeAsync(0)
      expect(calls).toContain('unsubscribe') // the browser subscription goes at once
      expect(isPushOff()).toBe(true)
      await vi.advanceTimersByTimeAsync(PUSH_POST_CAP_MS)
      expect(usePushState.getState().busy).toBe(false)
      expect(fetches.filter((f) => f.method === 'DELETE')).toHaveLength(1)
      await Promise.all([opening, turningOff])
    } finally {
      vi.useRealTimers()
    }
  })

  // R2-1: the browser subscription is shared by every tab, so a held refresh must not drop a subscription a Turn on made.
  it('a refresh released while Turn on is in flight leaves the new subscription and posts nothing itself', async () => {
    vi.useFakeTimers()
    try {
      const h = heldRefresh()
      const opening = resubscribeOnOpen()
      await h.reached.promise
      const turningOff = disablePush()
      await vi.advanceTimersByTimeAsync(PUSH_POST_CAP_MS) // Turn off gives up on the held refresh and sets the flag
      await turningOff
      expect(isPushOff()).toBe(true)
      const unsubscribesBefore = h.unsubscribes.length
      const posted = Promise.withResolvers<void>()
      const answer = Promise.withResolvers<Response>()
      vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
        fetches.push({ method: init.method ?? 'GET', url, body: undefined })
        if (init.method !== 'POST') return Promise.resolve(new Response(null, { status: 204 }))
        posted.resolve()
        return answer.promise
      })
      const turningOn = enablePush()
      await posted.promise // Turn on has subscribed; its POST is in flight and the flag is still set
      h.held.resolve()
      await opening
      answer.resolve(new Response(null, { status: 204 }))
      await turningOn
      expect(h.unsubscribes.length).toBe(unsubscribesBefore)
      expect(h.isSubscribed()).toBe(true)
      expect(isPushOff()).toBe(false)
      expect(fetches.filter((f) => f.method === 'POST')).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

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

it('does not show On when opening Settings fails to obtain a browser subscription', async () => {
  const getSubscription = vi.fn(async () => null)
  const subscribe = vi
    .fn(async () => ({ toJSON: () => SUB }))
    .mockRejectedValueOnce(new Error('Push service unavailable'))
  const requestPermission = vi.fn()
  vi.stubGlobal('Notification', { permission: 'granted', requestPermission })
  vi.stubGlobal('PushManager', class {})
  vi.stubGlobal('navigator', {
    serviceWorker: {
      ready: Promise.resolve({
        pushManager: { getSubscription, subscribe },
      }),
    },
  })
  vi.stubEnv('VITE_VAPID_PUBLIC_KEY', 'aw')
  setPlatform(webPlatform)
  renderWith(<NotificationsSection readOnly={false} />, setup())
  await waitFor(() => expect(subscribe).toHaveBeenCalledTimes(1))
  expect(fetches.filter((f) => f.url === '/api/push/subscribe')).toHaveLength(0)
  await waitFor(() => expect(screen.getByTestId('push-status').textContent).not.toBe('On'))
  await userEvent.click(screen.getByRole('button', { name: 'Retry notifications' }))
  await waitFor(() => expect(screen.getByTestId('push-status').textContent).toBe('On'))
  expect(subscribe).toHaveBeenCalledTimes(2)
  expect(requestPermission).not.toHaveBeenCalled()
  expect(fetches.filter((f) => f.url === '/api/push/subscribe')).toHaveLength(1)
})

it('offers a retry after the relay refuses the opening registration', async () => {
  const original = globalThis.fetch
  vi.stubGlobal('fetch', vi.fn(original).mockResolvedValueOnce(new Response('{}', { status: 503 })))
  renderWith(<NotificationsSection readOnly={false} />, setup())
  await waitFor(() => expect(screen.getByTestId('push-status').textContent).toBe('Unavailable'))
  expect(screen.queryByRole('button', { name: 'Send a test notification' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Turn off' })).toBeTruthy()
  await userEvent.click(screen.getByRole('button', { name: 'Retry notifications' }))
  await waitFor(() => expect(screen.getByTestId('push-status').textContent).toBe('On'))
})

// A second tab for real: its own copy of push.ts (so its own in-memory counters), sharing only what tabs share, which is
// localStorage, the browser subscription (the platform) and the relay (fetch).
async function openOtherTab() {
  vi.resetModules()
  const push = await import('../../src/features/pwa/push.ts')
  const lib = await import('../../src/lib/platform.ts')
  expect(push.enablePush).not.toBe(enablePush)
  lib.setPlatform(getPlatform())
  return push
}

// A relay whose POSTs wait for the test, in the order they arrive. DELETEs answer at once.
function heldPosts() {
  const posts = [0, 1].map(() => ({
    arrived: Promise.withResolvers<void>(),
    answer: Promise.withResolvers<Response>(),
  }))
  let next = 0
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    fetches.push({ method: init.method ?? 'GET', url, body: init.body ? JSON.parse(String(init.body)) : undefined })
    if (init.method !== 'POST') return new Response(null, { status: 204 })
    const post = posts[next++]
    if (!post) throw new Error('unexpected extra POST')
    post.arrived.resolve()
    return post.answer.promise
  })
  const accept = (i: number) => posts[i]?.answer.resolve(new Response(null, { status: 204 }))
  return { arrived: (i: number) => posts[i]?.arrived.promise, accept }
}

const sent = (method: string) => fetches.filter((f) => f.method === method)

// #730: removing either half of the turn-on stamp, or the stamp check on the takeback after the POST, fails a test here.
describe('a real Turn on while an earlier refresh is still out', () => {
  it.each([
    ['is still waiting on the relay', false],
    ['has finished', true],
  ])('refresh POST held, other tab turned push off and its Turn on %s: nothing is taken back', async (_name, done) => {
    const h = heldRefresh()
    const relay = heldPosts()
    const tab = await openOtherTab()
    h.held.resolve() // this refresh is held at the relay, not at the browser
    const opening = resubscribeOnOpen()
    await relay.arrived(0)
    await tab.disablePush()
    expect(isPushOff()).toBe(true)
    expect([h.unsubscribes.length, sent('DELETE').length]).toEqual([1, 1]) // the other tab's own Turn off
    const turningOn = tab.enablePush()
    await relay.arrived(1)
    if (done) {
      relay.accept(1)
      await turningOn
    }
    expect(isPushOff()).toBe(!done)
    relay.accept(0)
    await opening
    expect([h.unsubscribes.length, sent('DELETE').length]).toEqual([1, 1]) // the refresh added neither
    relay.accept(1)
    await turningOn
    expect(h.isSubscribed()).toBe(true)
    expect(isPushOff()).toBe(false)
  })
})
