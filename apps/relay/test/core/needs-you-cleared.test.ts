// A `needs_you` the agent set with `set_status` ends when the owner answers: a message the relay accepts in that thread, or
// Mark done on its Home row (`thread.done`). Real relay, the real app client on two devices, and Home's own grouping.
import { mkFrame, sleep, t, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { buildHome } from '../../../web/src/features/home/groups.ts'
import { createSocketClient, type SocketClient } from '../../../web/src/lib/socketClient.ts'
import { createMemoryStorage } from '../../../web/src/lib/storage.ts'
import { startTestRelay, type TestRelay } from './harness.ts'
import { kit } from './helpers.ts'

vi.setConfig({ testTimeout: t(30_000) })

let relay: TestRelay | null = null
const clients: SocketClient[] = []
afterEach(async () => {
  for (const c of clients.splice(0)) c.close()
  await relay?.stop()
  relay = null
})

const HOUR = 3_600_000
const iso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString()
const needsYou = (since = iso(), thread_id = 'general') => ({
  type: 'status',
  thread_id,
  state: 'needs_you',
  label: 'Which hotel?',
  since,
})
const rowOf = (id = 'general') => (relay as TestRelay).runtime.store.getStatus(id)

async function start() {
  relay = await startTestRelay()
  const r = relay
  const bridge = await kit(r).bridge({ verifyOwner: false, autoReply: false }).connect()
  return { r, bridge }
}

/** One of the owner's devices: the app's real socket client, signed in with the test session headers. */
async function device(r: TestRelay): Promise<SocketClient> {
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
  clients.push(c)
  await c.ensureDevice()
  await c.start({ pinned: true })
  await waitFor(() => c.store.getState().connection === 'online', 8000, 'online')
  return c
}
/** What Home shows on that device: the ids under Needs you, and the number on the tab. */
function home(c: SocketClient) {
  const m = buildHome(c.store.getState(), { nowMs: Date.now(), timeZone: 'UTC', localSnoozed: new Map() })
  return { rows: m.groups.find((g) => g.id === 'needs_you')?.rows.map((r) => r.id), count: m.needsYouCount }
}
const LISTED = { rows: ['general'], count: 1 }
const NOTHING = { rows: [], count: 0 }
const both = async (cs: SocketClient[], want: typeof LISTED | typeof NOTHING, what: string) => {
  await waitFor(() => cs.every((c) => home(c).count === want.count), 8000, what)
  for (const c of cs) expect(home(c)).toEqual(want)
}

describe('Home on two devices', () => {
  it('the owner replies on one: the row and the number go on both, and on a device that connects later', async () => {
    const { r, bridge } = await start()
    const phone = await device(r)
    const mac = await device(r)
    bridge.send(needsYou())
    await both([phone, mac], LISTED, 'listed on both')
    await phone.sendMessage({ threadId: 'general', text: 'the first one' })
    await both([phone, mac], NOTHING, 'gone on both')
    expect(home(await device(r))).toEqual(NOTHING)
  })

  it('Mark done on one: the row and the number go on both', async () => {
    const { r, bridge } = await start()
    const phone = await device(r)
    const mac = await device(r)
    bridge.send(needsYou())
    await both([phone, mac], LISTED, 'listed on both')
    phone.markThreadDone('general', phone.store.getState().statuses.general?.since as string)
    await both([phone, mac], NOTHING, 'gone on both')
    expect(rowOf()?.state).toBe('idle')
  })
})

describe('what a reply clears', () => {
  // The Mac writes `since` with its own clock: whatever it says, the order the relay took the two frames in decides.
  it.each([
    ['right', 0],
    ['two hours fast', 2 * HOUR],
    ['two hours slow', -2 * HOUR],
  ])(
    'needs_you then the message clears; the message then needs_you stays (the Mac`s clock is %s)',
    async (_n, skew) => {
      const { r, bridge } = await start()
      const app = await kit(r).connectedApp()
      bridge.send(needsYou(iso(skew)))
      await app.expectFrame('status', (f) => f.state === 'needs_you')
      const before = Date.now()
      await app.sendMessage('general', 'the first one')
      const idle = await app.expectFrame('status', (f) => f.state === 'idle' && f.thread_id === 'general')
      expect(idle.label).toBeUndefined()
      expect(Date.parse(idle.since)).toBeGreaterThanOrEqual(before) // stamped by the relay, not the Mac
      expect(rowOf()?.state).toBe('idle')

      const mark = app.rec.frames.length
      const again = iso(skew)
      bridge.send(needsYou(again)) // the agent asks again, after the message
      await app.expectFrame('status', (f) => f.state === 'needs_you', { since: mark })
      await sleep(t(80))
      expect(rowOf()).toMatchObject({ state: 'needs_you', label: 'Which hotel?', since: again })
    },
  )

  it('the same message sent again (its ack was lost) does not clear what the agent asked after it', async () => {
    const { r, bridge } = await start()
    const app = await kit(r).connectedApp()
    const sent = await app.sendMessage('general', 'the first one')
    await app.expectFrame('ack', (f) => f.ref === sent.id)
    bridge.send(needsYou())
    await app.expectFrame('status', (f) => f.state === 'needs_you')
    const mark = app.rec.frames.length
    app.send(sent)
    await app.expectFrame('ack', (f) => f.ref === sent.id, { since: mark })
    expect(rowOf()?.state).toBe('needs_you')
  })

  it('only that thread, and only needs_you: another thread`s mark and a working row stay', async () => {
    const { r, bridge } = await start()
    const app = await kit(r).connectedApp()
    bridge.send(needsYou(iso(), 'inbox'))
    bridge.send({ type: 'status', thread_id: 'general', state: 'working', since: iso() })
    await app.expectFrame('status', (f) => f.state === 'working')
    const sent = await app.sendMessage('general', 'and this too')
    await app.expectFrame('ack', (f) => f.ref === sent.id)
    await sleep(t(80))
    expect(rowOf('general')?.state).toBe('working')
    expect(rowOf('inbox')?.state).toBe('needs_you')
  })

  it('a wait of the session itself (workers.status) is still there after a reply and after Mark done', async () => {
    const { r, bridge } = await start()
    const app = await kit(r).connectedApp()
    const since = iso()
    const wait = { kind: 'usage limit', since }
    bridge.send({
      type: 'workers.status',
      status: {
        supported: true,
        supervisor_online: true,
        threads: [{ thread_id: 'general', runtime: 'cli', state: 'live', needs_you: wait }],
        governor: { state: 'ok' },
        at: iso(),
      },
    })
    await app.expectFrame('workers.status')
    bridge.send(needsYou(since))
    await app.expectFrame('status', (f) => f.state === 'needs_you')
    const mark = app.rec.frames.length
    await app.sendMessage('general', 'go on')
    await app.expectFrame('status', (f) => f.state === 'idle', { since: mark })
    app.send({ type: 'thread.done', thread_id: 'general', since })
    await sleep(t(80))
    expect(app.rec.frames.slice(mark).filter((f) => f.raw.type === 'workers.status')).toEqual([])
    const later = await (await kit(r).connectedApp()).expectFrame('ready')
    const status = (later as unknown as { workers_status?: { threads: Array<{ needs_you?: unknown }> } }).workers_status
    expect(status?.threads[0]?.needs_you).toMatchObject(wait)
  })
})

describe('Mark done (`thread.done`)', () => {
  it('names the mark it was made on: one the agent set since stays', async () => {
    const { r, bridge } = await start()
    const app = await kit(r).connectedApp()
    const first = iso(-60_000)
    bridge.send(needsYou(first))
    await app.expectFrame('status', (f) => f.since === first)
    const second = iso()
    bridge.send(needsYou(second))
    await app.expectFrame('status', (f) => f.since === second)
    app.send({ type: 'thread.done', thread_id: 'general', since: first })
    await sleep(t(80))
    expect(rowOf()).toMatchObject({ state: 'needs_you', since: second })
    app.send({ type: 'thread.done', thread_id: 'general', since: second })
    await app.expectFrame('status', (f) => f.state === 'idle')
    expect(rowOf()?.state).toBe('idle')
  })

  it('leaves a working row and a thread with no status alone', async () => {
    const { r, bridge } = await start()
    const app = await kit(r).connectedApp()
    const since = iso()
    bridge.send({ type: 'status', thread_id: 'general', state: 'working', since })
    await app.expectFrame('status', (f) => f.state === 'working')
    app.send({ type: 'thread.done', thread_id: 'general', since })
    app.send({ type: 'thread.done', thread_id: 'inbox', since })
    await sleep(t(80))
    expect(rowOf('general')?.state).toBe('working')
    expect(rowOf('inbox')).toBeNull()
  })

  it('is refused from the Mac: only the owner`s app marks a thread done', async () => {
    const { r, bridge } = await start()
    const app = await kit(r).connectedApp()
    const since = iso()
    bridge.send(needsYou(since))
    await app.expectFrame('status', (f) => f.state === 'needs_you')
    bridge.send(mkFrame('thread.done' as never, { thread_id: 'general', since } as never))
    await sleep(t(80))
    expect(rowOf()?.state).toBe('needs_you')
  })
})
