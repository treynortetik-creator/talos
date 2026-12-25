import { checkActCert, createDeviceKey, signOwnerFrame } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ensureActDevice } from '../../src/features/pwa/nativeActDevice.ts'
import type { TalosClient } from '../../src/lib/client.ts'
import { createHttp } from '../../src/lib/http.ts'
import { cardSend, makeCard } from '../cards/helpers.tsx'

// Second round of push regression tests, web side. Each test pins a bug that was found and fixed, unless its name says
// "control". These mount the real
// App and its real routes, because arm.test.tsx mounts CardDeepLink on a private route and production never reaches that.
describe('i5 review 2', () => {
  async function open(url: string, card: ReturnType<typeof makeCard>, arm = false) {
    window.history.pushState({}, '', url)
    const { App } = await import('../../src/App.tsx')
    const { createFakeClient } = await import('../../src/lib/fakeClient.ts')
    const { createMemoryStorage } = await import('../../src/lib/storage.ts')
    const client = createFakeClient()
    client.store.setState((s) => ({ ...s, cards: [card] }))
    const resolve = vi.spyOn(client, 'resolveCard')
    const { armCard, resetArmForTests } = await import('../../src/features/cards/arm.tsx')
    resetArmForTests()
    if (arm) armCard(card.id)
    render(<App client={client} storage={createMemoryStorage()} />)
    // The card is on screen first, so a failure below is about arming, not about this harness.
    const button = await cardSend()
    return { button, resolve }
  }

  describe('I5-R1 the Approve button through the real routes (IOS-SPEC 6.4)', () => {
    beforeEach(() => {
      vi.stubEnv('VITE_FAKE', '1')
      window.matchMedia = ((query: string) => ({
        matches: false,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        onchange: null,
        dispatchEvent: () => false,
      })) as unknown as typeof window.matchMedia
      Element.prototype.scrollIntoView = () => {} // jsdom has none; Timeline scrolls to the highlighted card
    })
    afterEach(() => {
      cleanup()
      vi.unstubAllEnvs()
    })

    it('R1 Approve on a live high-risk card focuses its button and sends nothing (no passkey: the tap in the app approves)', async () => {
      const card = makeCard({ risk: 'high' })
      const { button, resolve } = await open(`/card/${card.id}`, card, true)
      await waitFor(() => expect(document.activeElement).toBe(button))
      await new Promise((r) => setTimeout(r, 600))
      expect(resolve).not.toHaveBeenCalled()
    })

    it('R1 Approve on any other card focuses its button and sends nothing', async () => {
      const card = makeCard({ risk: 'low' })
      const { button, resolve } = await open(`/card/${card.id}`, card, true)
      await waitFor(() => expect(document.activeElement).toBe(button))
      expect(resolve).not.toHaveBeenCalled()
    })

    it('R1 a URL carrying ?arm=primary starts nothing (a link in agent text cannot arm a card)', async () => {
      const card = makeCard({ risk: 'high' })
      const { button, resolve } = await open(`/card/${card.id}?arm=primary`, card)
      await new Promise((r) => setTimeout(r, 600))
      expect(document.activeElement).not.toBe(button)
      expect(resolve).not.toHaveBeenCalled()
    })
  })
})

// Third round of push regression tests, web side. Each test pins a bug that was found and fixed, unless its name says
// "control". The real App, routes
// and Gate. i5-review-2 seeds the card before mount, so it never meets the case that matters most: a push fires because the
// app is not open, so the card is NOT on the phone yet when the tap lands.
describe('i5 review 3', () => {
  vi.setConfig({ testTimeout: t(30_000) })

  const long = { timeout: 10_000 }
  const settle = (ms = 100) => act(() => new Promise<void>((r) => setTimeout(r, ms)))

  beforeEach(() => {
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      onchange: null,
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia
    Element.prototype.scrollIntoView = () => {} // jsdom has none; Timeline scrolls to the highlighted card
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    window.localStorage.clear()
  })

  type Card = ReturnType<typeof makeCard>

  /** A decided card stays in the saved snapshot (socketClient `pickSnapshot`, and `ready` keeps every non-pending card). */
  const decided = () => makeCard({ state: 'resolved' })

  /** The app as socketClient.ts:1178 leaves it after a restart: the saved snapshot on screen, the socket not ready yet. */
  async function coldStart(url: string, snapshot: Card[], arm?: string) {
    vi.stubEnv('VITE_FAKE', '1')
    window.history.pushState({}, '', url)
    const { App } = await import('../../src/App.tsx')
    const { createFakeClient } = await import('../../src/lib/fakeClient.ts')
    const { createMemoryStorage } = await import('../../src/lib/storage.ts')
    const client = createFakeClient()
    client.store.setState((s) => ({ ...s, cards: snapshot, connection: 'connecting' }))
    const resolve = vi.spyOn(client, 'resolveCard')
    // Since the decision to keep the arm out of URLs, the native shell arms the card in memory (onNativePushAction).
    const { armCard, resetArmForTests } = await import('../../src/features/cards/arm.tsx')
    resetArmForTests()
    if (arm) armCard(arm)
    render(<App client={client} storage={createMemoryStorage()} />)
    /** `ready` lands: the connection state first, then the cards, as socketClient.ts:859-860 does it. */
    const ready = (cards: Card[]) =>
      act(async () => {
        client.store.setState((s) => ({ ...s, connection: 'online' }))
        client.store.setState((s) => ({ ...s, cards }))
      })
    return { ready, resolve }
  }

  describe('I5-R14 a tap on a card the phone has not received yet', () => {
    it('R14 Open waits for the connection and opens the card, with an older card in the snapshot', async () => {
      const older = decided()
      const fresh = makeCard()
      const { ready } = await coldStart(`/card/${fresh.id}`, [older])
      await settle()
      expect(window.location.pathname).toBe(`/card/${fresh.id}`)
      await ready([older, fresh])
      await cardSend(long)
      expect(window.location.pathname).toBe(`/card/${fresh.id}`)
    })

    it('control: Approve on a card that arrives late focuses its button and sends nothing', async () => {
      const older = decided()
      const fresh = makeCard({ risk: 'high' })
      const { ready, resolve } = await coldStart(`/card/${fresh.id}`, [older], fresh.id)
      await settle()
      await ready([older, fresh])
      const button = await cardSend(long)
      await waitFor(() => expect(document.activeElement).toBe(button), long)
      await settle(600)
      expect(resolve).not.toHaveBeenCalled()
    })
  })

  describe('I5-R15 Approve on a card that never arrives', () => {
    it('R15 the card was decided elsewhere: the owner lands on the start page, not a blank page', async () => {
      const older = decided()
      const gone = makeCard({ risk: 'high' })
      const { ready, resolve } = await coldStart(`/card/${gone.id}`, [older], gone.id)
      await settle()
      await ready([older])
      await waitFor(() => expect(window.location.pathname).toBe('/t/general'), long)
      expect(window.location.search).toBe('')
      await waitFor(() => expect(document.querySelector('main')?.childElementCount).toBeGreaterThan(0), long)
      await settle(600)
      expect(resolve).not.toHaveBeenCalled()
    })
  })
})

// Fourth pass on PR #92 (WP-I5), web side: a stale 'online' after a warm resume, the native badge on resume, and the
// Settings note that outlives its row state.
describe('i5 review 4', () => {
  vi.setConfig({ testTimeout: t(30_000) })
  const long = { timeout: 10_000 }
  const settle = (ms = 100) => act(() => new Promise<void>((r) => setTimeout(r, ms)))

  beforeEach(() => {
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      onchange: null,
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia
    Element.prototype.scrollIntoView = () => {}
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    window.localStorage.clear()
  })

  describe('a warm resume: the connection still reads online, but no ready has landed since the tap', () => {
    async function warm(url: string) {
      vi.stubEnv('VITE_FAKE', '1')
      window.history.pushState({}, '', url)
      const { App } = await import('../../src/App.tsx')
      const { createFakeClient } = await import('../../src/lib/fakeClient.ts')
      const { createMemoryStorage } = await import('../../src/lib/storage.ts')
      const client = createFakeClient()
      client.store.setState((s) => ({ ...s, connection: 'online', readySeq: 3 }))
      render(<App client={client} storage={createMemoryStorage()} />)
      return client
    }

    it('the card arrives with the next ready: the owner is not sent home first', async () => {
      const fresh = makeCard()
      const client = await warm(`/card/${fresh.id}`)
      await settle(600)
      expect(window.location.pathname).toBe(`/card/${fresh.id}`)
      await act(async () => {
        client.store.setState((s) => ({ ...s, readySeq: 4, cards: [fresh] }))
      })
      await cardSend(long)
      expect(window.location.pathname).toBe(`/card/${fresh.id}`)
    })

    it('a warm tap from one card to another starts the wait again for the new card', async () => {
      const first = makeCard()
      const next = makeCard()
      const client = await warm(`/card/${first.id}`)
      await act(async () => {
        client.store.setState((s) => ({ ...s, readySeq: 4, cards: [first] }))
      })
      await cardSend(long)
      await act(async () => {
        window.history.pushState({}, '', `/card/${next.id}`)
        window.dispatchEvent(new PopStateEvent('popstate'))
      })
      await settle(600)
      expect(window.location.pathname).toBe(`/card/${next.id}`)
    })

    it('retains the tapped card until a slow foreground reconnection delivers it', async () => {
      const fresh = makeCard()
      const client = await warm(`/card/${fresh.id}`)
      vi.useFakeTimers()
      try {
        // Remount the route so its grace timer is on the fake clock.
        const next = makeCard()
        await act(async () => {
          window.history.pushState({}, '', `/card/${next.id}`)
          window.dispatchEvent(new PopStateEvent('popstate'))
        })
        const { WAKE_PROBE_MS } = await import('../../src/lib/socket-constants.ts')
        await act(async () => {
          // timing-ok: the product's wake-probe deadline is the behaviour under test
          await vi.advanceTimersByTimeAsync(WAKE_PROBE_MS)
        })
        await act(async () => {
          client.store.setState({ readySeq: 4, cards: [next] })
        })
        expect(window.location.pathname).toBe(`/card/${next.id}`)
      } finally {
        vi.useRealTimers()
      }
    })

    it('a card that is really gone sends the owner to the start page once the wait is up', async () => {
      const { GONE_GRACE_MS } = await import('../../src/lib/socket-constants.ts')
      const real = globalThis.setTimeout
      const spy = vi
        .spyOn(globalThis, 'setTimeout')
        .mockImplementation(((fn: () => void, ms?: number, ...a: unknown[]) =>
          real(fn, ms === GONE_GRACE_MS ? 700 : ms, ...a)) as typeof setTimeout)
      try {
        await warm(`/card/${makeCard().id}`)
        await waitFor(() => expect(window.location.pathname).toBe('/t/general'))
      } finally {
        spy.mockRestore()
      }
    })
  })

  describe('the icon badge after a suspended reopen', () => {
    it('sends the count again when the app returns to the front', async () => {
      const { startNativeBadge } = await import('../../src/features/native/badge.ts')
      const { createFakeClient } = await import('../../src/lib/fakeClient.ts')
      const calls: number[] = []
      const scope = {
        Capacitor: {
          isNativePlatform: () => true,
          getPlatform: () => 'ios',
          Plugins: { TalosPush: { setBadge: async (a: { count: number }) => calls.push(a.count) } },
        },
      }
      const client = createFakeClient()
      const { useSession } = await import('../../src/features/auth/session.ts')
      useSession.setState({ status: 'authed' })
      client.store.setState((s) => ({ ...s, cards: [], readySeq: 1 }))
      const off = startNativeBadge(client, scope)
      const before = calls.length
      document.dispatchEvent(new Event('visibilitychange'))
      expect(calls.length).toBeGreaterThan(before)
      off()
    })
  })
})

// The web half of approving from a notification: the shell makes one Secure Enclave key, this page's device key certifies it
// once, and the shell keeps the certificate. The relay fake checks it with the protocol's own checkActCert.
describe('act device', () => {
  const ACT = 'B'.padEnd(87, 'a')
  const NOW = Date.parse('2026-11-01T18:00:00.000Z')

  function shell(o: { calls?: boolean; noEnclave?: boolean; storeFails?: boolean } = {}) {
    const stored: string[] = []
    let key = ACT
    const plugin: Record<string, unknown> = {}
    if (o.calls !== false) {
      plugin.actDeviceKey = async () => {
        if (o.noEnclave) return {}
        // like the real shell: it holds one certificate (the last stored) and names it only while it is for the key
        const last = stored.at(-1)
        const cert = last ? (JSON.parse(last) as { act_pub: string; osig: string }) : null
        return { act_pub: key, ...(cert?.act_pub === key ? { cert_osig: cert.osig } : {}) }
      }
      plugin.storeActCert = async (a: { cert: string }) => {
        if (o.storeFails) throw new Error('invalid')
        stored.push(a.cert)
      }
    }
    return {
      scope: { Capacitor: { isNativePlatform: () => true, getPlatform: () => 'ios', Plugins: { TalosPush: plugin } } },
      stored,
      newKey: (k: string) => {
        key = k
      },
    }
  }

  async function world(o: { bridge?: boolean; old?: boolean } = {}, s = shell()) {
    const key = await createDeviceKey()
    const posts: string[] = []
    let held: string | null = null
    const fn = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url) !== '/api/push/act-device' || o.old) return new Response(null, { status: 404 })
      if ((init?.method ?? 'GET') === 'GET')
        return Response.json({
          registered: held !== null,
          ...(held ? { act_pub: JSON.parse(held).act_pub, cert_osig: JSON.parse(held).osig } : {}),
          bridge: o.bridge ?? true,
        })
      const raw = JSON.parse(String(init?.body))
      if (!(await checkActCert(raw, key.publicJwk)).ok)
        return Response.json({ error: 'bad_signature' }, { status: 401 })
      held = String(init?.body)
      posts.push(held)
      return new Response(null, { status: 204 })
    })
    const client = {
      signOwnerFrame: (f: Record<string, unknown>) => signOwnerFrame({ ...f, device_id: key.deviceId }, key.privateKey),
    } as unknown as TalosClient
    const deps = { client, http: createHttp(fn as unknown as typeof fetch), scope: s.scope, now: () => new Date(NOW) }
    return {
      deps,
      posts,
      s,
      forget: () => {
        held = null
      },
      held: () => held,
      /** Another certificate for the same key reaches the relay and the phone never hears of it. */
      replaceAtRelay: async () => {
        const other = await client.signOwnerFrame({
          v: 1,
          type: 'native.act_device',
          act_pub: ACT,
          ts: new Date(NOW).toISOString(),
          nonce: crypto.randomUUID().replaceAll('-', ''),
        } as never)
        held = JSON.stringify(other)
      },
    }
  }

  describe('the act-device certificate', () => {
    beforeEach(() => localStorage.clear())

    it('is signed by the device key once: the phone keeps exactly the bytes the relay took, and a later open does nothing', async () => {
      const w = await world()
      await ensureActDevice(w.deps)
      await ensureActDevice(w.deps)
      expect(w.posts).toHaveLength(1)
      expect(w.s.stored).toEqual(w.posts)
      expect(Object.keys(JSON.parse(w.posts[0]!))).not.toContain('exp')
    })

    it('is made again only when the key changed or one side lost it', async () => {
      const w = await world()
      await ensureActDevice(w.deps)
      w.forget()
      await ensureActDevice(w.deps)
      expect(w.posts).toHaveLength(2)
      w.s.newKey('B'.padEnd(87, 'z'))
      await ensureActDevice(w.deps)
      expect(w.posts).toHaveLength(3)
      expect(w.s.stored).toEqual(w.posts)
    })

    it('is made again when the relay holds another certificate for the same key than the phone does', async () => {
      const w = await world()
      await ensureActDevice(w.deps)
      await w.replaceAtRelay()
      expect(JSON.parse(w.held()!).act_pub).toBe(ACT)
      expect(w.held()).not.toBe(w.s.stored.at(-1))
      await ensureActDevice(w.deps)
      expect(w.posts).toHaveLength(2)
      expect(w.s.stored.at(-1)).toBe(w.held())
      await ensureActDevice(w.deps)
      expect(w.posts).toHaveLength(2)
    })

    for (const [name, relayOpts, shellOpts] of [
      ['an older relay', { old: true }, {}],
      ['a Mac that cannot check it', { bridge: false }, {}],
      ['a phone with no Secure Enclave', {}, { noEnclave: true }],
      ['an older app shell', {}, { calls: false }],
    ] as const) {
      it(`mints nothing for ${name}`, async () => {
        const w = await world(relayOpts, shell(shellOpts))
        await ensureActDevice(w.deps)
        expect(w.posts).toEqual([])
        expect(w.s.stored).toEqual([])
      })
    }

    it('never throws, and does not sign after the owner changed their mind', async () => {
      const w = await world({}, shell({ storeFails: true }))
      await expect(ensureActDevice(w.deps)).resolves.toBeUndefined()
      const off = await world()
      await ensureActDevice(off.deps, () => false)
      expect(off.posts).toEqual([])
    })
  })
})
