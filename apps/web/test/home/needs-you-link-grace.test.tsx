// #1963: a short drop of the app's link or of the Mac's presence must not make a waiting thread leave Needs you (the owner's
// no-flashing rule: lib/linkShown.ts). Home, the nav badge and the desktop pet read the same graced link. A drop that lasts
// longer than the grace removes the wait everywhere, and it comes back when both are online.
import { AgentConfig, WorkersStatus } from '@talos-app/protocol'
import readyFixture from '@talos-app/protocol/fixtures/frames/ready.json'
import { act, cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createStore } from 'zustand/vanilla'
import { useSession } from '../../src/features/auth/session.ts'
import { HomeScreen } from '../../src/features/home/HomeScreen.tsx'
import { startCompanionFeed } from '../../src/features/native/companion.ts'
import { BottomBar } from '../../src/features/threads/Nav.tsx'
import { ClientProvider, type ClientState, initialClientState, type TalosClient } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { resetLinkShownForTests, setLinkGraceForTests } from '../../src/lib/linkShown.ts'
import { createShellBridge } from '../../src/lib/native/bridge.ts'
import { setup } from '../cards/helpers.tsx'

const GRACE = 10_000
const status = () =>
  WorkersStatus.parse({
    supported: true,
    supervisor_online: true,
    threads: [{ thread_id: 'general', state: 'live', needs_you: { kind: 'sign in', since: new Date().toISOString() } }],
    governor: { state: 'ok' },
    at: new Date().toISOString(),
  })
const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))

beforeEach(() => {
  vi.useFakeTimers()
  resetLinkShownForTests()
  setLinkGraceForTests(GRACE)
  localStorage.clear()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  setLinkGraceForTests(0)
  resetLinkShownForTests()
  useSession.setState({ status: 'anon' })
})

describe('Home and the badge', () => {
  const drop = (c: FakeClient, which: 'app' | 'mac', down: boolean) =>
    c.store.setState((s) =>
      which === 'app'
        ? { ...s, connection: down ? 'offline' : 'online' }
        : { ...s, presence: { ...s.presence, bridge_online: !down } },
    )
  const shown = () => ({
    row: document.querySelector('[data-row-id="general"] ')?.textContent?.includes('sign in') ?? false,
    badge: screen.queryByLabelText(/\d+ need you/)?.textContent ?? '0',
    tab: screen.getByRole('tab', { name: /^Needs you/ }).textContent,
  })

  async function mount() {
    const client = setup()
    client.store.setState((s) => ({ ...s, unread: {} }))
    render(
      <ClientProvider client={client}>
        <MemoryRouter>
          <BottomBar />
          <HomeScreen />
        </MemoryRouter>
      </ClientProvider>,
    )
    await act(async () => client.emit('workers.status', { status: status() }))
    expect(shown()).toEqual({ row: true, badge: '1', tab: 'Needs you (1)' })
    return client
  }

  it.each(['app', 'mac'] as const)('a short drop of the %s changes nothing', async (which) => {
    const client = await mount()
    await act(async () => drop(client, which, true))
    await advance(2_000)
    expect(shown()).toEqual({ row: true, badge: '1', tab: 'Needs you (1)' })
    await act(async () => drop(client, which, false))
    await advance(5_000)
    expect(shown()).toEqual({ row: true, badge: '1', tab: 'Needs you (1)' })
  })

  it.each(['app', 'mac'] as const)(
    'a long drop of the %s removes the wait, and it returns when both are online',
    async (which) => {
      const client = await mount()
      await act(async () => drop(client, which, true))
      await advance(GRACE + 1_000)
      expect(shown()).toEqual({ row: false, badge: '0', tab: 'Needs you (0)' })
      await act(async () => drop(client, which, false))
      await advance(4_000)
      expect(shown()).toEqual({ row: true, badge: '1', tab: 'Needs you (1)' })
    },
  )
})

describe('the pet', () => {
  const config = AgentConfig.parse(readyFixture.agent_config)
  function feed() {
    const store = createStore(() => ({
      ...initialClientState(),
      config,
      threads: config.threads,
      connection: 'online' as ClientState['connection'],
      presence: { ...initialClientState().presence, bridge_online: true },
    }))
    const listeners: Record<string, Array<(f: unknown) => void>> = {}
    const c = {
      store,
      onFrame(type: string, fn: (f: unknown) => void) {
        const list = listeners[type] ?? []
        listeners[type] = list
        list.push(fn)
        return () => void list.splice(list.indexOf(fn), 1)
      },
    } as unknown as TalosClient
    const out: Array<Record<string, unknown>> = []
    const h = startCompanionFeed(c, createShellBridge({ post: (m) => out.push(m as Record<string, unknown>) }))
    for (const fn of listeners['workers.status'] ?? []) fn({ type: 'workers.status', status: status() })
    return { store, out, h, needs: () => out.at(-1)?.needs }
  }
  const set = (store: ReturnType<typeof feed>['store'], which: 'app' | 'mac', down: boolean) =>
    store.setState((s) =>
      which === 'app'
        ? { ...s, connection: down ? ('offline' as const) : ('online' as const) }
        : { ...s, presence: { ...s.presence, bridge_online: !down } },
    )

  beforeEach(() => useSession.setState({ status: 'authed' }))

  it.each(['app', 'mac'] as const)('a short drop of the %s changes nothing', async (which) => {
    const { store, h, needs } = feed()
    await advance(400)
    expect(needs()).toBe(1)
    set(store, which, true)
    await advance(2_000)
    expect(needs()).toBe(1)
    set(store, which, false)
    await advance(5_000)
    expect(needs()).toBe(1)
    h.stop()
  })

  it.each(['app', 'mac'] as const)(
    'a long drop of the %s removes the wait on its own timer, and it returns',
    async (which) => {
      const { store, out, h, needs } = feed()
      await advance(400)
      set(store, which, true)
      await advance(GRACE + 1_000) // less than the 30 s tick: only the grace timer can rebuild the frame
      expect(needs()).toBe(0)
      set(store, which, false)
      await advance(4_000)
      expect(needs()).toBe(1)
      h.stop()
      const sent = out.length
      set(store, which, true)
      await advance(60_000)
      expect(out).toHaveLength(sent) // nothing runs after stop
    },
  )
})
