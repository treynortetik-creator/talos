import { buildPushPayload, newId, type PushIntent } from '@talos-app/protocol'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createStore } from 'zustand/vanilla'
import { useSession } from '../../src/features/auth/session.ts'
import { startNativeBadge } from '../../src/features/native/badge.ts'
import { notificationForPush, safeNavigateTarget, viewingPushThread } from '../../src/features/pwa/pushLogic.ts'
import { startReadSync } from '../../src/features/pwa/readSync.ts'
import { initialClientState, type TalosClient } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'

describe('native badge', () => {
  const NOW = Date.parse('2026-01-01T00:00:00Z')

  function world() {
    const calls: Array<{ count: number }> = []
    const scope = {
      Capacitor: {
        isNativePlatform: () => true,
        getPlatform: () => 'ios',
        Plugins: { TalosPush: { setBadge: async (a: { count: number }) => void calls.push(a) } },
      },
    }
    return { client: createFakeClient(), scope, calls }
  }

  afterEach(() => useSession.setState({ status: 'loading' }))

  describe('the iPhone icon badge', () => {
    it('writes nothing while signed in but before the ready snapshot, then the real count', () => {
      useSession.setState({ status: 'authed' })
      const w = world()
      w.client.store.setState((s) => ({ ...s, readySeq: undefined, unread: { general: 3 }, cards: [], statuses: {} }))
      const stop = startNativeBadge(w.client, w.scope, () => NOW)
      try {
        expect(w.calls).toEqual([])
        w.client.store.setState((s) => ({ ...s, readySeq: 1 }))
        expect(w.calls.at(-1)?.count).toBe(3)
      } finally {
        stop()
      }
    })

    it('an explicit sign-out still clears the badge', () => {
      useSession.setState({ status: 'anon' })
      const w = world()
      const stop = startNativeBadge(w.client, w.scope, () => NOW)
      try {
        expect(w.calls).toEqual([{ count: 0 }])
      } finally {
        stop()
      }
    })
  })
})

// #1637: a "session is waiting on you" banner stays until the wait ends. Real startReadSync, the real push payload and
// service-worker notification data; frames arrive as socketClient delivers them (store first, then the listeners).
describe('read sync waiting', () => {
  const cfg = {
    agent: { name: 'Talos' },
    threads: [{ id: 'general', name: 'General' }],
    notifications: { show_thread_names: 'all' },
  } as never

  function banner(intent: PushIntent) {
    const { options } = notificationForPush(buildPushPayload(intent, cfg))
    const n = {
      tag: options.tag as string,
      data: options.data,
      closed: false,
      close() {
        n.closed = true
      },
    }
    return n
  }
  const waitingBanner = (thread_id = 'general') => banner({ template: 'session_waiting', thread_id })

  const needs = { kind: 'a prompt', since: '2026-12-16T10:00:00Z' }
  const status = (p: { waiting?: boolean; main?: boolean; online?: boolean } = {}) => ({
    supported: true,
    supervisor_online: p.online ?? true,
    threads: [{ thread_id: 'trip', state: 'live', ...(p.waiting ? { needs_you: needs } : {}) }],
    governor: { state: 'ok' },
    at: '2026-12-16T10:15:00Z',
    ...(p.main ? { main_needs_you: needs } : {}),
  })

  function world(tray: ReturnType<typeof banner>[]) {
    const cleared: string[] = []
    const scope = {
      Capacitor: {
        isNativePlatform: () => true,
        getPlatform: () => 'ios',
        Plugins: { TalosPush: { clearDelivered: async (a: { tags: string[] }) => void cleared.push(...a.tags) } },
      },
      navigator: { serviceWorker: { getRegistration: async () => ({ getNotifications: async () => tray }) } },
    }
    const store = createStore(() => ({
      ...initialClientState(),
      connection: 'online' as const,
      readySeq: 1,
      unread: {} as Record<string, number>,
    }))
    const listeners = new Map<string, Array<(f: unknown) => void>>()
    const emit = (type: string, frame: unknown) => {
      for (const l of listeners.get(type) ?? []) l(frame)
    }
    const client = {
      store,
      onFrame(type: string, l: (f: unknown) => void) {
        listeners.set(type, [...(listeners.get(type) ?? []), l])
        return () => {}
      },
    } as unknown as TalosClient
    startReadSync(
      client,
      scope,
      Date.now,
      async (t) => t,
      () => {},
    )
    const push = async (s: unknown) => {
      emit('workers.status', { type: 'workers.status', status: s })
      await flush()
    }
    return { store, cleared, push }
  }
  const flush = () => new Promise((r) => setTimeout(r, 0))

  beforeEach(() => useSession.setState({ status: 'authed' }))

  describe('a waiting session keeps its banner through a reconnect', () => {
    it('reading the thread while its session waits leaves the waiting banner, and closes an ordinary reply', async () => {
      const wait = waitingBanner('trip')
      const reply = banner({ template: 'reply', thread_id: 'general' })
      const w = world([wait, reply])
      await w.push(status({ waiting: true }))
      w.store.setState({ unread: { trip: 1, general: 1 } })
      w.store.setState({ unread: { trip: 0, general: 0 } })
      await flush()
      expect(wait.closed).toBe(false)
      expect(reply.closed).toBe(true)
    })
  })
})

// D26: read state follows the notifications. Real startReadSync against a real zustand store shaped like the client's,
// a fake service-worker registration with real notification objects, and a fake iPhone plugin.
describe('read sync', () => {
  const NOW = Date.parse('2026-10-31T15:00:00Z')
  const card = (id: string, state = 'pending', expires = '2026-10-31T16:00:00Z') => ({ id, state, expires_at: expires })

  type Shown = { tag: string; closed: boolean; close: () => void }
  const shown = (tag: string): Shown => {
    const n: Shown = {
      tag,
      closed: false,
      close() {
        n.closed = true
      },
    }
    return n
  }

  function world() {
    const tray = ['card:c_1', 'card:c_2'].map(shown)
    const scope = {
      navigator: { serviceWorker: { getRegistration: async () => ({ getNotifications: async () => tray }) } },
    }
    const store = createStore(() => ({
      ...initialClientState(),
      connection: 'online' as const,
      readySeq: 1,
      unread: { general: 2, inbox: 1, severance: 3 } as Record<string, number>,
      cards: [card('c_1'), card('c_2')] as unknown[],
    }))
    const client = { store } as unknown as TalosClient
    const set = (p: Record<string, unknown>) => store.setState(p as never)
    return { tray, scope, client, set }
  }
  const flush = () => new Promise((r) => setTimeout(r, 0))
  const open = (t: Shown[]) => t.filter((n) => !n.closed).map((n) => n.tag)

  beforeEach(() => useSession.setState({ status: 'authed' }))

  describe('resolved card -> its notification closes', () => {
    it('closes card:<id> when the card is no longer pending (decided here or on the Mac), leaves the other', async () => {
      const w = world()
      startReadSync(w.client, w.scope, () => NOW)
      w.set({ cards: [card('c_1', 'resolved'), card('c_2')] })
      await flush()
      expect(open(w.tray)).not.toContain('card:c_1')
      expect(open(w.tray)).toContain('card:c_2')
      w.set({ cards: [card('c_2')] }) // c_1 removed entirely
      await flush()
      w.set({ cards: [] })
      await flush()
      expect(open(w.tray)).not.toContain('card:c_2')
    })
  })
})

describe('pushLogic', () => {
  describe('push logic', () => {
    it('notification clicks only open in-scope paths', () => {
      const o = 'https://app.example.com'
      expect(safeNavigateTarget('/card/c_1', o)).toBe('/card/c_1')
      expect(safeNavigateTarget('/t/general?x=1#y', o)).toBe('/t/general?x=1#y')
      const paths = ['https://evil.example', '//evil.example', '/\\evil.example', 'javascript:alert(1)']
      for (const bad of [...paths, '', undefined, 5, 'card']) expect(safeNavigateTarget(bad, o)).toBe('/')
    })
    it('a push is quiet only for a visible, focused window already on that thread', () => {
      const o = 'https://app.example.com'
      const push = (thread?: string) => ({
        web_push: 8030,
        notification: { title: 'Talos', body: 'New reply in General', navigate: '/t/general', silent: false },
        talos: { v: 1, kind: 'reply', ...(thread ? { thread_id: thread } : {}) },
      })
      const win = (url: string, visibilityState = 'visible', focused = true) => ({ url, visibilityState, focused })
      expect(viewingPushThread(push('general'), [win(`${o}/t/general`)], o)).toBe(true)
      expect(viewingPushThread(push('general'), [win(`${o}/t/general?m=${newId('m')}`)], o)).toBe(false)
      expect(viewingPushThread(push('general'), [win(`${o}/t/general?m=invalid`)], o)).toBe(true)
      expect(viewingPushThread(push('general'), [win(`${o}/t/other`)], o)).toBe(false)
      expect(viewingPushThread(push('general'), [win(`${o}/t/general`, 'hidden')], o)).toBe(false)
      expect(viewingPushThread(push('general'), [win(`${o}/t/general`, 'visible', false)], o)).toBe(false)
      expect(viewingPushThread(push('general'), [win('https://evil.example/t/general')], o)).toBe(false)
      expect(viewingPushThread(push(), [win(`${o}/t/general`)], o)).toBe(false) // an opaque (Apple) payload names no thread
      expect(viewingPushThread({ junk: true }, [win(`${o}/t/general`)], o)).toBe(false)
    })
  })

  describe('a push with real words', () => {
    const cfg = {
      agent: { name: 'Talos' },
      notifications: { show_thread_names: 'all' as const },
      threads: [{ id: 'general', name: 'General', kind: 'fixed' as const }],
    }
    const generic = buildPushPayload({ template: 'reply', thread_id: 'general' }, cfg)

    it('a payload that breaks the limits is not shown as words: the fixed fallback, never the text', () => {
      const tooLong = { ...generic, notification: { ...generic.notification, body: 'x'.repeat(500) } }
      const n = notificationForPush(tooLong)
      expect(n.options.body).toBe('You have an update.')
      expect(JSON.stringify(n)).not.toContain('xxxxx')
    })
  })
})
