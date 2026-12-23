// Independent re-review of PR #63 (Option C WP-OC0) at b6d3ff8, on the REAL relay hub: a thread session's
import { waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startTestRelay, type TestRelay } from '../core/harness.ts'
import { kit, silentBridge } from '../core/helpers.ts'

vi.setConfig({ testTimeout: 20_000 })

let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

const at = () => new Date().toISOString()
const state = (session_id: string, extra: Record<string, unknown> = {}) => ({
  session_id,
  source: 'mod',
  capabilities: [],
  rate_limits: [],
  surfaces: [],
  at: at(),
  ...extra,
})

describe('recheck OC0: per-thread session.state at the real relay', () => {
  it('holds: a scoped state after main’s never replaces main’s in ready; it rides in thread_session_states', async () => {
    relay = await startTestRelay()
    const k = kit(relay)
    const live = await k.connectedApp()
    const b = await silentBridge(relay, relay.bridgeKey)
    b.send({ type: 'session.state', state: state('main-1') })
    b.send({ type: 'session.state', state: state('worker-1', { scope: { thread_id: 'trip' } }) })
    // the relay fans each state out to the live app once it has stored it
    await waitFor(() => live.rec.of('session.state', 'in').length >= 2, 4000, 'both states stored')
    const r = (await k.connectedApp()).rec.of('ready', 'in')[0] as Record<string, any>
    expect(r.session_state.session_id).toBe('main-1')
    expect(r.thread_session_states).toEqual([
      { thread_id: 'trip', state: expect.objectContaining({ session_id: 'worker-1' }) },
    ])
  })
})
