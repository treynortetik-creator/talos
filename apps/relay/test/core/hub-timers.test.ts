// The hub's timers set holds only live timers: each leaves it when it fires or is cleared, so it does not grow with every
// socket the relay has seen (it used to keep every handshake deadline and read-limiter wait until stop()).
import { fakeClock, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it } from 'vitest'
import { HubTimers } from '../../src/core/hub-helpers.ts'
import { startTestRelay, type TestRelay } from './harness.ts'
import { kit } from './helpers.ts'

let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

describe('HubTimers', () => {
  it('after N fire and N clear cycles the set is empty, and stop clears what is still pending', () => {
    const clock = fakeClock('2025-03-04T05:06:07.000Z')
    const t = new HubTimers(clock)
    let fired = 0
    for (let i = 0; i < 200; i++) t.later(() => void fired++, 1000)
    expect(t.size).toBe(200)
    clock.advance(1000)
    expect(fired).toBe(200)
    expect(t.size).toBe(0)
    for (let i = 0; i < 200; i++) t.cancel(t.later(() => void fired++, 1000))
    expect(t.size).toBe(0)
    clock.advance(1000)
    expect(fired).toBe(200)
    t.later(() => void fired++, 1000)
    t.clearAll()
    clock.advance(1000)
    expect(fired).toBe(200)
    expect(t.size).toBe(0)
  })
})

describe('the hub (real relay)', () => {
  it('opening and closing many app sockets leaves no timer behind', async () => {
    relay = await startTestRelay()
    const hub = relay.runtime.hub as unknown as { timers: HubTimers }
    const k = kit(relay)
    for (let i = 0; i < 25; i++) {
      const a = await k.connectedApp()
      await a.close()
    }
    await waitFor(() => hub.timers.size === 0, 5000, 'every handshake deadline cleared')
    expect(hub.timers.size).toBe(0)
  })
})
