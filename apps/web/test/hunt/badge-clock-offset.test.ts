// The app badge judges card expiry on the relay clock (clockOffset), like Home's Needs you.
import { beforeEach, describe, expect, it } from 'vitest'
import { createStore } from 'zustand/vanilla'
import { useSession } from '../../src/features/auth/session.ts'
import { startReadSync } from '../../src/features/pwa/readSync.ts'
import { initialClientState, type TalosClient } from '../../src/lib/client.ts'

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
