// A short drop of the relay link, or of the Mac, shows nothing (owner, 2026-11-15: "it flashes on and off pretty regularly");
// one that lasts RELAY_DOWN_GRACE_MS (10 s) says so (lib/linkShown.ts). Sending still reads the real state.

import { t } from '@talos-app/testkit'
import { act, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Banners } from '../../src/features/threads/Banners.tsx'
import {
  RELAY_DOWN_GRACE_MS,
  RELAY_UP_STABLE_MS,
  resetLinkShownForTests,
  setLinkGraceForTests,
} from '../../src/lib/linkShown.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

vi.setConfig({ testTimeout: t(65_000) })

beforeEach(() => {
  resetLinkShownForTests()
  setLinkGraceForTests(null)
  vi.useFakeTimers({ shouldAdvanceTime: true })
})
afterEach(() => {
  vi.useRealTimers()
  setLinkGraceForTests(0)
})

const offlineLine = /You're offline|Can't reach your server/

describe('a drop of the relay link', () => {
  it('shorter than the grace shows nothing at all; a longer one says so once it has lasted that long', async () => {
    const client = setup({})
    renderWith(<Banners />, client, '/t/general', '/t/:thread')
    act(() => client.store.setState((s) => ({ ...s, connection: 'unreachable' })))
    act(() => {
      vi.advanceTimersByTime(RELAY_DOWN_GRACE_MS - 5_000)
    })
    expect(screen.queryByText(offlineLine)).toBeNull()
    // back, and stayed back: nothing was ever shown
    act(() => client.store.setState((s) => ({ ...s, connection: 'online' })))
    act(() => {
      vi.advanceTimersByTime(RELAY_UP_STABLE_MS + 100)
    })
    act(() => client.store.setState((s) => ({ ...s, connection: 'unreachable' })))
    act(() => {
      vi.advanceTimersByTime(RELAY_DOWN_GRACE_MS - 1_000)
    })
    expect(screen.queryByText(offlineLine)).toBeNull()
    act(() => {
      vi.advanceTimersByTime(2_000)
    })
    expect(screen.getByText(offlineLine)).toBeTruthy()
  })
})

const link = (client: ReturnType<typeof setup>, connection: 'online' | 'connecting' | 'unreachable') =>
  act(() => client.store.setState((s) => ({ ...s, connection })))

describe('one steady state across reconnect attempts (#1766)', () => {
  it('the banner is up by about 10 s of a dial that never ends, and does not flicker between attempts', async () => {
    const client = setup({})
    link(client, 'online')
    renderWith(<Banners />, client, '/t/general', '/t/:thread')
    link(client, 'unreachable')
    act(() => {
      vi.advanceTimersByTime(RELAY_DOWN_GRACE_MS - 1_000)
    })
    expect(screen.queryByText(offlineLine)).toBeNull()
    act(() => {
      vi.advanceTimersByTime(2_000)
    })
    expect(screen.getByText(offlineLine)).toBeTruthy()
    // every retry flips the socket to 'connecting' for its dial and back to 'unreachable' when it fails: the line stays
    for (let i = 0; i < 4; i++) {
      link(client, 'connecting')
      expect(screen.getByText(offlineLine)).toBeTruthy()
      act(() => {
        vi.advanceTimersByTime(5_000)
      })
      expect(screen.getByText(offlineLine)).toBeTruthy()
      link(client, 'unreachable')
      expect(screen.getByText(offlineLine)).toBeTruthy()
    }
  })
})

describe('the first open on a network that leaves the socket hanging (#2319)', () => {
  const wait = (ms: number) =>
    act(() => {
      vi.advanceTimersByTime(ms)
    })

  it('says the server cannot be reached once the grace is over, and keeps saying it through the next dials', () => {
    const client = setup({})
    link(client, 'connecting') // the page's own first dial: it has never been online
    renderWith(<Banners />, client, '/t/general', '/t/:thread')
    wait(RELAY_DOWN_GRACE_MS - 1_000)
    expect(screen.queryByText(offlineLine)).toBeNull()
    wait(2_000)
    expect(screen.getByText("Can't reach your server.")).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Retry now' })).toBeTruthy()
    // each dial hangs until the client gives up on it, then a short wait, then the next one
    for (let i = 0; i < 3; i++) {
      wait(9_000)
      link(client, 'unreachable')
      expect(screen.getByText("Can't reach your server.")).toBeTruthy()
      wait(1_000)
      link(client, 'connecting')
      expect(screen.getByText("Can't reach your server.")).toBeTruthy()
    }
    link(client, 'online')
    wait(RELAY_UP_STABLE_MS + 200)
    expect(screen.queryByText(offlineLine)).toBeNull()
  })

  /** Moves the clock in small steps and says when (ms from now) the banner was up. */
  const shownDuring = (ms: number) => {
    const at: number[] = []
    for (let t = 100; t <= ms; t += 100) {
      wait(100)
      if (screen.queryByText(offlineLine)) at.push(t)
    }
    return at
  }

  it('a link that comes back after the grace clears it within the stable wait, with nothing else re-rendering', () => {
    const client = setup({})
    link(client, 'connecting')
    renderWith(<Banners />, client, '/t/general', '/t/:thread')
    expect(shownDuring(12_000)[0]).toBeLessThanOrEqual(RELAY_DOWN_GRACE_MS + 200)
    link(client, 'online')
    expect(shownDuring(20_000).at(-1)).toBeLessThanOrEqual(RELAY_UP_STABLE_MS + 200)
  })
})
