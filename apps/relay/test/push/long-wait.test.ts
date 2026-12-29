import { createDeviceKey } from '@talos-app/protocol'
import { buildCard, fakeClock, mkFrame, t, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startTestRelay } from '../core/harness.ts'
import { silentBridge } from '../core/helpers.ts'
import { startFakeApns, testKey } from '../helpers/fake-apns.ts'

vi.setConfig({ testTimeout: t(60_000) })
const key = testKey()
const MIN = 60_000
const HOUR = 60 * MIN
const BUSY = { status: 503, reason: 'ServiceUnavailable' }

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

async function rig() {
  const fake = await startFakeApns(key.publicKey)
  cleanups.push(() => fake.close())
  const clock = fakeClock('2026-10-31T09:00:00.000Z')
  const env = {
    APNS_KEY_ID: 'KEYID12345',
    APNS_TEAM_ID: 'TEAMID1234',
    APNS_KEY_P8: key.p8,
    APNS_BUNDLE_ID: 'com.example.talos',
  }
  const r = await startTestRelay({ clock, env, apnsAuthority: () => fake.url })
  cleanups.push(() => r.stop())
  const store = r.runtime.store
  const dev = await createDeviceKey()
  r.relay.services.db
    .prepare(
      'insert into auth_devices (id, name, pubkey_jwk, binding, pinned, revoked, created_at) values (?, ?, ?, ?, 1, 0, ?)',
    )
    .run(dev.deviceId, 'phone', JSON.stringify(dev.publicJwk), 'b', clock.now())
  store.putPushDevice({ deviceId: dev.deviceId, token: 'a'.repeat(64), env: 'sandbox' })
  store.putSub({ endpoint: 'https://push.example/one', keys: { p256dh: 'a', auth: 'b' } })
  return { r, store, clock, fake }
}

const tried = (mark: string | null, now: number) => mark === null || Number(mark.split(':')[1]) > now + MIN
describe('a card Apple refuses for longer than the quick tries', () => {
  it('is tried every hour while it is open, reaches the phone once, and never after it was answered', async () => {
    for (const answered of [false, true]) {
      const x = await rig()
      x.fake.replyAll(BUSY)
      // The relay can retry without another card from the Mac.
      const b = await silentBridge(x.r, x.r.bridgeKey)
      const at = (ms: number) => new Date(x.clock.now() + ms).toISOString()
      const card = buildCard({ thread_id: 'general', created_at: at(0), expires_at: at(24 * HOUR) })
      b.send(mkFrame('card.create', { card }))
      const sends = () => x.fake.requests.filter((q) => JSON.stringify(q.body).includes(card.id)).length
      const owed = () => x.store.getState(`needs_you_owed:${card.id}`)
      await waitFor(() => owed() !== null, t(5000), 'the refused first push')
      const hours = async (n: number) => {
        for (let i = 0; i < n * 60; i++) {
          const due = !tried(owed(), x.clock.now())
          x.clock.advance(MIN)
          await new Promise((res) => setImmediate(res)) // the look that began ends before the next minute
          if (due) await waitFor(() => tried(owed(), x.clock.now()), t(5000), 'the next try')
        }
      }
      await hours(4)
      expect(sends()).toBe(5 + 3) // at once, after 1, 2, 4 and 8 minutes, then every hour
      x.fake.replyAll({ status: 200 })
      if (answered) x.store.setCardState(card.id, { state: 'resolved' })
      await hours(5)
      expect(sends()).toBe(8 + (answered ? 0 : 1))
      expect(owed()).toBeNull()
      expect(x.r.transport.sent.filter((s) => s.payload.talos.card_id === card.id)).toHaveLength(1)
    }
  })
})
