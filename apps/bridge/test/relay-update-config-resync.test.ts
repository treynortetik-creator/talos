// The Mac updates first and then asks for the relay's update, so ONE bridge process meets the old relay and then the new one. The old
// relay stored the config without the settings it did not know, and that copy is all the new relay has until the Mac sends it again.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { fakeClock, t } from '@talos-app/testkit'
import { type Harness, sleep, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(40_000))
let h: Harness
let clock: ReturnType<typeof fakeClock>
afterEach(async () => h?.stop())

const OLD = ['schedules/1', 'schedules/2', 'features-64/1', 'features-implied/1', 'thread-sessions/1']
const syncs = () => h.relay.rec.of('config.sync', 'from_bridge').length
const readies = () => h.relay.rec.of('ready', 'to_bridge').length

/** The relay goes away and comes back, as whatever `next` says it is now; then several polls pass. */
async function relayBack(next: { relayFeatures?: string[]; relayVersion?: string } = {}) {
  const was = readies()
  Object.assign((h.relay as unknown as { opts: object }).opts, next)
  h.relay.dropBridge()
  await waitFor(() => h.bridge.client?.connected === false, t(5_000), 'the bridge sees the drop')
  clock.advance(10_000) // past the wait before a new try
  await waitFor(() => readies() > was && h.bridge.client?.connected === true, t(15_000), 'the bridge back on the relay')
  for (let i = 0; i < 4; i++) {
    clock.advance(5_000)
    await sleep(20)
  }
}

test('a relay that was updated under a running bridge gets the whole config again', async () => {
  clock = fakeClock()
  h = await startHarness({ clock, relay: { relayFeatures: OLD }, bridge: { random: () => 0 } })
  expect(syncs()).toBe(1)
  await relayBack({ relayFeatures: [...OLD, 'newer-relay/1'] })
  expect(syncs()).toBe(2)
  await relayBack() // the updated relay again: it has the config now
  expect(syncs()).toBe(2)
})

test('an update that only changes the version (a new setting, no new feature) gets the config again', async () => {
  clock = fakeClock()
  h = await startHarness({
    clock,
    relay: { relayFeatures: OLD, relayVersion: '1.0.0' },
    bridge: { random: () => 0 },
  })
  await relayBack()
  expect(syncs()).toBe(1)
  await relayBack({ relayVersion: '1.0.1' })
  expect(syncs()).toBe(2)
  await relayBack()
  expect(syncs()).toBe(2)
})
