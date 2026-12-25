import {
  buildPushPayload,
  newId,
  PUSH_TEMPLATES,
  type PushIntent,
  WorkersStatus,
  type WorkersStatusT,
  withPushWords,
} from '@talos-app/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createStore } from 'zustand/vanilla'
import { useSession } from '../../src/features/auth/session.ts'
import { buildHome } from '../../src/features/home/groups.ts'
import { startNativeBadge } from '../../src/features/native/badge.ts'
import {
  notificationClickTarget,
  notificationForPush,
  notificationFromPayload,
  parsePush,
  pushBadgeToApply,
  safeNavigateTarget,
  viewingPushThread,
} from '../../src/features/pwa/pushLogic.ts'
import { startReadSync } from '../../src/features/pwa/readSync.ts'
import { initialClientState, type TalosClient } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { resetLinkShownForTests, setLinkGraceForTests } from '../../src/lib/linkShown.ts'
import { setNativeViewing } from '../../src/lib/nativePush.ts'
import { makeCard, setup } from '../cards/helpers.tsx'

// The icon of the open app (iPhone and installed web app) counts a thread that waits on the owner with no card, by the rule
// Home's "Needs you" uses. The real badge starters on the fake client, whose `workers.status` frames are the protocol's.
describe('badge waiting threads', () => {
  const SINCE = '2026-10-28T15:30:00.000Z'
  const NOW = Date.parse('2026-10-28T16:00:00.000Z')
  const workers = (ids: string[], supervisor_online = true): WorkersStatusT =>
    WorkersStatus.parse({
      supported: true,
      supervisor_online,
      threads: ids.map((thread_id) => ({ thread_id, state: 'live', needs_you: { kind: 'sign in', since: SINCE } })),
      governor: { state: 'ok' },
      at: SINCE,
    })

  let stops: Array<() => void> = []
  beforeEach(() => {
    resetLinkShownForTests()
    useSession.setState({ status: 'authed' })
  })
  afterEach(() => {
    for (const s of stops.splice(0)) s()
    stops = []
    setLinkGraceForTests(0)
    vi.useRealTimers()
    useSession.setState({ status: 'loading' })
  })

  function world(over: Record<string, unknown> = {}) {
    const client = setup({ cards: [] })
    client.store.setState((s) => ({ ...s, cards: [], unread: {}, statuses: {}, readySeq: 1, ...over }))
    const native: number[] = []
    const web: number[] = []
    stops.push(
      startNativeBadge(
        client,
        {
          Capacitor: {
            isNativePlatform: () => true,
            getPlatform: () => 'ios',
            Plugins: { TalosPush: { setBadge: async (a: { count: number }) => void native.push(a.count) } },
          },
        },
        () => NOW,
      ),
      startReadSync(
        client,
        {
          navigator: {
            setAppBadge: async (n: number) => void web.push(n),
            clearAppBadge: async () => void web.push(0),
          },
        },
        () => NOW,
        async () => null,
        () => {},
      ),
    )
    const icons = () => [native.at(-1), web.at(-1)]
    const home = (w?: WorkersStatusT) =>
      buildHome({ ...client.store.getState(), workers: w }, { nowMs: NOW, timeZone: 'UTC', localSnoozed: new Map() })
        .needsYouCount
    return { client, native, web, icons, home }
  }

  describe('the open app’s icon', () => {
    it('a sign-in wait with no card and no unread is 1 on Home and on both icons, and 0 when it ends', () => {
      const w = world()
      expect(w.icons()).toEqual([0, 0])
      w.client.emit('workers.status', { status: workers(['general']) })
      expect(w.home(workers(['general']))).toBe(1)
      expect(w.icons()).toEqual([1, 1])
      w.client.emit('workers.status', { status: workers([]) })
      expect(w.icons()).toEqual([0, 0])
    })

    it('a card in the thread already stands for it', () => {
      const w = world({ cards: [makeCard({ thread_id: 'general' })] })
      w.client.emit('workers.status', { status: workers(['general']) })
      expect(w.home(workers(['general']))).toBe(1)
      expect(w.icons()).toEqual([1, 1])
    })

    it('opening the app never clears a right number before the waits of the new snapshot are read', async () => {
      const w = world({ readySeq: undefined })
      await new Promise((r) => setTimeout(r, 0)) // the fake hands a new `ready` listener an empty one first
      expect(w.icons()).toEqual([undefined, undefined])
      // the real client's order: the snapshot reaches the store, then the frame its listeners
      w.client.store.setState((s) => ({ ...s, readySeq: 1 }))
      w.client.emit('ready', { workers_status: workers(['general']) } as never)
      await Promise.resolve()
      expect(w.native).toEqual([1])
      expect(w.web).toEqual([1])
    })
  })
})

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
      w.client.store.setState((s) => ({ ...s, readySeq: undefined }))
      const stop = startNativeBadge(w.client, w.scope, () => NOW)
      try {
        expect(w.calls).toEqual([])
        w.client.store.setState((s) => ({ ...s, readySeq: 1 }))
        expect(w.calls).toHaveLength(1)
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
    const ready = async (workers_status?: unknown, unread: Record<string, number> = {}) => {
      store.setState({ readySeq: (store.getState().readySeq ?? 0) + 1, unread: { ...unread } })
      emit('ready', { type: 'ready', workers_status })
      await flush()
    }
    const push = async (s: unknown) => {
      emit('workers.status', { type: 'workers.status', status: s })
      await flush()
    }
    return { store, cleared, ready, push }
  }
  const flush = () => new Promise((r) => setTimeout(r, 0))

  beforeEach(() => useSession.setState({ status: 'authed' }))

  describe('a waiting session keeps its banner through a reconnect', () => {
    it('a thread session still waiting: web banner stays, the iPhone copy is not asked to clear; both go once it ends', async () => {
      const b = waitingBanner('trip')
      const w = world([b])
      await w.ready(status({ waiting: true }), { trip: 0 })
      expect(b.closed).toBe(false)
      expect(w.cleared).not.toContain('thread:trip')
      await w.ready(status(), { trip: 0 })
      expect(b.closed).toBe(true)
      expect(w.cleared).toContain('thread:trip')
    })

    it('no current picture (the Mac is away, its supervisor is down): the banner is not taken for ended', async () => {
      const b = waitingBanner('trip')
      const w = world([b])
      await w.ready(undefined)
      expect(b.closed).toBe(false)
      await w.ready(status({ online: false }))
      expect(b.closed).toBe(false)
    })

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
  const REF = 'r_AbCdEfGhIjKlMnOp'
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

  function world(opts: { native?: boolean; sw?: boolean } = {}) {
    const tray = [
      shown('thread:general'),
      shown('thread:inbox'),
      shown('thread:severance'),
      shown('card:c_1'),
      shown('card:c_2'),
      shown('talos-update'),
    ]
    const badge: Array<number | 'clear'> = []
    const cleared: unknown[] = []
    const scope = {
      ...(opts.native
        ? {
            Capacitor: {
              isNativePlatform: () => true,
              getPlatform: () => 'ios',
              Plugins: {
                TalosPush: { clearDelivered: async (a: unknown) => void cleared.push(a), setViewing: async () => {} },
              },
            },
          }
        : {}),
      navigator: {
        ...(opts.sw === false
          ? {}
          : { serviceWorker: { getRegistration: async () => ({ getNotifications: async () => tray }) } }),
        setAppBadge: async (n: number) => void badge.push(n),
        clearAppBadge: async () => void badge.push('clear'),
      },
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
    return { tray, badge, cleared, scope, store, client, set }
  }
  const flush = () => new Promise((r) => setTimeout(r, 0))
  const open = (t: Shown[]) => t.filter((n) => !n.closed).map((n) => n.tag)

  beforeEach(() => useSession.setState({ status: 'authed' }))

  describe('read thread -> its web notifications close', () => {
    it('closes thread:<id> when unread hits 0, and only that thread', async () => {
      const w = world()
      startReadSync(w.client, w.scope, () => NOW)
      w.set({ unread: { general: 2, inbox: 1, severance: 0 } })
      await flush()
      expect(open(w.tray)).toEqual(['thread:general', 'thread:inbox', 'card:c_1', 'card:c_2', 'talos-update'])
    })

    it('a new reply after the read keeps its (new) notification: only the transition to 0 closes', async () => {
      const w = world()
      startReadSync(w.client, w.scope, () => NOW)
      w.set({ unread: { general: 0, inbox: 1, severance: 3 } })
      await flush()
      w.tray.push(shown('thread:general')) // a fresh push for General arrives
      w.set({ unread: { general: 1, inbox: 1, severance: 3 } })
      await flush()
      expect(w.tray.at(-1)?.closed).toBe(false)
    })
  })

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

  describe('web app badge', () => {
    it('follows open cards plus unread (O21), once per change; an expired card does not count', async () => {
      const w = world()
      startReadSync(w.client, w.scope, () => NOW)
      expect(w.badge).toEqual([7]) // 2 open cards + 2 + 3 unread; the Inbox is on no list, so its 1 is not in it
      w.set({ cards: [card('c_1'), card('c_2'), card('c_3', 'pending', '2026-10-31T14:00:00Z')] }) // expired: not counted
      expect(w.badge).toEqual([7])
      w.set({ unread: { general: 9, inbox: 1, severance: 3 } })
      expect(w.badge.at(-1)).toBe(14)
      w.set({ unread: {}, cards: [card('c_2')] })
      expect(w.badge.at(-1)).toBe(1)
      w.set({ cards: [] })
      expect(w.badge.at(-1)).toBe('clear')
    })

    it('opening the app never blanks the icon: a session still loading, or an error, leaves it alone; only signed out clears', async () => {
      const w = world()
      useSession.setState({ status: 'loading' })
      w.set({ cards: [], readySeq: undefined, connection: 'connecting' })
      startReadSync(w.client, w.scope, () => NOW)
      expect(w.badge).toEqual([]) // main.tsx starts this while the session is still loading
      useSession.setState({ status: 'authed' })
      expect(w.badge).toEqual([]) // authed but no snapshot yet
      w.set({ connection: 'online' }) // socketClient sets this one tick before it dispatches ready
      expect(w.badge).toEqual([])
      w.set({ cards: [card('c_1')], readySeq: 1 })
      expect(w.badge).toEqual([6]) // 1 open card + 5 unread (O21)
      useSession.setState({ status: 'error' })
      w.set({ cards: [] })
      expect(w.badge).toEqual([6]) // an unknown session is not a signed-out one
      useSession.setState({ status: 'anon' })
      expect(w.badge.at(-1)).toBe('clear')
    })
  })

  describe('a phone that slept while the thread was read elsewhere: the snapshot reconciles the tray', () => {
    it('on ready, a thread at 0 and a card no longer pending leave the tray even though no transition was seen', async () => {
      const w = world()
      w.set({ unread: {}, readySeq: undefined, connection: 'connecting', cards: [] }) // asleep: nothing unread, nothing known
      startReadSync(w.client, w.scope, () => NOW)
      await flush()
      expect(open(w.tray)).toHaveLength(6) // no snapshot yet: nothing is touched
      // the relay's snapshot: General and Severance were read on the Mac (0 = what the phone already held); Inbox has 1 unread;
      // c_2 is still pending, c_1 was decided
      w.set({ connection: 'online', readySeq: 1, unread: { inbox: 1 }, cards: [card('c_1', 'resolved'), card('c_2')] })
      await flush()
      expect(open(w.tray)).toEqual(['thread:inbox', 'card:c_2', 'talos-update'])
    })

    it('signed out: a snapshot closes nothing', async () => {
      const w = world()
      useSession.setState({ status: 'anon' })
      startReadSync(w.client, w.scope, () => NOW)
      w.set({ unread: {}, readySeq: 2 })
      await flush()
      expect(open(w.tray)).toHaveLength(6)
    })
  })

  describe('iPhone: delivered notifications are cleared by what Apple saw', () => {
    const keyFor = async (t: string) => (t === 'severance' ? REF : t === 'general' || t === 'inbox' ? t : null)

    it('General by id, a named thread by its ref (never its id), a card by its id', async () => {
      const w = world({ native: true })
      startReadSync(w.client, w.scope, () => NOW, keyFor)
      w.set({ unread: { general: 0, inbox: 1, severance: 0 }, cards: [card('c_1', 'resolved'), card('c_2')] })
      await flush()
      await flush()
      const tags = (w.cleared.at(-1) as { tags: string[] }).tags
      expect([...tags].sort()).toEqual([`thread:${REF}`, 'card:c_1', 'thread:general'].sort())
      expect(tags).not.toContain('thread:severance') // Apple never saw the id
    })
  })

  describe('appleThreadKey / setNativeViewing: the ref the page tells the shell', () => {
    it('tells the shell the ref for a named thread (after the lookup), the id for General, and drops a lookup the owner left behind', async () => {
      const told: unknown[] = []
      const scope = {
        Capacitor: {
          isNativePlatform: () => true,
          getPlatform: () => 'ios',
          Plugins: { TalosPush: { setViewing: async (a: unknown) => void told.push(a) } },
        },
      }
      setNativeViewing('general', scope)
      expect(told.at(-1)).toEqual({ thread: 'general' })
      setNativeViewing('named_e', scope, async () => ({ ref: REF }))
      expect(told.at(-1)).toEqual({ thread: null }) // left General at once
      await flush()
      expect(told.at(-1)).toEqual({ thread: REF })
      // moves on before the answer arrives: the stale lookup must not set the old thread
      let release: (v: unknown) => void = () => {}
      setNativeViewing('named_f', scope, () => new Promise((r) => (release = r)))
      setNativeViewing(null, scope)
      release({ ref: 'r_ZzZzZzZzZzZzZzZz' })
      await flush()
      expect(told.at(-1)).toEqual({ thread: null })
      // an unknown thread (404): nothing is silenced
      setNativeViewing('named_g', scope, async () => {
        throw new Error('404')
      })
      await flush()
      expect(told.at(-1)).toEqual({ thread: null })
    })
  })
})

// The app badge judges card expiry on the relay clock (clockOffset), like Home's Needs you.
describe('badge clock offset', () => {
  const RELAY_NOW = Date.parse('2026-12-17T09:00:00Z')
  const DEVICE_NOW = RELAY_NOW + 10 * 60_000

  beforeEach(() => useSession.setState({ status: 'authed' }))

  describe('web app badge with a skewed device clock', () => {
    it('counts a pending card the relay still holds open', () => {
      let icon = -1
      const navigator = {
        setAppBadge: async (n: number) => {
          icon = n
        },
        clearAppBadge: async () => {
          icon = 0
        },
      }
      const card = {
        id: 'c1',
        thread_id: 'general',
        state: 'pending',
        expires_at: new Date(RELAY_NOW + 5 * 60_000).toISOString(),
        relay_expires_at: new Date(RELAY_NOW + 5 * 60_000).toISOString(),
      }
      const store = createStore(() => ({
        ...initialClientState(),
        connection: 'online' as const,
        readySeq: 1,
        clockOffset: RELAY_NOW - DEVICE_NOW,
        cards: [card] as never,
      }))
      const stop = startReadSync({ store } as unknown as TalosClient, { navigator }, () => DEVICE_NOW)
      expect(icon).toBe(1)
      stop()
    })
  })
})

describe('pushBadge', () => {
  describe('the icon number a push may set', () => {
    it('leaves the icon to the page while the push thread is on screen', () => {
      expect(pushBadgeToApply(3, true)).toBeUndefined()
      expect(pushBadgeToApply(0, true)).toBeUndefined()
    })
    it('applies the relay number otherwise', () => {
      expect(pushBadgeToApply(3, false)).toBe(3)
      expect(pushBadgeToApply(0, false)).toBe(0)
      expect(pushBadgeToApply(undefined, false)).toBeUndefined()
    })
  })
})

describe('pushLogic', () => {
  describe('push logic', () => {
    it('only a valid PushPayload becomes a notification', () => {
      expect(parsePush({ title: 'x', body: 'leaked message text' })).toBeNull()
      expect(parsePush(null)).toBeNull()
      const ok = parsePush({
        web_push: 8030,
        notification: {
          title: 'Talos',
          body: 'New reply in General',
          navigate: '/t/general',
          silent: false,
          app_badge: 2,
        },
        talos: { v: 1, kind: 'reply', thread_id: 'general' },
      })
      expect(ok).not.toBeNull()
      const n = notificationFromPayload(ok as NonNullable<typeof ok>)
      expect(n.title).toBe('Talos')
      expect(n.options.data.navigate).toBe('/t/general')
      expect(n.badge).toBe(2)
    })
    it('every payload the protocol builder makes parses and becomes a notification with the same words', () => {
      const cfg = {
        agent: { name: 'Talos' },
        notifications: { show_thread_names: 'all' as const },
        threads: [{ id: 'general', name: 'General', kind: 'fixed' as const }],
      }
      const ids = { thread_id: 'general', card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4V6' }
      // The test used to list its 19 templates by hand. An empty or shrunken list would let the loop below pass without checking them.
      expect(PUSH_TEMPLATES.length).toBeGreaterThanOrEqual(19)
      for (const template of PUSH_TEMPLATES) {
        const built = buildPushPayload({ template, count: 3, replies: 2, cards: 1, ...ids }, cfg)
        const parsed = parsePush(JSON.parse(JSON.stringify(built)))
        // A payload the app cannot parse would silently become the generic "You have an update." fallback.
        expect(parsed, template).not.toBeNull()
        const n = notificationFromPayload(parsed as NonNullable<typeof parsed>)
        expect(n.title, template).toBe(built.notification.title)
        expect(n.options.body, template).toBe(built.notification.body)
        expect(n.options.data.navigate, template).toBe(built.notification.navigate)
      }
    })

    it('notification clicks only open in-scope paths', () => {
      const o = 'https://app.example.com'
      expect(safeNavigateTarget('/card/c_1', o)).toBe('/card/c_1')
      expect(safeNavigateTarget('/t/general?x=1#y', o)).toBe('/t/general?x=1#y')
      for (const bad of [
        'https://evil.example',
        '//evil.example',
        '/\\evil.example',
        'javascript:alert(1)',
        '',
        undefined,
        5,
        'card',
      ])
        expect(safeNavigateTarget(bad, o)).toBe('/')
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

    it('a card offers approval on the card and a reply in its own thread', () => {
      const card_id = newId('c')
      const intent = { template: 'needs_you', card_id, thread_id: 'general' } as const
      const { options } = notificationForPush(buildPushPayload(intent, cfg))
      expect(options.actions).toEqual([
        { action: 'TALOS_ACT_APPROVE', title: 'Approve' },
        { action: 'TALOS_ACT_REPLY', title: 'Reply' },
      ])
      const origin = 'https://app.example.com'
      expect(notificationClickTarget('TALOS_ACT_REPLY', options.data, origin)).toBe('/t/general')
      expect(notificationClickTarget('TALOS_ACT_APPROVE', options.data, origin)).toBe(`/card/${card_id}`)
      expect(notificationForPush(buildPushPayload(intent, cfg, true)).options.actions).toEqual([options.actions?.[1]])
      expect(notificationForPush(generic).options.actions).toBeUndefined()
    })

    it('shows the thread name and the preview, and asks to be heard again', () => {
      const n = notificationForPush(withPushWords(generic, { thread: 'General', text: 'Lunch is at noon.' }))
      expect(n.title).toBe('General')
      expect(n.options.body).toBe('Lunch is at noon.')
      expect(n.options.renotify).toBe(true)
      expect(n.options.data).toMatchObject({ navigate: '/t/general', kind: 'reply', thread_id: 'general' })
    })

    it("a payload from a relay that sends no words still shows today's fixed text", () => {
      const n = notificationForPush(generic)
      expect(n.title).toBe('Talos')
      expect(n.options.body).toBe('New reply in General')
    })

    it('a payload that breaks the limits is not shown as words: the fixed fallback, never the text', () => {
      const tooLong = { ...generic, notification: { ...generic.notification, body: 'x'.repeat(500) } }
      const n = notificationForPush(tooLong)
      expect(n.options.body).toBe('You have an update.')
      expect(JSON.stringify(n)).not.toContain('xxxxx')
    })
  })
})
