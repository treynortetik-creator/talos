// The ping rate each socket gets. A phone keeps the radio asleep with a 25 s ping (it checks the link at once when the app opens,
// the network changes or the owner sends). A 5 s ping goes only to a desktop page whose hello lists keepalive-late/1 (it forgives a
// timer a hidden tab runs late); an older page, and every bridge, get 25 s. The relay reads the platform the page names in its
// hello (ios, android, desktop) and its features, and advertises that rate in `ready` and pings at it.
import { fakeClock, t, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEAD_MS } from '../../src/core/hub-types.ts'
import { startTestRelay, type TestRelay } from './harness.ts'
import { advance, kit } from './helpers.ts'

vi.setConfig({ testTimeout: t(30_000) })

let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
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
