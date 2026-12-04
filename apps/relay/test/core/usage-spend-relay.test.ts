// The company spend meter's dollars through the real relay (protocol session.ts): a `spend_limit` row with `used_usd`, `limit_usd` and
// `period` reaches the app and a later `ready` intact, and usage-spend/1 is in the relay's `ready` only for a bridge whose hello listed
// it (past the 20-feature cap, like turn-push/1), never in an app's: the relay's own list is full to the cap and undo/1 must stay in it.
import { FEATURES_MAX_V1, USAGE_SPEND_FEATURE } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startTestRelay, type TestRelay } from './harness.ts'
import { kit, silentBridge } from './helpers.ts'

vi.setConfig({ testTimeout: t(30_000) })
let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

const state = (rate_limits: unknown[]) => ({
  session_id: 'sess_1',
  source: 'mod',
  capabilities: ['stop'],
  rate_limits,
  surfaces: [],
  at: new Date().toISOString(),
})

describe('usage-spend/1 through the relay', () => {
  it('a bridge whose hello lists it is told the relay reads it; one that does not gets the list it always got; no app is told', async () => {
    relay = await startTestRelay()
    const k = kit(relay)
    const a = await k.connectedApp()
    expect(a.rec.of('ready', 'in')[0]?.features).not.toContain(USAGE_SPEND_FEATURE)
    const b = await k.bridge({ autoReply: false, features: [USAGE_SPEND_FEATURE] }).connect()
    const ready = (await b.expectFrame('ready', () => true, { direction: 'in' })) as unknown as { features: string[] }
    expect(ready.features).toContain(USAGE_SPEND_FEATURE)
    await b.close()
    const old = await k.bridge({ autoReply: false, features: ['schedules/1'] }).connect()
    const f = ((await old.expectFrame('ready', () => true, { direction: 'in' })) as unknown as { features: string[] })
      .features
    expect(f).not.toContain(USAGE_SPEND_FEATURE)
    expect(f.length).toBeLessThanOrEqual(FEATURES_MAX_V1) // an older bridge refuses a longer `ready`
    expect(f).toContain('undo/1') // the relay's own list still reaches the cap with undo/1 inside it
  })

  it('a state whose spend_limit row carries dollars and a period reaches the app and a later ready intact', async () => {
    relay = await startTestRelay()
    const k = kit(relay)
    const a = await k.connectedApp()
    const b = await silentBridge(relay, relay.bridgeKey)
    const rows = [
      {
        kind: 'spend_limit',
        percent: 82.5,
        used_usd: 412.5,
        limit_usd: 500,
        period: 'monthly',
        as_of: new Date(Date.now() - 60_000).toISOString(),
      },
    ]
    b.send({ type: 'session.state', state: state(rows) })
    await vi.waitFor(() => expect(a.rec.of('session.state', 'in')).toHaveLength(1), { timeout: t(10_000) })
    expect(a.rec.of('session.state', 'in')[0]?.state.rate_limits).toEqual(rows)
    const late = await k.connectedApp()
    expect(late.rec.of('ready', 'in')[0]?.session_state?.rate_limits).toEqual(rows)
  })
})
