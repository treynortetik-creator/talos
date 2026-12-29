// @vitest-environment jsdom
// A tapped notification for a named thread, in the real App with its real router and sign-in gate. While the relay is asked
// which thread it means, the app may move by itself (the session ends, the thread on screen is removed, a card is gone): that
// must not lose the tap. The owner going somewhere else, or tapping another notification, does end it.

import { t } from '@talos-app/testkit'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { scriptedSockets } from '../helpers/scripted-socket.ts'

vi.setConfig({ testTimeout: t(30_000) })

const REF = '/open/r_AAAAAAAAAAAAAAAA'
const wait = { timeout: t(10_000) }
/** What /api/me says: a session that ended must stay ended, or the sign-in page leaves by itself. */
let signedIn = true
const clients: { close(): void }[] = []
beforeEach(() => {
  signedIn = true
  vi.resetModules()
  window.matchMedia = ((q: string) => ({
    matches: false,
    media: q,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    onchange: null,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
  Element.prototype.scrollIntoView = () => {}
})
afterEach(async () => {
  cleanup()
  for (const c of clients.splice(0)) c.close()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  window.localStorage.clear()
})

/** The relay's answer to "what does this reference mean", given when the test says so. */
function heldRef() {
  let answer = (_: Response) => {}
  const held = new Promise<Response>((r) => {
    answer = r
  })
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (String(url).includes('/api/push/ref/')) return held
      return signedIn ? Response.json({ signed_in: true, device_pinned: true }) : unauthorized()
    }),
  )
  return (r: Response) => act(async () => answer(r))
}

/** What main.tsx does with a tap. */
async function tap(path: string) {
  const { openTappedPath } = await import('../../src/features/launch/pushRef.ts')
  await act(async () =>
    openTappedPath(path, (to) => {
      window.history.pushState(null, '', to)
      window.dispatchEvent(new PopStateEvent('popstate'))
    }),
  )
}
const here = () => window.location.pathname

/** The app signed in with the socket client: for what the sign-in gate does. */
async function signedInApp(path: string) {
  const relay = scriptedSockets({ threads: [{ id: 'general', name: 'General', kind: 'agent', order: 0 }] })
  window.history.replaceState(null, '', path)
  const { App } = await import('../../src/App.tsx')
  const { createSocketClient } = await import('../../src/lib/socketClient.ts')
  const { createMemoryStorage } = await import('../../src/lib/storage.ts')
  const { ensureDeviceKey } = await import('../../src/lib/deviceKey.ts')
  const storage = createMemoryStorage()
  await ensureDeviceKey(storage)
  const client = createSocketClient({
    storage,
    wsUrl: 'ws://scripted.invalid/ws',
    backoff: { baseMs: 20, maxMs: 40 },
    isOnline: () => true,
    WebSocketImpl: relay.Impl,
  })
  clients.push(client)
  render(<App client={client} storage={storage} />)
  await waitFor(() => expect(client.store.getState().connection).toBe('online'), wait)
  await waitFor(() => expect(document.querySelector('[data-boot-screen]')).toBeNull(), wait)
}
const from = () => (window.history.state as { usr?: { from?: string } } | null)?.usr?.from
const unauthorized = () => Response.json({ error: 'unauthorized', reason: 'expired' }, { status: 401 })

describe('the session ends while the relay is asked: signing in again leads to the tapped thread', () => {
  it('the thread was named a moment before: it is where signing in leads', async () => {
    const answer = heldRef()
    await signedInApp('/t/general')
    await tap(REF)
    const { useSession } = await import('../../src/features/auth/session.ts')
    await act(async () => {
      window.history.pushState(null, '', '/t/inbox') // the tap's own move, not drawn yet
      window.dispatchEvent(new PopStateEvent('popstate'))
      signedIn = false
      useSession.getState().setAnon()
    })
    await waitFor(() => expect(here()).toBe('/login'), wait)
    expect(from()).toBe('/t/inbox')
    await answer(unauthorized())
  })
})
