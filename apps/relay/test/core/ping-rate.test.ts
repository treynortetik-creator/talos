// The ping rate each socket gets. A phone keeps the radio asleep with a 25 s ping (it checks the link at once when the app opens,
// the network changes or the owner sends). A 5 s ping goes only to a desktop page whose hello lists keepalive-late/1 (it forgives a
// timer a hidden tab runs late); an older page, and every bridge, get 25 s. The relay reads the platform the page names in its
// hello (ios, android, desktop) and its features, and advertises that rate in `ready` and pings at it.
import { fakeClock, t, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEAD_MS,
  KEEPALIVE_LATE_FEATURE,
  LEGACY_PING_MS,
  PING_MS,
  PING_MS_PHONE,
  pingMsForPlatform,
} from '../../src/core/hub-types.ts'
import { startTestRelay, type TestRelay } from './harness.ts'
import { advance, kit } from './helpers.ts'

vi.setConfig({ testTimeout: t(30_000) })

let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

describe('which platforms get which rate', () => {
  it.each([
    ['ios', PING_MS_PHONE],
    ['android', PING_MS_PHONE],
    ['desktop', LEGACY_PING_MS], // an older page: no late-tick rule, so no 5 s
    ['web', PING_MS_PHONE], // a client that did not say what it is: the slow, quiet rate
    ['', PING_MS_PHONE],
  ])('%j without the feature gets %i ms', (platform, ms) => {
    expect(pingMsForPlatform(platform)).toBe(ms)
  })

  it.each([
    ['desktop', PING_MS],
    ['ios', PING_MS_PHONE], // a phone keeps the slow rate whatever it lists
    ['android', PING_MS_PHONE],
  ])('%j with the feature gets %i ms', (platform, ms) => {
    expect(pingMsForPlatform(platform, ['keepalive-late/1'])).toBe(ms)
  })

  it('the feature name is the one the web client sends', () => {
    expect(KEEPALIVE_LATE_FEATURE).toBe('keepalive-late/1')
  })

  it('the two rates are the ones the docs and the clients assume (5 s and 25 s)', () => {
    expect(PING_MS).toBe(5_000)
    expect(PING_MS_PHONE).toBe(25_000)
    expect(LEGACY_PING_MS).toBe(25_000)
  })
})

describe('ready advertises the socket own rate', () => {
  it.each([
    ['ios', 25_000],
    ['android', 25_000],
    ['desktop', 25_000], // an older page that does not list keepalive-late/1
    ['test', 25_000], // an unknown platform
  ])('an app that says %j without the feature is told ping_ms %i', async (platform, ms) => {
    relay = await startTestRelay()
    const app = kit(relay).app({ platform })
    const ready = await app.connect()
    expect(ready.policy.ping_ms).toBe(ms)
  })

  it('a desktop app that lists keepalive-late/1 is told 5 s', async () => {
    relay = await startTestRelay()
    const app = kit(relay).app({ platform: 'desktop', features: ['keepalive-late/1'] })
    const ready = await app.connect()
    expect(ready.policy.ping_ms).toBe(5_000)
  })

  it('a phone that lists keepalive-late/1 is still told 25 s', async () => {
    relay = await startTestRelay()
    const app = kit(relay).app({ platform: 'ios', features: ['keepalive-late/1'] })
    const ready = await app.connect()
    expect(ready.policy.ping_ms).toBe(25_000)
  })

  it('the Mac bridge (its hello lists no such feature) is told 25 s', async () => {
    relay = await startTestRelay()
    const bridge = kit(relay).bridge()
    await bridge.connect()
    const ready = await bridge.expectFrame('ready', undefined, { direction: 'in' })
    expect(ready.policy.ping_ms).toBe(25_000)
  })
})

describe('the relay pings each socket at its own rate', () => {
  it('in 100 s a desktop app that lists the feature gets a ping every 5 s, a phone every 25 s, and the bridge every 5 s (its ping tick)', async () => {
    const c = fakeClock(new Date().toISOString())
    relay = await startTestRelay({ clock: c })
    const k = kit(relay)
    const desktop = await k.connectedApp({ platform: 'desktop', features: ['keepalive-late/1'] })
    const phone = await k.connectedApp({ platform: 'ios' })
    const bridge = await k.bridge().connect()
    await advance(c, 100_000, 5_000)
    await waitFor(() => desktop.rec.of('ping', 'in').length >= 20, t(5000), 'the desktop pings')
    expect(desktop.rec.of('ping', 'in')).toHaveLength(20)
    expect(phone.rec.of('ping', 'in')).toHaveLength(4)
    expect(bridge.rec.of('ping', 'in')).toHaveLength(20)
  })

  it('a phone that answers stays connected over minutes', async () => {
    const c = fakeClock(new Date().toISOString())
    relay = await startTestRelay({ clock: c })
    const phone = await kit(relay).connectedApp({ platform: 'android' })
    await advance(c, 5 * 60_000, 5_000)
    expect(phone.connected).toBe(true)
  })

  it('a phone that goes silent is still closed at DEAD_MS, on the relay clock, not later for being pinged rarely', async () => {
    const c = fakeClock(new Date().toISOString())
    relay = await startTestRelay({ clock: c })
    const k = kit(relay)
    const phone = await k.connectedApp({ platform: 'ios' })
    phone.ws?.removeAllListeners('message') // nothing answers any more
    await advance(c, DEAD_MS - 10_000, 5_000)
    expect(phone.connected).toBe(true)
    await advance(c, 20_000, 5_000)
    await waitFor(() => !phone.connected, t(3000), 'a silent phone dropped')
  })
})
