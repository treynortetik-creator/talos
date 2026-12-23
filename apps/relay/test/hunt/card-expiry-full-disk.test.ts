// A timer that writes to the database with nothing around it, the card-expiry one first. On a full volume that write throws, a
// throw in a timer is an uncaught exception, and the relay's fatal handler exits. At the next start the card is past its time,
// so its timer fires at once and the relay exits again, until somebody frees space.
import { fakeClock, t, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_AGENT_CONFIG } from '../../src/core/default-config.ts'
import { startTestRelay, type TestRelay } from '../core/harness.ts'
import { kit } from '../core/helpers.ts'

vi.setConfig({ testTimeout: t(50_000) })
const HOUR = 3_600_000
let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

/** Every write to `table` fails the way a full volume makes it fail, until the returned function is called. */
function fullDisk(r: TestRelay, table: string, op: 'insert' | 'update' | 'delete'): () => void {
  const { db } = r.runtime.store
  db.exec(
    `create temp trigger full_disk before ${op} on ${table} begin select raise(abort, 'database or disk is full'); end`,
  )
  return () => db.exec('drop trigger full_disk')
}

const schedulerHealth = () => ({
  state: 'ok',
  adapter: { id: 'fake', version: null, api: null },
  tz: 'UTC',
  host_label: 'Example Mac',
  session_runner: 'talos',
  paused_all: false,
  headless: 'ok',
  tick_age_s: 1,
  issues: [],
  checked_at: new Date().toISOString(),
})

async function world() {
  const clock = fakeClock(new Date().toISOString())
  relay = await startTestRelay({ clock })
  const r = relay
  const k = kit(r)
  const app = await k.connectedApp({ visible: false })
  const bridge = await k
    .bridge({ pinnedDevices: { [app.device.deviceId]: app.device.publicJwk }, autoReply: false })
    .connect()
  const card = bridge.createCard({ thread_id: 'general', title: 'Send the email' }) // lives a day
  await app.expectFrame('card.create', (f) => f.card.id === card.id)
  const state = () => r.runtime.store.getCard(card.id)?.state
  return { clock, r, app, bridge, card, state }
}

describe('a card that expires while the database takes no writes', () => {
  for (const [table, op] of [
    ['core_cards', 'update'],
    ['core_events', 'insert'],
  ] as const) {
    it(`${op} on ${table} fails: the timer throws nothing, and the card expires and is told once writes work`, async () => {
      const { clock, r, card, state } = await world()
      const freed = fullDisk(r, table, op)
      clock.set(clock.now() + 25 * HOUR)
      expect(() => clock.advance(0)).not.toThrow() // in the real relay a throw here ends the process
      expect(state()).toBe('pending') // the state and its update stand or fall together
      freed()
      clock.advance(2 * 60_000)
      expect(state()).toBe('expired')
      // stored for the apps, once (the day-long jump ended the app's own socket)
      const told = r.runtime.store.appEventsAfter(0, 100).filter((f) => f.type === 'card.update')
      expect(told).toMatchObject([{ card_id: card.id, state: 'expired' }])
    })
  }

  it('a relay that starts with an overdue card and a full disk stays up', async () => {
    const { clock, r, bridge, state } = await world()
    await bridge.close()
    r.runtime.hub.stop()
    clock.set(clock.now() + 25 * HOUR)
    fullDisk(r, 'core_cards', 'update')
    r.runtime.hub.start()
    expect(() => clock.advance(0)).not.toThrow()
    expect(state()).toBe('pending')
  })

  it('a card row that no longer opens does not end the relay, and another card still expires', async () => {
    const { clock, r, bridge, card } = await world()
    const other = bridge.createCard({ thread_id: 'general', title: 'Another one' })
    await waitFor(() => r.runtime.store.getCard(other.id)?.state === 'pending', 5000, 'the second card')
    r.runtime.store.db.prepare("update core_cards set card = x'00' where card_id = ?").run(card.id)
    clock.set(clock.now() + 25 * HOUR)
    expect(() => clock.advance(0)).not.toThrow()
    expect(r.runtime.store.getCard(other.id)?.state).toBe('expired')
  })
})

describe('the other places that write with nothing around them', () => {
  // Presence (the socket) and the health status (GET /api/status) both say when the Mac was last there.
  const lastSeen = async (r: TestRelay) => {
    const status = await fetch(`${r.httpBase}/api/status`, { headers: r.appHeaders })
    const { bridge } = (await status.json()) as { bridge: { last_seen: string; down_since: string } }
    return [r.runtime.hub.presence().last_seen, bridge.last_seen, bridge.down_since]
  }
  /** The Mac stays connected for `ms` (set, not advanced: no socket is dropped for being silent). */
  const connectedFor = (clock: Awaited<ReturnType<typeof world>>['clock'], ms: number) => {
    clock.set(clock.now() + ms)
    return new Date(clock.now()).toISOString()
  }

  it('the Mac goes away while nothing can be written: the apps hear that it is offline, and since when', async () => {
    const { clock, r, app, bridge } = await world()
    const closedAt = connectedFor(clock, 3 * HOUR)
    const freed = fullDisk(r, 'core_state', 'insert')
    await bridge.close()
    const p = await app.expectFrame('presence', (f) => f.bridge_online === false)
    expect(p.last_seen).toBe(closedAt) // not the time it connected, three hours ago
    clock.set(clock.now() + 60_000)
    expect(await lastSeen(r)).toEqual([closedAt, closedAt, closedAt])
    freed()
    expect(await lastSeen(r)).toEqual([closedAt, closedAt, closedAt])
  })

  it('a scheduler alert held through the quiet window is still sent when its mark cannot be cleared', async () => {
    const clock = fakeClock('2026-10-31T23:30:00.000Z')
    relay = await startTestRelay({ clock })
    const r = relay
    r.runtime.store.putSub({ endpoint: 'https://push.example.com/send/h', keys: { p256dh: 'a', auth: 'b' } })
    const bridge = await kit(r).bridge({ autoReply: false }).connect()
    bridge.send({
      type: 'config.sync',
      rev: 1,
      config: { ...DEFAULT_AGENT_CONFIG, rev: 1, timezone: 'UTC', quiet_window: { start: '22:00', end: '07:00' } },
    })
    await waitFor(() => r.runtime.hub.agentConfig()?.rev === 1, 5000, 'config applied')
    bridge.send({
      type: 'schedule.status',
      health: schedulerHealth(),
      changed: [],
      removed: [],
      alert: { kind: 'job_failed', key: 'job-1:2026-10-31' },
    })
    await waitFor(() => r.runtime.store.seen('sh:schedule_failed') === 1, 5000, 'held')
    await bridge.close()
    clock.set(Date.parse('2026-11-01T12:00:00.000Z'))
    fullDisk(r, 'core_dedup', 'insert')
    expect(() => clock.advance(0)).not.toThrow()
    const failures = () => r.transport.sent.filter((p) => p.payload.notification.body === 'A scheduled job failed')
    await waitFor(() => failures().length === 1, 5000, 'the push')
  })
})
