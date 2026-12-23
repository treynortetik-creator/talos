// @vitest-environment node
// The companion feed (DESKTOP-COMPANION-SPEC 7): the real socket client against the testkit FakeRelay feeds the real
// store, the real session controller and the real bridge; the test reads what the bridge posted.
import { AgentConfig, type CardT, Message, newId, WebToNative } from '@talos-app/protocol'
import readyFixture from '@talos-app/protocol/fixtures/frames/ready.json'
import { buildCard, FakeRelay, mkFrame, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createStore } from 'zustand/vanilla'
import { useSession } from '../../src/features/auth/session.ts'
import { attachShell } from '../../src/features/native/attach.ts'
import { buildCompanionFrame, type CompanionFrame, startCompanionFeed } from '../../src/features/native/companion.ts'
import { initialClientState, type TalosClient } from '../../src/lib/client.ts'
import { createShellBridge } from '../../src/lib/native/bridge.ts'
import type { Shell } from '../../src/lib/native/shell.ts'
import { createSocketClient, type SocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'

const NOW = Date.parse('2026-10-28T16:00:00.000Z')
const config = AgentConfig.parse(readyFixture.agent_config)

// ---- the pure builder -----------------------------------------------------------------------------------------------

const thread = (id: string, over: Record<string, unknown> = {}) =>
  ({ id, name: id, kind: 'fixed', created_at: '2026-10-01T00:00:00.000Z', ...over }) as never
const base = () => ({ ...initialClientState(), config })
const input = (state: ReturnType<typeof base>, over: Record<string, unknown> = {}) => ({
  state,
  signedIn: true,
  busy: false,
  failed: 0,
  lastReply: null,
  nowMs: NOW,
  ...over,
})

describe('buildCompanionFrame', () => {
  it('signed out is one frame of zeros and no rows, whatever the cached store holds', () => {
    const s = {
      ...base(),
      threads: [thread('general')],
      unread: { general: 4 },
      cards: [buildCard({ thread_id: 'general' }, new Date(NOW))],
      statuses: { general: { thread_id: 'general', state: 'working', since: '2026-10-28T15:00:00.000Z' } },
    } as never
    const f = buildCompanionFrame(input(s, { signedIn: false, busy: true, failed: 3 }))
    expect(f).toMatchObject({
      needs: 0,
      working: 0,
      queued: 0,
      on_call: 0,
      unread: 0,
      failed: 0,
      busy: false,
      rows: [],
    })
    expect(f.last_reply).toBeNull()
    expect(WebToNative.safeParse(f).success).toBe(true)
  })

  it('counts needs (not expired, not altered), statuses and unread (not archived, not system)', () => {
    const live = buildCard({ thread_id: 'general' }, new Date(NOW))
    const expired = { ...buildCard({ thread_id: 'general' }, new Date(NOW - 2 * 86_400_000)) }
    const altered: CardT = { ...buildCard({ thread_id: 'general' }, new Date(NOW)), title: 'changed after the hash' }
    const s = {
      ...base(),
      threads: [
        thread('general'),
        thread('daily'),
        thread('old', { archived: true }),
        thread('sys', { kind: 'system' }),
      ],
      unread: { general: 2, daily: 1, old: 9, sys: 9 },
      cards: [live, expired, altered],
      statuses: {
        general: { thread_id: 'general', state: 'working', since: '2026-10-28T15:00:00.000Z' },
        daily: { thread_id: 'daily', state: 'queued', since: '2026-10-28T15:00:00.000Z' },
        old: { thread_id: 'old', state: 'on_call', since: '2026-10-28T15:00:00.000Z' },
      },
    } as never
    const f = buildCompanionFrame(input(s, { busy: true, failed: 2 }))
    expect(f).toMatchObject({ needs: 1, working: 1, queued: 1, on_call: 1, unread: 3, failed: 2, busy: true })
    expect(f.link).toBe('connecting')
  })
})

// ---- last reply text ------------------------------------------------------------------------------------------------

// ---- the feed against the real socket client ---------------------------------------------------------------------

let relay: FakeRelay
let client: SocketClient
let posted: Array<Record<string, unknown>>
let feed: ReturnType<typeof startCompanionFeed> | null

const companionFrames = () => posted.filter((m) => m.type === 'companion_state') as unknown as CompanionFrame[]
const lastFrame = () => companionFrames().at(-1) as CompanionFrame
const bridgeOf = () => createShellBridge({ post: (m) => posted.push(m as Record<string, unknown>) })

beforeEach(async () => {
  posted = []
  feed = null
  useSession.setState({ status: 'authed' })
  relay = await new FakeRelay().start()
  client = createSocketClient({
    storage: createMemoryStorage(),
    wsUrl: `${relay.wsBase}/ws`,
    backoff: { baseMs: 20, maxMs: 40 },
    isOnline: () => true,
  })
  await client.ensureDevice()
  await client.start({ pinned: true })
  await waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
})
afterEach(async () => {
  feed?.stop()
  client.close()
  await relay.stop()
  useSession.setState({ status: 'anon' })
})

/** Waits until `n` messages are in the store (the replies the test sent were applied), then lets any frame they would raise go out. */
const processed = async (n: number) => {
  await waitFor(
    () => Object.values(client.store.getState().messages).reduce((t, l) => t + l.length, 0) >= n,
    3000,
    `${n} messages`,
  )
  await new Promise((r) => setTimeout(r, 60))
}

const reply = (over: Record<string, unknown> = {}, seq?: number, threadId = 'general') =>
  mkFrame('reply', {
    ...(seq === undefined ? {} : { relay: { seq, received_at: new Date().toISOString() } }),
    message: {
      id: newId('m'),
      thread_id: threadId,
      author: 'agent',
      kind: 'text',
      text: 'SECRET REPLY TEXT',
      format: 'markdown',
      attachments: [],
      via: 'app',
      created_at: new Date().toISOString(),
    },
    ...over,
  })

describe('the feed, against the real client store', () => {
  it('a card, a status and a reply each reach a valid frame; nothing else is in it', async () => {
    feed = startCompanionFeed(client, bridgeOf(), { coalesceMs: 5, tickMs: 60_000 })
    await waitFor(() => companionFrames().length >= 1, 2000, 'first frame')
    expect(lastFrame()).toMatchObject({ link: 'online', needs: 0, rows: [], last_reply: null })

    const card = buildCard({ thread_id: 'general', title: 'SECRET CARD TITLE' })
    relay.sendToApps(mkFrame('card.create', { card }))
    relay.sendToApps(mkFrame('status', { thread_id: 'inbox', state: 'working', since: new Date().toISOString() }))
    relay.sendToApps(reply({}, 4242))
    await waitFor(
      () => lastFrame().last_reply?.seq === 4242 && lastFrame().needs === 1 && lastFrame().working === 1,
      3000,
      'state in frame',
    )
    const f = lastFrame()
    expect(f.rows).toEqual([
      { thread_id: 'general', state: 'needs_you' },
      { thread_id: 'inbox', state: 'working' },
    ])
    expect(f.last_reply).toEqual({ thread_id: 'general', seq: 4242 })
    expect(f.unread).toBe(1)
    expect(feed.dropped).toBe(0)
    // Every frame the bridge accepted is valid, and none holds a thread name, a card title or a word of a reply.
    const all = JSON.stringify(companionFrames())
    for (const secret of ['SECRET', ...client.store.getState().threads.map((t) => t.name)])
      expect(all).not.toContain(secret)
    for (const fr of companionFrames()) expect(WebToNative.safeParse(fr).success).toBe(true)
  })

  it('a reply with no relay seq, a silent one, an owner one and a muted thread raise nothing', async () => {
    const muted = AgentConfig.parse({
      ...readyFixture.agent_config,
      threads: config.threads.map((t) => (t.id === 'inbox' ? { ...t, notify: 'off' } : t)),
    })
    client.store.setState({ config: muted })
    feed = startCompanionFeed(client, bridgeOf(), { coalesceMs: 5, tickMs: 60_000 })
    await waitFor(() => companionFrames().length >= 1, 2000, 'first frame')
    const owner = reply({}, 13) as unknown as { message: { author: string } }
    owner.message.author = 'owner'
    const ignored = [reply({}, undefined), reply({ silent: true }, 10), reply({}, 12, 'inbox'), owner]
    // One at a time, each proven to have reached the store, then given time to (wrongly) produce a frame.
    for (const [i, f] of ignored.entries()) {
      relay.sendToApps(f)
      await processed(i + 1)
      expect(lastFrame().last_reply, `ignored reply #${i}`).toBeNull()
    }
    relay.sendToApps(reply({}, 14))
    await waitFor(() => lastFrame().last_reply !== null, 3000, 'good reply')
    expect(lastFrame().last_reply).toEqual({ thread_id: 'general', seq: 14 })
    expect(feed.dropped).toBe(0) // a reply with no seq must not become a frame the bridge refuses (that would blind the pet)
  })

  it('a reply replayed in a catch-up batch raises no last_reply; the same reply live does', async () => {
    feed = startCompanionFeed(client, bridgeOf(), { coalesceMs: 5, tickMs: 60_000 })
    const replayed = reply({}, 20)
    relay.sendToApps(
      mkFrame('catchup.batch', {
        from_seq: 19,
        to_seq: 20,
        frames: [replayed as Record<string, unknown>],
        more: false,
      }),
    )
    await waitFor(() => client.store.getState().lastSeq >= 20, 3000, 'batch applied')
    await new Promise((r) => setTimeout(r, 60))
    expect(lastFrame().last_reply).toBeNull()
    relay.sendToApps(reply({}, 21))
    await waitFor(() => lastFrame().last_reply !== null, 3000, 'live reply')
    expect(lastFrame().last_reply).toEqual({ thread_id: 'general', seq: 21 })
  })

  it('sign-out sends zeros and drops the last reply; signing back in does not resurrect it', async () => {
    feed = startCompanionFeed(client, bridgeOf(), { coalesceMs: 5, tickMs: 60_000 })
    relay.sendToApps(reply({}, 70))
    relay.sendToApps(mkFrame('card.create', { card: buildCard({ thread_id: 'general' }) }))
    await waitFor(() => lastFrame()?.last_reply?.seq === 70 && lastFrame().needs === 1, 3000, 'populated')
    // The feed ticks once a minute here (tickMs), so a frame that clears within this wait came from the sign-out itself.
    // The wait only caps a hang; how fast the machine is does not decide the test.
    useSession.setState({ status: 'anon' })
    await waitFor(() => lastFrame().needs === 0, 8000, 'cleared')
    expect(lastFrame()).toMatchObject({ rows: [], unread: 0, last_reply: null, mac_online: false })
    useSession.setState({ status: 'authed' })
    await waitFor(() => lastFrame().needs === 1, 8000, 'back')
    expect(lastFrame().last_reply).toBeNull()
  })

  it('mac_online and link follow presence and the connection', async () => {
    feed = startCompanionFeed(client, bridgeOf(), { coalesceMs: 5, tickMs: 60_000 })
    await waitFor(() => companionFrames().length >= 1, 2000, 'first')
    client.store.setState((s) => ({ presence: { ...s.presence, bridge_online: !s.presence.bridge_online } }))
    const flipped = client.store.getState().presence.bridge_online
    await waitFor(() => lastFrame().mac_online === flipped, 2000, 'presence')
    client.store.setState({ connection: 'offline' })
    await waitFor(() => lastFrame().link === 'offline', 2000, 'link')
  })
})

// ---- timers, counters, teardown ------------------------------------------------------------------------------------

// ---- the reply request ---------------------------------------------------------------------------------------------

describe('companion_reply_request through attachShell', () => {
  function shellRig(pinned: boolean) {
    const out: Array<Record<string, unknown>> = []
    const bridge = createShellBridge({ post: (m) => out.push(m as Record<string, unknown>) })
    const store = createStore(() => ({
      ...initialClientState(),
      config,
      devicePinned: pinned,
      threads: config.threads,
      messages: {
        general: [
          Message.parse({
            id: newId('m'),
            thread_id: 'general',
            author: 'agent',
            kind: 'text',
            text: '**Hello** from the agent',
            format: 'markdown',
            created_at: '2026-10-28T15:00:00.000Z',
          }),
        ],
      },
    }))
    const c = { store, sendMessage: vi.fn(), onFrame: () => () => {} } as unknown as TalosClient
    const shell = { kind: 'desktop', bridge, platform: {} } as unknown as Shell
    return { out, bridge, c, shell }
  }
  beforeEach(() => useSession.setState({ status: 'anon' }))

  it('signed in: answers with the request id, the thread id and plain text', () => {
    const t = shellRig(true)
    useSession.setState({ status: 'authed' })
    const stop = attachShell(t.shell, t.c)
    expect(t.bridge.receive({ type: 'companion_reply_request', req: 'r12', thread_id: 'general' })).toBe(true)
    expect(t.out.at(-1)).toEqual({
      type: 'companion_reply',
      req: 'r12',
      thread_id: 'general',
      text: 'Hello from the agent',
      truncated: false,
    })
    expect(t.bridge.receive({ type: 'companion_reply_request', req: 'r13', thread_id: 'inbox' })).toBe(true)
    expect(t.out.at(-1)).toEqual({
      type: 'companion_reply',
      req: 'r13',
      thread_id: 'inbox',
      text: null,
      truncated: false,
    })
    stop()
  })

  it('signed out, or not pinned: refused (receive answers false) and nothing is posted', () => {
    const t = shellRig(true)
    const stop = attachShell(t.shell, t.c) // status anon
    const n = t.out.length
    expect(t.bridge.receive({ type: 'companion_reply_request', req: 'r1', thread_id: 'general' })).toBe(false)
    expect(t.out.filter((m) => m.type === 'companion_reply')).toHaveLength(0)
    expect(t.out).toHaveLength(n)
    stop()
    const u = shellRig(false)
    useSession.setState({ status: 'authed' })
    const stop2 = attachShell(u.shell, u.c)
    expect(u.bridge.receive({ type: 'companion_reply_request', req: 'r1', thread_id: 'general' })).toBe(false)
    expect(u.out.filter((m) => m.type === 'companion_reply')).toHaveLength(0)
    stop2()
  })
})
