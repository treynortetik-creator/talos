// The bridge's hello features (features-cap.ts): never more than an older relay reads unless the relay said it reads more,
// and the retired ones left out only for a relay that reads the marker.
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  BROWSER_CLICK_MODS_FEATURE,
  BROWSER_VIEW_FEATURE,
  bridgeHasFeature,
  FEATURES_IMPLIED_FEATURE,
  FEATURES_MAX,
  FEATURES_MAX_V1,
  HelloBridgeFrame,
  helloFeatures,
  helloNeedsResend,
  IMPLIED_BRIDGE_FEATURES,
  NATIVE_ACT_FEATURE,
  PROBLEMS_FEATURE,
  READY_WIDE_FEATURE,
  RELAY_FEATURES_V1,
  readyFeaturesFor,
  SESSION_TURN_THREAD_FEATURE,
  SIGNIN_CARD_FEATURE,
  THREAD_TRACE_PAGE_FEATURE,
  TURN_PUSH_FEATURE,
  WIDE_FEATURES_FEATURE,
} from '../src/index.ts'

const names = (n: number) => Array.from({ length: n }, (_, i) => `f${String(i).padStart(2, '0')}/1`)
/** Today's 20: the retired two among them, as the bridge lists them. */
const today = [...names(18).slice(0, 3), NATIVE_ACT_FEATURE, ...names(18).slice(3), PROBLEMS_FEATURE]
const STEP1 = [WIDE_FEATURES_FEATURE] // the relay of 5367f571
const STEP2 = [WIDE_FEATURES_FEATURE, FEATURES_IMPLIED_FEATURE]

/** The relay's bridge hello before the widening: features at most 20, the whole hello refused over it. */
const OldHello = HelloBridgeFrame.extend({
  client: HelloBridgeFrame.shape.client.extend({ features: z.array(z.string().max(40)).max(20).optional() }),
})
const hello = (features: string[]) => ({
  v: 1,
  type: 'hello',
  id: '01JBF3V7Q8K2M4N6P8R0S2T41M',
  ts: '2026-11-12T00:00:00.000Z',
  role: 'bridge',
  key_id: '0123456789abcdef',
  sig: 'A'.repeat(86),
  client: { name: 'bridge', version: '1', features },
  agent_config_rev: 0,
})

describe('helloFeatures', () => {
  it('an old relay (max 20) takes the hello while the bridge sends 20 or fewer, and refuses a 21st', () => {
    expect(OldHello.safeParse(hello(helloFeatures(today, null))).success).toBe(true)
    expect(OldHello.safeParse(hello(helloFeatures(names(30), null))).success).toBe(true) // cut to 20
    expect(helloFeatures(names(30), null)).toEqual(names(20)) // the first ones: most important first
    expect(OldHello.safeParse(hello(names(21))).success).toBe(false) // why the cut exists
    expect(HelloBridgeFrame.safeParse(hello(names(21))).success).toBe(true)
  })

  it(`sends up to ${FEATURES_MAX} only to a relay that listed ${WIDE_FEATURES_FEATURE}`, () => {
    expect(helloFeatures(names(30), STEP1)).toEqual(names(30))
    expect(helloFeatures(names(70), STEP1)).toHaveLength(FEATURES_MAX)
    expect(helloFeatures(names(30), ['bridge-standby/1'])).toHaveLength(FEATURES_MAX_V1)
  })

  it('leaves the retired ones out only for a relay that reads the marker, and the marker stands for them', () => {
    expect(helloFeatures(today, STEP1)).toEqual(today) // the relay of step 1 still checks them by name
    const two = helloFeatures(today, STEP2)
    expect(two[0]).toBe(FEATURES_IMPLIED_FEATURE)
    for (const f of IMPLIED_BRIDGE_FEATURES) {
      expect(two).not.toContain(f)
      expect(bridgeHasFeature(two, f)).toBe(true)
    }
    expect(two).toHaveLength(today.length - IMPLIED_BRIDGE_FEATURES.length + 1)
    expect(bridgeHasFeature([FEATURES_IMPLIED_FEATURE], 'f00/1')).toBe(false) // it implies only the retired ones
  })
})

describe('helloNeedsResend', () => {
  it('not for a first hello that already carries everything, by name', () => {
    expect(helloNeedsResend(today, helloFeatures(today, null), STEP2)).toBe(false)
    expect(helloNeedsResend(today, helloFeatures(today, null), STEP1)).toBe(false)
  })
  it('when the first hello was cut and the relay takes more', () => {
    expect(helloNeedsResend(names(30), helloFeatures(names(30), null), STEP1)).toBe(true)
    expect(helloNeedsResend(names(30), helloFeatures(names(30), null), [])).toBe(false) // an old relay: 20 is all it reads
  })
  it('when the hello leaned on the marker and this relay does not read it (a rollback)', () => {
    expect(helloNeedsResend(today, helloFeatures(today, STEP2), STEP1)).toBe(true)
    expect(helloNeedsResend(today, helloFeatures(today, STEP2), STEP2)).toBe(false)
  })
})

const BROWSER_EXTRAS_FOR_APP = [BROWSER_VIEW_FEATURE, BROWSER_CLICK_MODS_FEATURE, THREAD_TRACE_PAGE_FEATURE]
const V1_TWENTY = [
  'schedules/1',
  'schedules/2',
  'heartbeat/1',
  'config-propose/1',
  'custom-themes/1',
  'needs-you/1',
  'quiet-lines/1',
  'bridge-standby/1',
  'features-64/1',
  'features-implied/1',
  'health/1',
  'problems/1',
  'share/1',
  'term-view/1',
  'term-type/1',
  'term-shell/1',
  'agents/1',
  'thread-sessions/1',
  'usage-as-of/1',
  'undo/1',
]

describe('readyFeaturesFor', () => {
  it('RELAY_FEATURES_V1 is the twenty an older bridge was told, by name and in order', () => {
    expect([...RELAY_FEATURES_V1]).toEqual(V1_TWENTY)
    expect(RELAY_FEATURES_V1).toHaveLength(FEATURES_MAX_V1)
  })
  it('an older reader gets the V1 ones the relay has, in V1 order, whatever order the relay registered them in', () => {
    const relay = ['new/1', ...[...V1_TWENTY].reverse(), 'newer/1']
    expect(readyFeaturesFor(relay, [], false)).toEqual(V1_TWENTY)
    expect(readyFeaturesFor(relay, names(25), false)).toEqual(V1_TWENTY)
    expect(readyFeaturesFor(V1_TWENTY.slice(0, 19), [], false)).toEqual(V1_TWENTY.slice(0, 19))
  })
  it('a bridge that lists ready-64/1 gets the V1 ones first, then the rest in the relay order', () => {
    const relay = ['new/1', ...V1_TWENTY, 'newer/1']
    expect(readyFeaturesFor(relay, ['x/1', READY_WIDE_FEATURE], false)).toEqual([...V1_TWENTY, 'new/1', 'newer/1'])
  })
  it('an app that lists features-64/1 gets the same; one that does not gets the V1 ones only', () => {
    const relay = ['new/1', ...V1_TWENTY]
    expect(readyFeaturesFor(relay, [WIDE_FEATURES_FEATURE], true)).toEqual([
      ...V1_TWENTY,
      'new/1',
      ...BROWSER_EXTRAS_FOR_APP,
    ])
    expect(readyFeaturesFor(relay, [READY_WIDE_FEATURE], true)).toEqual(V1_TWENTY.concat(BROWSER_EXTRAS_FOR_APP))
    expect(readyFeaturesFor(relay, [], true)).toEqual(V1_TWENTY.concat(BROWSER_EXTRAS_FOR_APP))
  })
  it('the gated extras follow, once, for the bridge that lists their gate', () => {
    const got = readyFeaturesFor(V1_TWENTY, [TURN_PUSH_FEATURE, READY_WIDE_FEATURE], false)
    expect(got.slice(0, 20)).toEqual(V1_TWENTY)
    expect(got.slice(20)).toEqual([TURN_PUSH_FEATURE, SIGNIN_CARD_FEATURE])
  })
  it('never more than FEATURES_MAX', () => {
    expect(readyFeaturesFor(names(80), [READY_WIDE_FEATURE], false).length).toBeLessThanOrEqual(FEATURES_MAX)
    expect(readyFeaturesFor([...V1_TWENTY, ...names(80)], [READY_WIDE_FEATURE], false)).toHaveLength(FEATURES_MAX)
  })
})

describe('SESSION_TURN_THREAD_FEATURE (R3-1, #1544)', () => {
  const relay = [...RELAY_FEATURES_V1]
  it('is named in ready only to a bridge whose hello lists it, never to one that does not, wide or not', () => {
    expect(readyFeaturesFor(relay, [READY_WIDE_FEATURE, SESSION_TURN_THREAD_FEATURE], false)).toContain(
      SESSION_TURN_THREAD_FEATURE,
    )
    expect(readyFeaturesFor(relay, [SESSION_TURN_THREAD_FEATURE], false)).toContain(SESSION_TURN_THREAD_FEATURE)
    expect(readyFeaturesFor(relay, [READY_WIDE_FEATURE], false)).not.toContain(SESSION_TURN_THREAD_FEATURE)
  })
  it('never reaches an app list, where an older page would read it', () => {
    expect(readyFeaturesFor(relay, [WIDE_FEATURES_FEATURE], true)).not.toContain(SESSION_TURN_THREAD_FEATURE)
  })
})
