// The Mac companion tells the page when he delivers replies himself (`companion_replies`). The page stays the authority:
// a reply it would have toasted is HELD while he delivers, reported in `companion_state.held`, dropped when he says he
// showed it (`shown`), and toasted (once, the newest) the moment he stops or the shell is lost. The page never loses one.
import { AgentConfig } from '@talos-app/protocol'
import readyFixture from '@talos-app/protocol/fixtures/frames/ready.json'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createStore } from 'zustand/vanilla'
import { useSession } from '../../src/features/auth/session.ts'
import { attachShell } from '../../src/features/native/attach.ts'
import { type Banner, watchForBanner } from '../../src/features/threads/bannerWatch.ts'
import { type ClientState, initialClientState, type TalosClient } from '../../src/lib/client.ts'
import { createShellBridge } from '../../src/lib/native/bridge.ts'
import {
  companionRepliesOn,
  heldReplies,
  holdReply,
  onHeldToast,
  resetCompanionRepliesForTest,
  setCompanionReplies,
} from '../../src/lib/native/companionReplies.ts'
import type { Shell } from '../../src/lib/native/shell.ts'

const config = AgentConfig.parse(readyFixture.agent_config)
const other = config.threads.find((t) => t.notify === 'all' && !t.archived)?.id ?? config.threads[0]?.id ?? 'general'
const b = (threadId: string, n = 1): Banner => ({ key: `m${n}`, threadId, name: threadId, snippet: `news ${n}` })

beforeEach(() => resetCompanionRepliesForTest())
afterEach(() => resetCompanionRepliesForTest())

/** A real zustand store: the watcher is driven by the same unread-count rise the socket client makes. */
function world(onScreen: string | null = 'elsewhere') {
  const store = createStore<ClientState>(() => ({
    ...initialClientState(),
    config,
    threads: config.threads.map((t) => (t.id === other ? { ...t, notify: 'all' as const } : t)),
  }))
  const shown: Banner[] = []
  const off = watchForBanner(
    store,
    () => onScreen,
    (x) => shown.push(x),
    Date.now,
    holdReply,
  )
  let n = 0
  const land = () => {
    n += 1
    store.setState((s) => ({
      ...s,
      messages: {
        ...s.messages,
        [other]: [
          ...(s.messages[other] ?? []),
          {
            id: `m${n}`,
            thread_id: other,
            author: 'agent' as const,
            kind: 'text' as const,
            text: `news ${n}`,
            format: 'markdown' as const,
            attachments: [],
            via: 'app' as const,
            created_at: new Date().toISOString(),
          },
        ],
      },
      unread: { ...s.unread, [other]: (s.unread[other] ?? 0) + 1 },
    }))
  }
  return { shown, land, off }
}

describe('the jump banner and the held list', () => {
  it('a reply that lands while he is mid-flight on the flag is either held or shown, never neither', () => {
    const w = world()
    const toasts: Banner[] = []
    onHeldToast((t) => toasts.push(t))
    setCompanionReplies(true)
    w.land() // held
    setCompanionReplies(false) // he stops before showing it: the toast
    w.land() // after: the watcher's banner
    setCompanionReplies(true)
    w.land() // held again
    expect(toasts.length + w.shown.length + heldReplies().length).toBe(3)
    w.off()
  })
})

describe('the companion_replies message', () => {
  function shellWorld() {
    const posted: unknown[] = []
    const bridge = createShellBridge({ post: (m) => posted.push(m) })
    const store = createStore(() => ({ ...initialClientState(), config, devicePinned: false, threads: config.threads }))
    const client = { store, onFrame: () => () => {} } as unknown as TalosClient
    const shell = { kind: 'desktop', bridge, platform: {} } as unknown as Shell
    useSession.setState({ status: 'anon' })
    const detach = attachShell(shell, client)
    return { bridge, detach }
  }

  it('a lost shell (detach) turns it off and toasts whatever is still held', () => {
    const toasts: Banner[] = []
    onHeldToast((t) => toasts.push(t))
    const s = shellWorld()
    s.bridge.receive({ type: 'companion_replies', on: true })
    holdReply(b('ops', 9))
    s.detach()
    expect(companionRepliesOn()).toBe(false)
    expect(toasts.map((t) => t.snippet)).toEqual(['news 9'])
  })
})

describe('the sequence survives a reload (the Mac keeps the last one it acknowledged per thread)', () => {
  it('storage that throws: the reply is not held, so the page shows its own toast', () => {
    setCompanionReplies(true)
    const get = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    try {
      expect(holdReply(b('ops', 1))).toBe(false)
      expect(heldReplies()).toEqual([])
    } finally {
      get.mockRestore()
      set.mockRestore()
    }
  })
})
