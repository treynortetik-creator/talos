// #1637: a "session is waiting on you" banner stays until the wait ends. Real startReadSync, the real push payload and
// service-worker notification data; frames arrive as socketClient delivers them (store first, then the listeners).
import { buildPushPayload, type PushIntent } from '@talos-app/protocol'
import { beforeEach, describe, expect, it } from 'vitest'
import { createStore } from 'zustand/vanilla'
import { useSession } from '../../src/features/auth/session.ts'
import { notificationForPush } from '../../src/features/pwa/pushLogic.ts'
import { startReadSync } from '../../src/features/pwa/readSync.ts'
import { initialClientState, type TalosClient } from '../../src/lib/client.ts'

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

  it("Main's own wait holds the default thread's banner", async () => {
    const b = waitingBanner()
    const w = world([b])
    await w.ready(status({ main: true }))
    expect(b.closed).toBe(false)
    expect(w.cleared).not.toContain('thread:general')
    await w.ready(status())
    expect(b.closed).toBe(true)
  })

  it('no current picture (the Mac is away, its supervisor is down): the banner is not taken for ended', async () => {
    const b = waitingBanner('trip')
    const w = world([b])
    await w.ready(undefined)
    expect(b.closed).toBe(false)
    await w.ready(status({ online: false }))
    expect(b.closed).toBe(false)
  })

  it('a wait heard of before the Mac went away still holds the iPhone copy', async () => {
    const w = world([])
    await w.push(status({ waiting: true }))
    await w.ready(undefined, { trip: 0 })
    expect(w.cleared).not.toContain('thread:trip')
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

  it('a reply banner is still reconciled when there is no picture of the sessions', async () => {
    const reply = banner({ template: 'reply', thread_id: 'trip' })
    const w = world([reply])
    await w.ready(undefined)
    expect(reply.closed).toBe(true)
  })
})
