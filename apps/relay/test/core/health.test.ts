import { type HealthBeatT, HealthStatus } from '@talos-app/protocol'
import { fakeClock, sleep, t, waitFor } from '@talos-app/testkit'
import { afterEach, expect, it, vi } from 'vitest'
import { startTestRelay, type TestRelay } from './harness.ts'
import { advanceHeard, kit } from './helpers.ts'

vi.setConfig({ testTimeout: t(60_000) })

const SUB = { endpoint: 'https://push.example.com/send/health', keys: { p256dh: 'a', auth: 'b' } }
const START = '2026-10-29T12:00:00.000Z'

let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
})
const beatOf = (over: Partial<HealthBeatT> = {}): HealthBeatT => ({
  bridge: { version: '0.4.1', started_at: START },
  mod: { state: 'alive', last_seen: START, expected: true },
  tts: true,
  sqlite: { fts5: true },
  ...over,
})

it('reports the last Mac health check to the signed-in owner', async () => {
  relay = await startTestRelay()
  const r = relay
  r.runtime.store.putSub(SUB)
  const bridge = await kit(r).bridge().connect()
  bridge.send({ type: 'health.beat', beat: beatOf() })
  await waitFor(() => r.runtime.store.getState('health_beat') !== null, 3000, 'beat stored')
  const res = await fetch(`${r.httpBase}/api/status`, { headers: r.appHeaders })
  const body = await res.json()
  const parsed = HealthStatus.parse(body)
  expect(parsed.relay_ok).toBe(true)
  expect(parsed.bridge.online).toBe(true)
  expect(parsed.mod.state).toBe('alive')
  expect(parsed.push.subscriptions).toBe(1)
  expect(parsed.beat?.tts).toBe(true)
  expect(body).not.toHaveProperty('beat.bridge')
})

it('stores each beat once and counts mod_quiet from the first live beat after restart', async () => {
  const beat = beatOf({ mod: { state: 'quiet', last_seen: START, expected: true } })
  const world = async (clock: ReturnType<typeof fakeClock>, dir?: string) => {
    const r = await startTestRelay({ clock, dir })
    relay = r
    r.runtime.store.putSub(SUB)
    const app = await kit(r).connectedApp({ visible: true })
    const pinnedDevices = { [app.device.deviceId]: app.device.publicJwk }
    return { r, bridge: await kit(r).bridge({ pinnedDevices, autoReply: false }).connect() }
  }
  const first = await world(fakeClock(START))
  first.bridge.send({ type: 'health.beat', beat })
  await waitFor(() => first.r.runtime.store.getState('health_beat') !== null, 3000, 'beat stored')
  await first.r.stopKeepData()
  const clock = fakeClock(new Date(Date.parse(START) + 11 * 60_000).toISOString())
  const { r, bridge } = await world(clock, first.r.dir)
  const bodies = () => r.transport.sent.map((s) => s.payload.notification.body)
  const writes = vi.spyOn(r.runtime.store, 'setState')
  bridge.send({ type: 'health.beat', beat })
  await vi.waitFor(() => expect(writes).toHaveBeenCalledWith('health_beat', expect.any(String)))
  expect(writes.mock.calls.map(([k]) => k).filter((k) => k.startsWith('health_beat'))).toEqual(['health_beat'])
  await advanceHeard(clock, 10 * 60_000, [r])
  expect(r.transport.sent).toHaveLength(0)
  await advanceHeard(clock, 60_000, [r])
  await waitFor(() => bodies().length === 1, 5000, 'mod_quiet')
  expect(bodies()[0]).toContain('No status updates from ')
  await advanceHeard(clock, 20 * 60_000, [r])
  await sleep(60) // timing-ok: negative window: a second mod_quiet push must not follow
  await vi.waitFor(() => expect(bodies()).toHaveLength(1), { timeout: t(10_000) })
})
