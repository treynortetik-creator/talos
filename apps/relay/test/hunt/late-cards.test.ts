// A card stays decidable, rings and expires when the Mac's clock, the disk or the relay lets it down.

import { bindingFrom, parseFrame, payloadHash } from '@talos-app/protocol'
import { buildCard, FakeBridge, fakeClock, mkFrame, sleep, t, waitFor } from '@talos-app/testkit'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { DEFAULT_AGENT_CONFIG } from '../../src/core/default-config.ts'
import { runtimeOf } from '../../src/core/runtime.ts'
import { ORIGIN, startTestRelay, type TestRelay } from '../core/harness.ts'
import { advance, kit, silentBridge, sub } from '../core/helpers.ts'
import { type RealRelay, startRealRelay } from '../review/real-relay.ts'

describe('push transient failure', () => {
  // BUGHUNT (push retry): a `needs_you` push (a card is waiting on the owner) is sent once, fire-and-forget
  // (src/core/hub.ts:402-406, src/core/hub-bridge-frames.ts:262-270). When the push service refuses it for a passing reason
  // (HTTP 429/500/503, a timeout, an APNs connection that had to be replaced: `{ok:false, gone:false}`,
  // src/core/push.ts:59-62 and src/core/push-apns.ts:245-250,301-306) nothing tries again and nothing is recorded as owed.
  // A card with at least 2 h to live gets its one reminder an hour before it dies; a shorter one (an app card lives 10
  // minutes, a card made with `expires_in_s`) gets nothing at all, and the owner finds out when the agent gives up.
  // `card_expiring` itself retries five times (src/core/card-reminder.ts:131-134); the first push does not.
  vi.setConfig({ testTimeout: t(60_000) })
  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  it('a needs-you push refused every time is tried five times in the first quarter of an hour, then hourly until the card is over', async () => {
    const c = fakeClock('2026-10-28T09:00:00.000Z')
    relay = await startTestRelay({ clock: c })
    const r = relay
    r.runtime.store.putSub(sub(1))
    const real = r.transport.send.bind(r.transport)
    const attempts = new Map<string, number>()
    r.transport.send = async (...args: Parameters<typeof real>) => {
      const id = args[1].talos.card_id
      if (!id) return real(...args)
      attempts.set(id, (attempts.get(id) ?? 0) + 1)
      return { ok: false, gone: false } // the push service refuses every card push
    }
    const b = await silentBridge(r, r.bridgeKey)
    const at = (ms: number) => new Date(c.now() + ms).toISOString()
    const card = buildCard({ thread_id: 'general', created_at: at(0), expires_at: at(60 * 60_000) })
    b.send(mkFrame('card.create', { card }))
    await waitFor(() => attempts.get(card.id) === 1, 10_000, 'the refused push')
    await advance(c, 50 * 60_000, 60_000)
    await new Promise((res) => setTimeout(res, t(60)))
    expect(attempts.get(card.id)).toBe(5)
    await advance(c, 30 * 60_000, 60_000) // the card ran out before the next try
    await new Promise((res) => setTimeout(res, 60)) // timing-ok: a window in which nothing may be sent
    expect(attempts.get(card.id)).toBe(5)
    expect(r.runtime.store.getState(`needs_you_owed:${card.id}`)).toBeNull()
    await b.close()
  })
})

describe('card mac clock skew', () => {
  // BUGHUNT (timestamps / clock skew): a card's `created_at` and `expires_at` are written by the Mac's clock, and the relay
  // compares `expires_at` with ITS OWN clock: for the expiry timer (src/core/hub-bridge-frames.ts:261 ->
  // src/core/hub-cards.ts:55-68), for `ready.open_cards` (src/core/store.ts:432-436), for a tap (src/core/cards.ts:23) and
  // for the push's time to live (src/core/push.ts:380). Nothing measures the offset, although the relay hands the Mac its
  // time in every `challenge` (`server_time`) and so could.
  // A Mac whose clock is S behind takes S off every card's life on the relay; S ahead adds it (the card stays tappable on
  // the phone after the Mac has closed it). With S at or above the card's life (a 10-minute app card, a Mac whose clock
  // drifted while it slept or was set by hand) the card is accepted, acked, and expired in the same instant: the owner
  // gets a "Needs you" push with a time to live of 0 and opens an expired card, while the agent waits the full 10 minutes.
  // PLAUSIBLE: needs a clock difference; the size of the loss is the size of the difference.
  // Suggested fix: keep `relay now - Mac ts` from the hello (or from each frame's `ts`) and shift a new card's times by it,
  // or refuse a card whose `created_at` is more than a minute or two from the relay's clock with a message that says so.
  vi.setConfig({ testTimeout: t(30_000) })
  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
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
    const create = mkFrame('card.create', { card }, new Date(macNow).toISOString())
    b.send(create)
    await b.reaches('ack', undefined, 1) // the relay took the card (it did not refuse it as out of date)
    expect(b.received.some((f) => f.type === 'ack' && f.ref === create.id)).toBe(true)
    await a.expectFrame('card.create', (f) => f.card.id === card.id)
    c.advance(1_000)
    await b.sync()
    // The owner was given ten minutes. One second in, on the relay's own clock, the card must still be open.
    expect(relay.runtime.store.getCard(card.id)?.state).toBe('pending')
    expect(relay.runtime.store.openCards(c.now()).map((x) => x.id)).toContain(card.id)
    await b.close()
  })

  it('the apps are told the relay expiry beside the card, on card.create and in ready; a value the Mac sent is replaced', async () => {
    const c = fakeClock('2026-10-28T09:00:00.000Z')
    relay = await startTestRelay({ clock: c })
    const k = kit(relay)
    const a = await k.connectedApp()
    const b = await silentBridge(relay, relay.bridgeKey, -15 * 60_000)
    const macNow = c.now() - 15 * 60_000
    const card = buildCard({
      thread_id: 'general',
      created_at: new Date(macNow).toISOString(),
      expires_at: new Date(macNow + 10 * 60_000).toISOString(),
    })
    b.send(mkFrame('card.create', { card: { ...card, relay_expires_at: '2030-01-01T00:00:00.000Z' } }))
    const live = await a.expectFrame('card.create', (f) => f.card.id === card.id)
    const want = new Date(c.now() + 10 * 60_000).toISOString() // ten minutes on the relay's clock
    expect(live.card.relay_expires_at).toBe(want)
    expect(live.card.expires_at).toBe(card.expires_at) // the signed card itself is unchanged
    const late = k.app()
    const ready = (await late.connect()) as unknown as { open_cards: Array<{ id: string; relay_expires_at?: string }> }
    expect(ready.open_cards.find((x) => x.id === card.id)?.relay_expires_at).toBe(want)
    await b.close()
  })
})

describe('card reopened after restart', () => {
  // Bug hunt 2026-11-10, relay #10: a card whose decision was on its way to the Mac across a relay restart had no expiry
  // timer (timers are armed at boot only for cards pending then). When the Mac then refused the decision the card went back
  // to `pending` and stayed there: no `card.update{expired}` was stored or sent, and the sweep keeps every pending card.
  vi.setConfig({ testTimeout: t(40_000) })
  const relays: TestRelay[] = []
  afterEach(async () => {
    for (const r of relays.splice(0)) await r.stop().catch(() => undefined)
  })

  const cardFrame = async () => {
    const { buildCard, mkFrame } = await import('@talos-app/testkit')
    const card = buildCard({ thread_id: 'general' })
    return { card, frame: mkFrame('card.create', { card }) }
  }

  it('a card put back to pending after a relay restart still expires on time', async () => {
    const c = fakeClock(new Date().toISOString())
    const first = await startTestRelay({ clock: c })
    relays.push(first)
    const a = await kit(first).connectedApp()
    const b = await silentBridge(first, first.bridgeKey)
    const { card, frame } = await cardFrame() // expires in 24 h
    b.send(frame)
    await a.expectFrame('card.create', (f) => f.card.id === card.id)
    const resolve = await a.resolveCard(card, 'primary', card.payload_hash)
    await a.expectFrame('ack', (f) => f.ref === resolve.id)
    await b.reaches('card.resolve', resolve.id, 1)
    await b.close()
    await a.close()
    const { dir, bridgeKey } = first
    await first.stopKeepData() // a deploy while the decision is on its way
    relays.splice(relays.indexOf(first), 1)

    const second = await startTestRelay({ clock: c, dir, bridgeKey })
    relays.push(second)
    const b2 = await silentBridge(second, second.bridgeKey)
    await b2.reaches('card.resolve', resolve.id, 1)
    b2.send({ type: 'error', ref: resolve.id, code: 'sig_invalid', message: 'signature check failed' })
    b2.ack(resolve.id, 'consumed')
    await b2.sync()
    expect(second.runtime.store.getCard(card.id)?.state).toBe('pending') // rolled back, as designed
    await b2.close()
    await waitFor(() => !second.runtime.hub.bridgeOnline(), 10_000, 'bridge offline')

    await advance(c, 25 * 3600_000, 3600_000) // a day later: well past the card's expiry
    expect(second.runtime.store.getCard(card.id)?.state).toBe('expired')
  })
})

describe('stale resolve reopens', () => {
  // Bug hunt 2026-11-10 #2: the Mac refuses a card tap (the phone's clock is over 2 min off, or any other refusal made
  // before the Mac acted) and the relay kept the card `resolved` while the Mac kept it `pending`: no device could answer it.
  vi.setConfig({ testTimeout: t(30_000) })

  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  const cardState = (r: TestRelay, id: string) => r.runtime.store.getCard(id)?.state

  async function world() {
    relay = await startTestRelay()
    const k = kit(relay)
    const tapper = await k.connectedApp()
    const other = await k.connectedApp()
    // The bridge takes the tap and answers nothing by itself: each test plays the Mac's refusal by hand.
    const bridge = await k.bridge({ autoReply: false, consume: 'manual', verifyOwner: false }).connect()
    const card = bridge.createCard({ thread_id: 'general', title: 'Send the email' })
    await tapper.expectFrame('card.create', (f) => f.card.id === card.id)
    await other.expectFrame('card.create', (f) => f.card.id === card.id)
    return { relay, tapper, other, bridge, card, hash: payloadHash(bindingFrom(card)) }
  }

  describe('bug hunt #2: a card tap the Mac refuses', () => {
    for (const code of ['stale', 'permission_hidden', 'internal'] as const) {
      it(`refused as ${code}: the card is pending again on every device, the tapper is told why, and another device can answer it`, async () => {
        const w = await world()
        const why = "This phone's clock is 3 min ahead of your Mac. Set it to automatic date and time, then try again."
        const first = await w.tapper.resolveCard(w.card, 'primary', w.hash)
        await w.bridge.expectFrame('card.resolve', (f) => f.id === first.id, { direction: 'in' })
        expect(cardState(w.relay, w.card.id)).toBe('resolved')
        w.bridge.send(mkFrame('error', { ref: first.id, code, message: why }))

        // the tapping device hears the Mac's own words, and nobody else gets the error
        const err = await w.tapper.expectFrame('error', (f) => f.ref === first.id)
        expect(err).toMatchObject({ code, message: why })
        // every device sees the card open again
        for (const a of [w.tapper, w.other]) {
          const up = await a.expectFrame('card.update', (f) => f.card_id === w.card.id && f.state === 'pending')
          expect(up.reason).toBe('resolve_rejected')
        }
        expect(w.other.rec.of('error', 'in')).toEqual([])
        expect(cardState(w.relay, w.card.id)).toBe('pending')

        // a second device answers it: the tap reaches the Mac and is not refused as "not pending"
        const second = await w.other.resolveCard(w.card, 'primary', w.hash)
        await w.bridge.expectFrame('card.resolve', (f) => f.id === second.id, { direction: 'in' })
        expect(w.other.rec.of('error', 'in').filter((f) => f.ref === second.id)).toEqual([])

        // a device that connects now is offered the card
        const fresh = kit(w.relay).app()
        const ready = await fresh.connect()
        // (the second tap resolved it again; refuse that one too and look once more)
        w.bridge.send(mkFrame('error', { ref: second.id, code, message: why }))
        await w.other.expectFrame('error', (f) => f.ref === second.id)
        await fresh.expectFrame('card.update', (f) => f.card_id === w.card.id && f.state === 'pending')
        expect(ready.type).toBe('ready')
        await fresh.close()
      })
    }

    for (const code of ['card_not_pending', 'card_expired', 'permission_closed'] as const) {
      it(`refused as ${code} (the Mac says the card itself is closed): the card is not reopened`, async () => {
        const w = await world()
        const first = await w.tapper.resolveCard(w.card, 'primary', w.hash)
        await w.bridge.expectFrame('card.resolve', (f) => f.id === first.id, { direction: 'in' })
        w.bridge.send(mkFrame('error', { ref: first.id, code, message: 'closed on the Mac' }))
        await w.tapper.expectFrame('error', (f) => f.ref === first.id)
        await w.other.expectFrame('card.update', (f) => f.card_id === w.card.id && f.state === 'expired')
        expect(cardState(w.relay, w.card.id)).toBe('expired')
        for (const app of [w.tapper, w.other])
          expect(app.rec.of('card.update', 'in').map((f) => f.state)).toEqual(['resolved', 'expired'])
      })
    }

    it('a card the Mac did decide is left alone when a late refusal of the same tap arrives', async () => {
      const w = await world()
      const first = await w.tapper.resolveCard(w.card, 'primary', w.hash)
      await w.bridge.expectFrame('card.resolve', (f) => f.id === first.id, { direction: 'in' })
      w.bridge.send(
        mkFrame('card.update', {
          card_id: w.card.id,
          state: 'resolved',
          resolution: { action: 'primary', at: new Date().toISOString(), edited: false, payload_hash: w.hash },
        }),
      )
      await w.other.expectFrame('card.update', (f) => f.card_id === w.card.id && f.resolution?.action === 'primary')
      w.bridge.send(mkFrame('error', { ref: first.id, code: 'stale', message: 'late' }))
      await w.tapper.expectFrame('error', (f) => f.ref === first.id)
      await sleep(t(150))
      expect(cardState(w.relay, w.card.id)).toBe('resolved')
    })
  })
})

describe('card expiry full disk', () => {
  // A timer that writes to the database with nothing around it, the card-expiry one first. On a full volume that write throws, a
  // throw in a timer is an uncaught exception, and the relay's fatal handler exits. At the next start the card is past its time,
  // so its timer fires at once and the relay exits again, until somebody frees space.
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
  })
})

describe('settings sync unknown key', () => {
  // The Mac's bridge can be newer than the relay. A setting (or a value) this relay build does not know reaches devices live in
  // `config.sync`; a device that reconnects must get the same config in `ready`, also after a relay restart.
  vi.setConfig({ testTimeout: t(20_000) })
  let r: RealRelay | null = null
  let tr: TestRelay | null = null
  afterEach(async () => {
    await r?.stop()
    await tr?.stop()
    r = null
    tr = null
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
      return { ready: f.agent_config as Obj, threads: f.threads as Obj[], raw: JSON.stringify(f) }
    }
    return { rel, sync }
  }

  describe('a config from a Mac newer than the relay, on reconnect', () => {
    it('a setting the relay does not know survives a reconnect (ready), as it does live (config.sync)', async () => {
      const { rel, sync } = await rig()
      const { live, ready } = await sync({ ...base, rev: 2, future_setting: { on: true } })
      expect(live.future_setting).toEqual({ on: true })
      expect(ready.rev).toBe(2)
      expect(ready.future_setting).toEqual({ on: true })
      // the relay's own copy stays this build's parse: nothing in the relay acts on what it cannot check
      expect(rel.runtime.hub.agentConfig()).not.toHaveProperty('future_setting')
    })

    it('what the relay keeps from devices stays out of ready', async () => {
      const { sync } = await rig()
      const { ready, raw } = await sync({
        ...base,
        rev: 2,
        future_setting: 1,
        bug_webhook_url: 'https://hooks.example.com/services/secret-token-part',
        peers: [{ name: 'other', url: 'https://other.example.com/peer-token-part', future_field: 1 }],
      })
      expect(ready.future_setting).toBe(1)
      expect(ready.bug_webhook_host).toBe('hooks.example.com')
      expect(ready).not.toHaveProperty('peers')
      expect(raw).not.toMatch(/secret-token-part|peer-token-part/)
    })
  })
})

describe('share link grows past the limit', () => {
  // A shared link is measured before it is made canonical, and every non-ASCII letter grows to 9 characters when it is.
  // The stored frames carry the canonical form, so a link past 2,000 characters made frames no app and no Mac could read.
  vi.setConfig({ testTimeout: t(30_000), hookTimeout: t(30_000) })

  let relay: TestRelay
  let bridge: FakeBridge
  let secret = ''

  const DEV = 'd_abcdefghijklmnopqrst'

  beforeAll(async () => {
    relay = await startTestRelay()
    relay.relay.services.db
      .prepare(
        'insert into auth_devices (id, name, pubkey_jwk, binding, pinned, revoked, created_at) values (?, ?, ?, ?, 1, 0, ?)',
      )
      .run(DEV, 'phone', '{}', 'b', Date.now())
    bridge = await kit(relay).bridge({ autoReply: false, consume: 'manual', verifyOwner: false }).connect()
    const made = await fetch(`${relay.httpBase}/api/share/tokens`, {
      method: 'POST',
      headers: { 'X-Test-Session': DEV, Origin: ORIGIN, 'X-Talos-CSRF': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'iPhone', scopes: ['text'] }),
    })
    secret = ((await made.json()) as { secret: string }).secret
  })
  afterAll(async () => {
    await bridge?.close()
    await relay?.stop()
  })

  /** Shares `body` and returns the material the Mac read, after checking the apps can read their copy of the row too. */
  async function share(body: Record<string, string>) {
    const res = await fetch(`${relay.httpBase}/api/share`, {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    expect(res.status).toBe(202)
    const { share_id } = (await res.json()) as { share_id: string }
    const store = runtimeOf(relay.relay.services).store
    const { frame_id } = store.db
      .prepare("select frame_id from core_events where type = 'message.stored' order by seq desc limit 1")
      .get() as { frame_id: string }
    expect(parseFrame(store.getEventByFrameId(frame_id), { direction: 'relay_to_app' })).toMatchObject({ ok: true })
    const item = await bridge.expectFrame('share.item', (f) => f.share_id === share_id, {
      direction: 'in',
      timeoutMs: 3000,
    })
    return item.message.share_content
  }

  // Chinese has no spaces, so a post copied with its link is one unbroken "link" of 300 letters.
  const POST = `https://example.com/post/${'\u6587\u7ae0'.repeat(150)}`

  it('a link that grows past the limit reaches the apps and the Mac as text, with no word lost', async () => {
    expect(await share({ text: POST })).toEqual({ text: POST })
  })
})
