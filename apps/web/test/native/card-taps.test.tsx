import { checkActCert, createDeviceKey, signOwnerFrame } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ensureActDevice } from '../../src/features/pwa/nativeActDevice.ts'
import type { TalosClient } from '../../src/lib/client.ts'
import { createHttp } from '../../src/lib/http.ts'
import { cardSend, makeCard } from '../cards/helpers.tsx'

describe('notification taps through the app router', () => {
  vi.setConfig({ testTimeout: t(30000) })
  const long = { timeout: 10000 }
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
    vi.useRealTimers()
    vi.unstubAllEnvs()
    window.localStorage.clear()
  })

  it('a URL in agent text cannot arm a card', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true })
    const card = makeCard({ risk: 'high' })
    const { resolve, ready } = await coldStart(`/card/${card.id}?arm=primary`, [card])
    await ready([card])
    const button = await cardSend(long)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600)
    })
    expect(document.activeElement).not.toBe(button)
    expect(resolve).not.toHaveBeenCalled()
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

  it('Approve on a late card without a token focuses it without sending', async () => {
    const older = decided()
    const fresh = makeCard({ risk: 'high' })
    const { ready, resolve } = await coldStart(`/card/${fresh.id}`, [older], fresh.id)

    await ready([older, fresh])
    const button = await cardSend(long)
    await waitFor(() => expect(document.activeElement).toBe(button), long)
    await act(async () => {})
    expect(resolve).not.toHaveBeenCalled()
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

    it('a warm tap from one card to another starts the wait again for the new card', async () => {
      const first = makeCard()
      const next = makeCard()
      const client = await warm(`/card/${first.id}`)
      await act(async () => {
        client.store.setState((s) => ({ ...s, readySeq: 4, cards: [first] }))
      })
      await cardSend(long)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      await act(async () => {
        window.history.pushState({}, '', `/card/${next.id}`)
        window.dispatchEvent(new PopStateEvent('popstate'))
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(600)
      })
      expect(window.location.pathname).toBe(`/card/${next.id}`)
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
