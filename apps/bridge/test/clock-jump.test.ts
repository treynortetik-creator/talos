// A clock jump through the helpers must not leave the bridge off the relay: its redial timer is on the same fake clock.
import { afterEach, describe, expect, test } from 'bun:test'
import { fakeClock } from '@talos-app/testkit'
import { advanceSteps, type Harness, pastClaimDeadline, startHarness } from './helpers.ts'

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

async function start() {
  const clock = fakeClock(new Date().toISOString())
  h = await startHarness({ clock, bridge: { random: () => 0.5 } })
  return { clock, hh: h }
}
const hellos = (hh: Harness) =>
  hh.relay.frames.filter((r) => r.direction === 'from_bridge' && r.frame.type === 'hello').length

describe('a fake clock jump', () => {
  test('past the claim deadline keeps the link: no drop, no second dial', async () => {
    const { clock, hh } = await start()
    await pastClaimDeadline(clock)
    expect(hh.bridge.client?.connected).toBe(true)
    expect(hellos(hh)).toBe(1)
  })

  test('on a link cut just before it, returns with the bridge back', async () => {
    const { clock, hh } = await start()
    hh.relay.kickBridge(1001)
    // far less than the first backoff step: only the helper's own ticking can bring the bridge back
    await advanceSteps(clock, 100, 10) // ten short real pauses, so the close is read inside the call
    expect(hh.bridge.client?.connected).toBe(true)
    expect(hellos(hh)).toBe(2)
  })
})
