// The number in a push, for a thread that waits on the owner with no card: Home's "Needs you", the open app's icon and the
// push the relay sends say the same number. Real relay, the app's real socket client, Home's own grouping.
import type { AgentConfigT, WorkersStatusT } from '@talos-app/protocol'
import { t as budget, type Clock, sleep, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { buildHome } from '../../../web/src/features/home/groups.ts'
import { appBadgeCount } from '../../../web/src/features/native/appBadgeCount.ts'
import { createSocketClient, type SocketClient } from '../../../web/src/lib/socketClient.ts'
import { createMemoryStorage } from '../../../web/src/lib/storage.ts'
import { DEFAULT_AGENT_CONFIG } from '../../src/core/default-config.ts'
import { startTestRelay, type TestRelay } from '../core/harness.ts'
import { kit } from '../core/helpers.ts'

vi.setConfig({ testTimeout: budget(120_000) }) // above the longest test's waits together

const MIN = 60_000
let relay: TestRelay | null = null
let app: SocketClient | null = null
afterEach(async () => {
  app?.close()
  app = null
  await relay?.stop()
  relay = null
})

const thread = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  name: id,
  kind: 'fixed',
  order: 1,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
  ...over,
})
const ago = (min: number) => new Date(Date.now() - min * MIN).toISOString()
const waits = (threads: string[], supervisor_online = true, min = 12, since = ago(min)) => ({
  type: 'workers.status',
  status: {
    supported: true,
    supervisor_online,
    threads: threads.map((thread_id) => ({
      thread_id,
      state: 'live',
      needs_you: { kind: 'sign in', since },
    })),
    governor: { state: 'ok' },
    at: ago(0),
  },
})

async function start(clock?: Clock) {
  const r = await startTestRelay(clock ? { clock } : {})
  relay = r
  r.runtime.store.putSub({ endpoint: 'https://push.example.com/send/badge', keys: { p256dh: 'a', auth: 'b' } })
  const b = await kit(r).bridge({ verifyOwner: false, autoReply: false }).connect()
  const config = {
    ...DEFAULT_AGENT_CONFIG,
    quiet_window: null,
    threads: [
      thread('general'),
      thread('trip'),
      thread('muted', { notify: 'off' }),
      thread('old', { archived: true }),
      thread('inbox', { kind: 'system' }),
    ],
    rev: 2,
  } as unknown as AgentConfigT
  b.send({ type: 'config.sync', config, rev: 2 })
  await waitFor(() => r.runtime.hub.agentConfig()?.rev === 2, 5000, 'config')
  /** The number in the next push, whatever it is about. */
  const pushed = async () => {
    const n = r.transport.sent.length
    await r.runtime.push.notify({ template: 'mac_back' }, { force: true })
    return r.transport.sent[n]?.payload.notification.app_badge
  }
  return { r, b, pushed }
}

async function openApp(r: TestRelay) {
  class Signed extends WebSocket {
    constructor(url: string | URL) {
      super(url, { headers: r.appHeaders })
    }
  }
  const c = createSocketClient({
    storage: createMemoryStorage(),
    wsUrl: `${r.wsBase}/ws`,
    WebSocketImpl: Signed as unknown as typeof globalThis.WebSocket,
    isOnline: () => true,
    backoff: { baseMs: 20, maxMs: 40 },
  })
  app = c
  // as the app's session store keeps it
  let status: WorkersStatusT | undefined
  c.onFrame('ready', (f) => {
    status = f.workers_status
  })
  c.onFrame('workers.status', (f) => {
    status = f.status
  })
  await c.ensureDevice()
  await c.start({ pinned: true })
  await waitFor(() => c.store.getState().connection === 'online', 8000, 'online')
  const workers = () => status
  return {
    workers,
    home: () =>
      buildHome(
        { ...c.store.getState(), workers: workers() },
        { nowMs: Date.now(), timeZone: 'UTC', localSnoozed: new Map() },
      ).needsYouCount,
    icon: () => appBadgeCount({ ...c.store.getState(), workers: workers() }, Date.now()),
  }
}

describe('the number for a thread that waits with no card', () => {
  it('a sign-in wait, no card and no unread: 1 on Home, 1 on the icon, 1 in the push that tells of it', async () => {
    const { r, b } = await start()
    b.send(waits(['trip']))
    await waitFor(() => r.transport.sent.length > 0, 5000, 'the push')
    expect(r.transport.sent[0]?.payload.notification.body).toBe('A session in trip is waiting on you')
    expect(r.transport.sent[0]?.payload.notification.app_badge).toBe(1)
    const a = await openApp(r)
    await waitFor(() => a.workers() !== undefined, 5000, 'the waits')
    expect(a.home()).toBe(1)
    expect(a.icon()).toBe(1)
  })

  it('a thread the agent marked needs_you counts, once also when its session waits too, and no more once it is over', async () => {
    const { r, b, pushed } = await start()
    b.send({ type: 'status', thread_id: 'trip', state: 'needs_you', since: ago(0) })
    await waitFor(() => r.runtime.store.getStatus('trip')?.state === 'needs_you', 5000, 'the mark')
    expect(await pushed()).toBe(1)
    b.send(waits(['trip'], true, 1))
    await sleep(budget(80))
    expect(await pushed()).toBe(1)
    b.send(waits([]))
    b.send({ type: 'status', thread_id: 'trip', state: 'idle', since: ago(0) })
    await waitFor(() => r.runtime.store.getStatus('trip')?.state === 'idle', 5000, 'the end')
    expect(await pushed()).toBe(0)
  })

  it('archived and system threads and threads the config no longer has are left out; one with alerts off is counted, as on Home', async () => {
    const { r, b, pushed } = await start()
    b.send(waits(['old', 'inbox', 'gone', 'muted'], true, 1))
    const a = await openApp(r)
    await waitFor(() => a.workers() !== undefined, 5000, 'the waits')
    expect(a.home()).toBe(1)
    expect(a.icon()).toBe(1)
    expect(await pushed()).toBe(1)
  })
})
