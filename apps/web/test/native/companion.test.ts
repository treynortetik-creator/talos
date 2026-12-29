// @vitest-environment node

import { AgentConfig, Message, newId } from '@talos-app/protocol'
import readyFixture from '@talos-app/protocol/fixtures/frames/ready.json'
import { buildCard, mkFrame, t, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createStore } from 'zustand/vanilla'
import { useSession } from '../../src/features/auth/session.ts'
import { attachShell } from '../../src/features/native/attach.ts'
import { type CompanionFrame, startCompanionFeed } from '../../src/features/native/companion.ts'
import { initialClientState, type TalosClient } from '../../src/lib/client.ts'
import { createShellBridge } from '../../src/lib/native/bridge.ts'
import type { Shell } from '../../src/lib/native/shell.ts'
import { createSocketClient, type SocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { scriptedSockets } from '../helpers/scripted-socket.ts'

const config = AgentConfig.parse(readyFixture.agent_config)

vi.setConfig({ testTimeout: t(60_000) })

describe('the companion feed', () => {
  let relay: ReturnType<typeof scriptedSockets>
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
    relay = scriptedSockets({ agent_config: config, threads: config.threads })
    client = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: 'ws://scripted.invalid/ws',
      WebSocketImpl: relay.Impl,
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
    vi.useRealTimers()
    useSession.setState({ status: 'anon' })
  })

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

  it('a reply replayed in a catch-up batch raises no last_reply; the same reply live does', async () => {
    feed = startCompanionFeed(client, bridgeOf(), { coalesceMs: 5, tickMs: 60_000 })

    const replayed = reply({}, 20)
    relay.push(
      mkFrame('catchup.batch', {
        from_seq: 19,
        to_seq: 20,
        frames: [replayed as Record<string, unknown>],
        more: false,
      }),
    )
    expect(client.store.getState().lastSeq).toBeGreaterThanOrEqual(20)
    feed.flush()
    expect(lastFrame().last_reply).toBeNull()
    relay.push(reply({}, 21))
    feed.flush()
    expect(lastFrame().last_reply).toEqual({ thread_id: 'general', seq: 21 })
  })

  it('sign-out sends zeros and drops the last reply; signing back in does not resurrect it', async () => {
    feed = startCompanionFeed(client, bridgeOf(), { coalesceMs: 5, tickMs: 60_000 })
    relay.push(reply({}, 70))
    relay.push(mkFrame('card.create', { card: buildCard({ thread_id: 'general' }) }))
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
})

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
