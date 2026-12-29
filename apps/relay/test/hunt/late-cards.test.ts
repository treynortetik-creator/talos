import { buildCard, FakeBridge, fakeClock, mkFrame, t, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_AGENT_CONFIG } from '../../src/core/default-config.ts'
import { startTestRelay, type TestRelay } from '../core/harness.ts'
import { kit, silentBridge } from '../core/helpers.ts'
import { type RealRelay, startRealRelay } from '../review/real-relay.ts'

describe('card deadlines', () => {
  vi.setConfig({ testTimeout: t(30_000) })
  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  it('a card the Mac did decide is left alone when a late refusal of the same tap arrives', async () => {
    relay = await startTestRelay()
    const app = await kit(relay).connectedApp()
    const mac = await silentBridge(relay, relay.bridgeKey)
    const card = buildCard({ thread_id: 'general' })
    mac.send(mkFrame('card.create', { card }))
    await app.expectFrame('card.create', (f) => f.card.id === card.id)
    const tap = await app.resolveCard(card, 'primary', card.payload_hash)
    await mac.reaches('card.resolve', tap.id, 1)
    mac.send(
      mkFrame('card.update', {
        card_id: card.id,
        state: 'resolved',
        resolution: { action: 'primary', at: new Date().toISOString(), edited: false, payload_hash: card.payload_hash },
      }),
    )
    await app.expectFrame('card.update', (f) => f.card_id === card.id && f.resolution?.action === 'primary')
    mac.send({ type: 'error', ref: tap.id, code: 'stale', message: 'late' })
    await app.expectFrame('error', (f) => f.ref === tap.id)
    await mac.sync()
    expect(relay.runtime.store.getCard(card.id)?.state).toBe('resolved')
    await mac.close()
  })

  it('a card put back to pending after a relay restart still expires on time', async () => {
    const c = fakeClock(new Date().toISOString())
    const first = await startTestRelay({ clock: c })
    relay = first
    const a = await kit(first).connectedApp()
    const b = await silentBridge(first, first.bridgeKey)
    const card = buildCard({ thread_id: 'general' })
    b.send(mkFrame('card.create', { card }))
    await a.expectFrame('card.create', (f) => f.card.id === card.id)
    const resolve = await a.resolveCard(card, 'primary', card.payload_hash)
    await a.expectFrame('ack', (f) => f.ref === resolve.id)
    await b.reaches('card.resolve', resolve.id, 1)
    await b.close()
    await a.close()
    const { dir, bridgeKey } = first
    await first.stopKeepData() // a deploy while the decision is on its way
    relay = null

    const second = await startTestRelay({ clock: c, dir, bridgeKey })
    relay = second
    const b2 = await silentBridge(second, second.bridgeKey)
    await b2.reaches('card.resolve', resolve.id, 1)
    b2.send({ type: 'error', ref: resolve.id, code: 'sig_invalid', message: 'signature check failed' })
    b2.ack(resolve.id, 'consumed')
    await b2.sync()
    expect(second.runtime.store.getCard(card.id)?.state).toBe('pending') // rolled back, as designed
    await b2.close()
    await waitFor(() => !second.runtime.hub.bridgeOnline(), 10_000, 'bridge offline')

    c.jump(25 * 3600_000)
    expect(second.runtime.store.getCard(card.id)?.state).toBe('expired')
  })

  it('a 10-minute card from a Mac whose clock is 15 minutes slow is not dead on arrival', async () => {
    const c = fakeClock('2026-10-28T09:00:00.000Z')
    relay = await startTestRelay({ clock: c })
    const a = await kit(relay).connectedApp()
    const b = await silentBridge(relay, relay.bridgeKey, -15 * 60_000) // its hello says so too
    const macNow = c.now() - 15 * 60_000
    const card = buildCard({
      thread_id: 'general',
      created_at: new Date(macNow).toISOString(),
      expires_at: new Date(macNow + 10 * 60_000).toISOString(),
    })
    const create = mkFrame(
      'card.create',
      { card: { ...card, relay_expires_at: '2030-01-01T00:00:00.000Z' } },
      new Date(macNow).toISOString(),
    )
    b.send(create)
    await b.reaches('ack', undefined, 1) // the relay took the card (it did not refuse it as out of date)
    expect(b.received.some((f) => f.type === 'ack' && f.ref === create.id)).toBe(true)
    const live = await a.expectFrame('card.create', (f) => f.card.id === card.id)
    expect(live.card.relay_expires_at).toBe(new Date(c.now() + 10 * 60_000).toISOString())
    c.advance(1_000)
    await b.sync()
    // The owner was given ten minutes. One second in, on the relay's own clock, the card must still be open.
    expect(relay.runtime.store.getCard(card.id)?.state).toBe('pending')
    expect(relay.runtime.store.openCards(c.now()).map((x) => x.id)).toContain(card.id)
    await b.close()
  })
})
describe('card expiry full disk', () => {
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
  })
})
describe('settings sync unknown key', () => {
  vi.setConfig({ testTimeout: t(20_000) })
  let r: RealRelay | null = null
  afterEach(async () => {
    await r?.stop()
    r = null
  })

  type Obj = Record<string, unknown>
  const base = structuredClone(DEFAULT_AGENT_CONFIG) as unknown as Obj

  async function rig() {
    r = await startRealRelay()
    const rel = r
    const o = await rel.owner()
    const app = rel.app(o)
    await app.connect()
    const bridge = await new FakeBridge({
      relayWs: rel.wsBase,
      key: rel.bridgeKey,
      verifyOwner: false,
      consume: 'manual',
    }).connect()
    /** Sends the config; returns what a connected app got live and what a reconnecting one gets in `ready`. */
    const sync = async (config: Obj) => {
      const rev = config.rev as number
      bridge.send({ type: 'config.sync', config, rev })
      const live = (await app.expectFrame('config.sync', (x) => x.rev === rev)).config as unknown as Obj
      return { live, ...(await reconnect()) }
    }
    const reconnect = async () => {
      const again = rel.app(o)
      await again.connect()
      const f = again.rec.of('ready', 'in')[0] as unknown as Obj
      return { ready: f.agent_config as Obj, raw: JSON.stringify(f) }
    }
    return { rel, sync }
  }

  describe('a config from a Mac newer than the relay, on reconnect', () => {
    it('what the relay keeps from devices stays out of ready', async () => {
      const { sync } = await rig()
      const { live, ready, raw } = await sync({
        ...base,
        rev: 2,
        future_setting: 1,
        bug_webhook_url: 'https://hooks.example.com/services/secret-token-part',
        peers: [{ name: 'other', url: 'https://other.example.com/peer-token-part', future_field: 1 }],
      })
      expect(ready.future_setting).toBe(1)
      expect(ready.bug_webhook_host).toBe('hooks.example.com')
      expect(ready).not.toHaveProperty('peers')
      expect(JSON.stringify([live, raw])).not.toMatch(/secret-token-part|peer-token-part/)
    })
  })
})
