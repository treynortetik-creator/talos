// D11, relay part: the bridge's beat carries free disk bytes; the watchdog pushes `disk_low` once per episode, holds it
// through the quiet window, and /api/status still parses for an older web client (no new enum value).
import type { HealthBeatT } from '@talos-app/protocol'
import { type FakeBridge, fakeClock, sleep, t, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_AGENT_CONFIG } from '../../src/core/default-config.ts'
import { startTestRelay, type TestRelay } from './harness.ts'
import { advance, kit } from './helpers.ts'

vi.setConfig({ testTimeout: t(30_000) }) // a test whose waits add up higher (the relay and sockets it starts, each testkit wait at x3) says so itself
const SUB = { endpoint: 'https://push.example.com/send/disk', keys: { p256dh: 'a', auth: 'b' } }
const START = '2026-10-31T15:00:00.000Z' // UTC is the default timezone, no quiet window
const GB = 1024 ** 3

let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

const beatOf = (free: number | undefined): HealthBeatT => ({
  bridge: { version: '0.4.1', started_at: START },
  mod: { state: 'alive', last_seen: START, expected: true },
  tts: true,
  sqlite: { fts5: true },
  ...(free !== undefined ? { disk_free_bytes: free } : {}),
})

async function world(clock: ReturnType<typeof fakeClock>) {
  relay = await startTestRelay({ clock })
  const r = relay
  r.runtime.store.putSub(SUB)
  const k = kit(r)
  const app = await k.connectedApp({ visible: false })
  const bridge = await k
    .bridge({ pinnedDevices: { [app.device.deviceId]: app.device.publicJwk }, autoReply: false })
    .connect()
  return { r, app, bridge }
}
const bodies = (r: TestRelay) => r.transport.sent.map((s) => s.payload.notification.body)
// the relay takes the beat on a real socket: a ping answered after it means the relay has handled it, before the fake clock moves on
const beat = async (b: FakeBridge, free: number | undefined) => {
  b.send({ type: 'health.beat', beat: beatOf(free) })
  const nonce = `after-${Math.random().toString(36).slice(2, 10)}`
  b.send({ type: 'ping', nonce })
  await b.expectFrame('pong', (f) => f.nonce === nonce, { direction: 'in' })
}

describe('D11 disk_low', () => {
  it(
    'under the line: one push with fixed text to /settings/health; not repeated while low',
    async () => {
      const clock = fakeClock(START)
      const { r, bridge } = await world(clock)
      await beat(bridge, 500 * 1024 ** 2)
      await advance(clock, 20_000)
      await waitFor(() => bodies(r).length === 1, 5000, 'disk_low')
      expect(bodies(r)[0]).toBe(`${DEFAULT_AGENT_CONFIG.agent.name}'s Mac disk is nearly full`)
      expect(r.transport.sent[0]?.payload.notification.navigate).toBe('/settings/health')
      expect(JSON.stringify(r.transport.sent[0]?.payload)).not.toContain(String(500 * 1024 ** 2)) // no byte count
      for (let i = 0; i < 4; i++) {
        await beat(bridge, (400 - i) * 1024 ** 2)
        await advance(clock, 60_000)
      }
      await sleep(t(200)) // timing-ok: negative window, from the first push seen and the last beat handled: still one push
      await vi.waitFor(() => expect(bodies(r)).toHaveLength(1), { timeout: t(10_000) })
    },
    t(90_000),
  )

  it(
    'held by the quiet window; sent when it ends if the disk is still low',
    async () => {
      const clock = fakeClock('2026-10-31T06:50:00.000Z')
      const { r, app, bridge } = await world(clock)
      bridge.send({
        type: 'config.sync',
        config: { ...DEFAULT_AGENT_CONFIG, rev: 1, quiet_window: { start: '22:00', end: '07:00' } },
        rev: 1,
      })
      await waitFor(() => app.rec.frames.some((x) => x.raw.type === 'config.sync'), 3000, 'config')
      await beat(bridge, 1 * GB)
      await advance(clock, 5 * 60_000) // 06:55, inside the window
      await sleep(t(200)) // timing-ok: negative window, from the last beat handled and the clock stepped past it
      expect(r.transport.sent).toHaveLength(0)
      await beat(bridge, 1 * GB)
      await advance(clock, 6 * 60_000) // 07:01, window over
      await waitFor(() => bodies(r).length === 1, 5000, 'held disk_low')
    },
    t(65_000),
  )
})
