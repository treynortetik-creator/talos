// The features cap: a bridge hello may list up to FEATURES_MAX features (an older relay took FEATURES_MAX_V1 and refused
// the hello over it), and what the relay passes on to an app stays at FEATURES_MAX_V1, the most an older app reads.
import {
  FEATURES_IMPLIED_FEATURE,
  FEATURES_MAX,
  FEATURES_MAX_V1,
  NATIVE_ACT_FEATURE,
  PROBLEMS_FEATURE,
  READY_WIDE_FEATURE,
  signChallenge,
  UNDO_FEATURE,
  WIDE_FEATURES_FEATURE,
} from '@talos-app/protocol'
import { fakeClock, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it } from 'vitest'
import { BridgeFeatures, registerRelayFeature } from '../../src/core/features.ts'
import { startTestRelay, type TestRelay } from './harness.ts'
import { kit } from './helpers.ts'

let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

const names = (n: number) => Array.from({ length: n }, (_, i) => `f${String(i).padStart(2, '0')}/1`)

async function helloWith(features: string[]) {
  const clock = fakeClock()
  relay = await startTestRelay({ clock })
  const sent: Array<Record<string, unknown>> = []
  const closes: number[] = []
  const sock = relay.runtime.hub.attachBridge(
    {
      send: (t: string) => void sent.push(JSON.parse(t)),
      close: (c: number) => void closes.push(c),
      terminate: () => {},
    },
    { ip: '198.51.100.5', relayHost: 'relay.example.com' },
  )
  sock.onMessage(
    JSON.stringify({
      v: 1,
      type: 'hello',
      id: '01JBF3V7Q8K2M4N6P8R0S2T41M',
      ts: new Date(clock.now()).toISOString(),
      role: 'bridge',
      key_id: relay.bridgeKey.keyId,
      sig: await signChallenge(relay.bridgeKey.privateKey, sent[0] as never),
      client: { name: 'bridge', version: '1', features },
      agent_config_rev: 0,
    }),
  )
  await waitFor(() => sent.some((f) => f.type === 'ready') || closes.length > 0, 4000, 'an answer to the hello')
  return { sent, closes }
}

describe('the features cap', () => {
  it(`takes a bridge hello with ${FEATURES_MAX} features`, async () => {
    const { sent, closes } = await helloWith(names(FEATURES_MAX))
    expect(closes).toEqual([])
    const ready = sent.find((f) => f.type === 'ready')
    const features = (ready?.features ?? []) as string[]
    expect(features).toContain(WIDE_FEATURES_FEATURE) // the bridge learns it may send that many
    expect(features.length).toBeLessThanOrEqual(FEATURES_MAX_V1) // an older bridge reads this ready
  })

  it(`passes an app at most ${FEATURES_MAX_V1} of them, in the bridge's order, online and offline`, async () => {
    relay = await startTestRelay()
    const k = kit(relay)
    const all = names(30)
    const bridge = await k.bridge({ features: all }).connect()
    await bridge.expectFrame('ready', undefined, { direction: 'in' })
    const app = k.app()
    const ready = await app.connect()
    expect(ready.presence.features).toEqual(all.slice(0, FEATURES_MAX_V1))
    await bridge.close()
    const off = await app.expectFrame('presence', (p) => !p.bridge_online, { direction: 'in' })
    expect(off.features).toEqual(all.slice(0, FEATURES_MAX_V1))
  })

  it('a stored list longer than the app cap, read back after a redeploy, is kept whole and passed on capped', () => {
    const all = names(30)
    const state = new Map([['bridge_features', JSON.stringify({ features: all, at: '2026-11-12T00:00:00.000Z' })]])
    const store = {
      getState: (k: string) => state.get(k) ?? null,
      setState: (k: string, v: string) => void state.set(k, v),
    }
    const f = new BridgeFeatures(store as never)
    expect(f.has(all[29] as string)).toBe(true)
    expect(f.presence().features).toEqual(all.slice(0, FEATURES_MAX_V1))
  })

  it('an app whose hello lists features-64/1 gets the whole list, online and offline; the others the first 20', async () => {
    relay = await startTestRelay()
    const k = kit(relay)
    const all = names(30)
    const bridge = await k.bridge({ features: all }).connect()
    await bridge.expectFrame('ready', undefined, { direction: 'in' })
    const wide = k.app({ features: [WIDE_FEATURES_FEATURE] })
    const narrow = k.app()
    expect((await wide.connect()).presence.features).toEqual(all)
    expect((await narrow.connect()).presence.features).toEqual(all.slice(0, FEATURES_MAX_V1))
    await bridge.close()
    const offWide = await wide.expectFrame('presence', (p) => !p.bridge_online, { direction: 'in' })
    const offNarrow = await narrow.expectFrame('presence', (p) => !p.bridge_online, { direction: 'in' })
    expect(offWide.features).toEqual(all)
    expect(offNarrow.features).toEqual(all.slice(0, FEATURES_MAX_V1))
  })

  it('lists features-implied/1, and reads a bridge that lists it as having the retired features', async () => {
    const { sent, closes } = await helloWith([FEATURES_IMPLIED_FEATURE, 'search/1'])
    expect(closes).toEqual([])
    expect((sent.find((f) => f.type === 'ready')?.features ?? []) as string[]).toContain(FEATURES_IMPLIED_FEATURE)
    const state = new Map<string, string>()
    const store = {
      getState: (k: string) => state.get(k) ?? null,
      setState: (k: string, v: string) => void state.set(k, v),
    }
    const f = new BridgeFeatures(store as never)
    f.onHello([FEATURES_IMPLIED_FEATURE, 'search/1'], '2026-11-12T00:00:00.000Z')
    expect(f.has(NATIVE_ACT_FEATURE)).toBe(true)
    expect(f.has(PROBLEMS_FEATURE)).toBe(true)
    expect(f.has('memory/1')).toBe(false)
    f.onHello(['search/1'], '2026-11-12T00:00:01.000Z') // an older bridge without the marker: by name only, as before
    expect(f.has(NATIVE_ACT_FEATURE)).toBe(false)
  })
})

describe('the relay feature list past 20 (ready-64/1)', () => {
  const EXTRA = names(8).map((n) => `new-${n}`)
  const readyFeatures = async (features: string[]) => {
    const { sent, closes } = await helloWith(features)
    expect(closes).toEqual([])
    return ((sent.find((f) => f.type === 'ready')?.features ?? []) as string[]).slice()
  }

  it('21 or more reach a bridge that lists ready-64/1; an older bridge gets its first 20 unchanged, undo/1 included', async () => {
    const before = await readyFeatures(['schedules/1'])
    await (relay as TestRelay | null)?.stop()
    relay = null
    for (const f of EXTRA) registerRelayFeature(f)
    const old = await readyFeatures(['schedules/1'])
    await (relay as TestRelay | null)?.stop()
    relay = null
    const wide = await readyFeatures(['schedules/1', READY_WIDE_FEATURE])
    expect(old).toEqual(before) // registering more changes nothing for an older bridge
    expect(old).toHaveLength(FEATURES_MAX_V1)
    expect(old).toContain(UNDO_FEATURE)
    expect(wide.length).toBeGreaterThan(FEATURES_MAX_V1)
    expect(wide.slice(0, FEATURES_MAX_V1)).toEqual(old)
    for (const f of EXTRA) expect(wide).toContain(f)
    expect(new Set(wide).size).toBe(wide.length)
  })
})
