// #1963: a short drop of the app's link or of the Mac's presence must not make a waiting thread leave Needs you (the owner's
// no-flashing rule: lib/linkShown.ts). Home, the nav badge and the desktop pet read the same graced link. A drop that lasts
// longer than the grace removes the wait everywhere, and it comes back when both are online.
import { WorkersStatus } from '@talos-app/protocol'
import { act, cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useSession } from '../../src/features/auth/session.ts'
import { HomeScreen } from '../../src/features/home/HomeScreen.tsx'
import { useNeedsYouCount } from '../../src/features/home/useHomeModel.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { resetLinkShownForTests, setLinkGraceForTests } from '../../src/lib/linkShown.ts'
import { setup } from '../cards/helpers.tsx'

/** The number the tab title and the app's icon are made from, drawn so a test can read it. */
function Badge() {
  const n = useNeedsYouCount()
  return n > 0 ? (
    <span role="img" aria-label={`${n} need you`}>
      {n}
    </span>
  ) : null
}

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
          <Badge />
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
