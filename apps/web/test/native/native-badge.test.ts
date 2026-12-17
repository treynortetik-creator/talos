import { afterEach, describe, expect, it } from 'vitest'
import { useSession } from '../../src/features/auth/session.ts'
import { startNativeBadge } from '../../src/features/native/badge.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'

const NOW = Date.parse('2026-01-01T00:00:00Z')

function world() {
  const calls: Array<{ count: number }> = []
  const scope = {
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: { TalosPush: { setBadge: async (a: { count: number }) => void calls.push(a) } },
    },
  }
  return { client: createFakeClient(), scope, calls }
}

afterEach(() => useSession.setState({ status: 'loading' }))

describe('the iPhone icon badge', () => {
  it('preserves the APNs badge until the first snapshot', () => {
    useSession.setState({ status: 'loading' })
    const w = world()
    const stop = startNativeBadge(w.client, w.scope, () => NOW)
    try {
      expect(w.calls).toEqual([])
    } finally {
      stop()
    }
  })

  it('writes nothing while signed in but before the ready snapshot, then the real count', () => {
    useSession.setState({ status: 'authed' })
    const w = world()
    w.client.store.setState((s) => ({ ...s, readySeq: undefined }))
    const stop = startNativeBadge(w.client, w.scope, () => NOW)
    try {
      expect(w.calls).toEqual([])
      w.client.store.setState((s) => ({ ...s, readySeq: 1 }))
      expect(w.calls).toHaveLength(1)
    } finally {
      stop()
    }
  })

  it('an explicit sign-out still clears the badge', () => {
    useSession.setState({ status: 'anon' })
    const w = world()
    const stop = startNativeBadge(w.client, w.scope, () => NOW)
    try {
      expect(w.calls).toEqual([{ count: 0 }])
    } finally {
      stop()
    }
  })
})
