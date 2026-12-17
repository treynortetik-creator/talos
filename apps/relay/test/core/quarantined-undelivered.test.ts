// A message whose stored frame no longer opens (quarantined in the outbox) is not waiting for the Mac: it must not drive
// the day-6 "wake your Mac" push, and the owner is told at the sweep that it was not delivered (#1597).
import { fakeClock, sleep, t } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startTestRelay, type TestRelay } from './harness.ts'
import { advance, kit, silentBridge } from './helpers.ts'

vi.setConfig({ testTimeout: t(30_000) })
const DAY = 86_400_000
const SUB = { endpoint: 'https://push.example.com/send/q', keys: { p256dh: 'a', auth: 'b' } }
let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

describe('a quarantined owner message', () => {
  it('does not drive the day-6 warning and is reported not_delivered at the sweep', async () => {
    const c = fakeClock(new Date().toISOString())
    relay = await startTestRelay({ clock: c })
    relay.runtime.store.putSub(SUB)
    const k = kit(relay)
    const a = await k.connectedApp({ visible: false })
    const b = await silentBridge(relay, relay.bridgeKey)
    const sent = await a.sendMessage('general', 'quarantine me')
    await b.reaches('message', sent.id, 1)
    const db = relay.runtime.store.db
    const row = db
      .prepare('select e.seq, e.body from core_events e join core_outbox o on o.seq = e.seq where o.frame_id = ?')
      .get(sent.id) as { seq: number; body: Buffer }
    const bad = Buffer.from(row.body)
    bad[bad.length - 1] = (bad[bad.length - 1] as number) ^ 0xff
    db.prepare('update core_events set body = ? where seq = ?').run(bad, row.seq)
    await advance(c, 5_000, 1_000)
    const q = db.prepare('select quarantined_at from core_outbox where frame_id = ?').get(sent.id) as {
      quarantined_at: number | null
    }
    expect(q.quarantined_at).not.toBeNull()
    const cm = db.prepare("select key from core_dedup where seq = ? and key glob 'cm:*'").get(row.seq) as {
      key: string
    }
    c.set(c.now() + 6 * DAY + 3_600_000)
    relay.runtime.hub.sweep()
    await sleep(t(200))
    const warned = relay.transport.sent
      .map((s) => s.payload.notification.body)
      .filter((x) => x.includes('Your messages have not reached'))
    expect(warned).toHaveLength(0)
    // the sweep at the end of the buffer reports it
    c.set(c.now() + 2 * DAY)
    relay.runtime.hub.sweep()
    await sleep(t(200))
    expect(relay.runtime.store.seen(`nd:${sent.id}`)).toBeDefined()
    expect(relay.runtime.store.getMeta(cm.key.slice(3)).receipt).toBe('not_delivered')
  })
})
