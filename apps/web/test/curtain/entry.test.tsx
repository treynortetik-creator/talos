// @vitest-environment jsdom
// Where the sheet may open from (features/curtain/entry.tsx): an SDK thread, on a bridge AND a relay that both list thread-trace-page/1.
// An older relay refuses the new request fields, so a bridge that lists the feature is not enough.
import { THREAD_TRACE_PAGE_FEATURE } from '@talos-app/protocol'
import { act, cleanup, renderHook } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { useCurtainAvailable } from '../../src/features/curtain/entry.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'

afterEach(cleanup)

function setup(o: { sdk: boolean; bridge: boolean; relay: boolean; reportedSdk?: boolean }) {
  const client = createFakeClient()
  client.store.setState((s) => ({
    threads: s.threads.map((t) =>
      t.id === 'general'
        ? { ...t, id: 'trip', session: 'dedicated', ...(o.sdk ? { runtime: 'sdk' as const } : {}) }
        : t,
    ),
    presence: {
      ...s.presence,
      features: (s.presence.features ?? [])
        .filter((f) => f !== THREAD_TRACE_PAGE_FEATURE)
        .concat(o.bridge ? [THREAD_TRACE_PAGE_FEATURE] : []),
    },
    relayFeatures: s.relayFeatures
      .filter((f) => f !== THREAD_TRACE_PAGE_FEATURE)
      .concat(o.relay ? [THREAD_TRACE_PAGE_FEATURE] : []),
  }))
  const wrapper = ({ children }: { children: ReactNode }) => <ClientProvider client={client}>{children}</ClientProvider>
  const hook = renderHook(() => useCurtainAvailable('trip'), { wrapper })
  if (o.reportedSdk)
    act(() =>
      client.emit('workers.status', {
        status: {
          supported: true,
          supervisor_online: true,
          at: new Date().toISOString(),
          governor: { state: 'ok' },
          threads: [{ thread_id: 'trip', state: 'parked', runtime: 'sdk' }],
        },
      }),
    )
  return hook
}

describe('the sheet entry', () => {
  it('opens for a parked thread whose runtime comes from the Mac default', () => {
    expect(setup({ sdk: false, reportedSdk: true, bridge: true, relay: true }).result.current).toBe(true)
  })
  it('shows for an SDK thread when the bridge and the relay both list the feature', () => {
    expect(setup({ sdk: true, bridge: true, relay: true }).result.current).toBe(true)
  })
  it('stays hidden when the relay is older, though the bridge lists it', () => {
    expect(setup({ sdk: true, bridge: true, relay: false }).result.current).toBe(false)
  })
  it('stays hidden when the bridge is older', () => {
    expect(setup({ sdk: true, bridge: false, relay: true }).result.current).toBe(false)
  })
  it('stays hidden for a thread that is not on the SDK', () => {
    expect(setup({ sdk: false, bridge: true, relay: true }).result.current).toBe(false)
  })
})
