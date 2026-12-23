// Bug hunt h1-07: with BUFFER_DAYS under 7, a card's Approve tapped in the app can outlive the relay's queue while the card still
// has days to live. The relay tells the owner "The card may need deciding again" but, unlike for the same tap on a
// notification, left the card resolved, and the same sweep then deleted it: nothing was left to decide.
import {
  bindingFrom,
  type CardT,
  cardNotice,
  createPhoneKeys,
  NATIVE_ACT_FEATURE,
  newUlid,
  noticeSubtitle,
  payloadHash,
  shownHash,
  signNativeAct,
  signNativeGrant,
} from '@talos-app/protocol'
import { type FakeApp, fakeClock, mkFrame, t, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_AGENT_CONFIG } from '../../src/core/default-config.ts'
import { startTestRelay, type TestRelay } from '../core/harness.ts'
import { kit } from '../core/helpers.ts'

vi.setConfig({ testTimeout: t(30_000) })
const DAY = 86_400_000
const HOUR = 3_600_000
let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

type Action = 'primary' | 'kill' | 'revise'

/** BUFFER_DAYS=2, a card that lives `days`, decided in the app while the Mac is away; the Mac stays away past the buffer. */
async function lostDecision(days: number, action: Action = 'primary') {
  const { r, k, app, card, clock } = await queuedDecision(days, action)
  clock.set(clock.now() + 2 * DAY + HOUR)
  r.runtime.hub.sweep()
  const note = await app.expectFrame('message.stored', (f) => f.message.author === 'system')
  expect(note.message.text).toContain('The card may need deciding again.')
  return { r, k, app, card }
}

async function queuedDecision(days: number, action: Action) {
  const clock = fakeClock(new Date().toISOString())
  relay = await startTestRelay({ clock, env: { BUFFER_DAYS: '2' } })
  const r = relay
  const k = kit(r)
  const app = await k.connectedApp({ visible: false })
  const bridge = await k
    .bridge({ pinnedDevices: { [app.device.deviceId]: app.device.publicJwk }, verifyOwner: false, autoReply: false })
    .connect()
  const expires_at = new Date(clock.now() + days * DAY).toISOString()
  const card = bridge.createCard({ thread_id: 'general', title: 'Send the email', expires_at })
  await app.expectFrame('card.create', (f) => f.card.id === card.id)
  await bridge.close()
  await waitFor(() => !r.runtime.hub.bridgeOnline(), 5000, 'the Mac is away')
  const sent = await app.resolveCard(
    card,
    action,
    payloadHash(bindingFrom(card)),
    action === 'revise' ? { note: 'Shorter, please' } : {},
  )
  await app.expectFrame('ack', (f) => f.ref === sent.id)
  return { r, k, app, card, clock }
}

describe('a decision made in the app that the relay drops unsent', () => {
  it.each<Action>(['primary', 'kill', 'revise'])(
    'puts a card that still has time back after a lost %s, and every device can decide it',
    async (action) => {
      const { r, k, app, card } = await lostDecision(7, action)
      const back = await app.expectFrame('card.update', (f) => f.card_id === card.id)
      expect(back.state).toBe('pending')
      const fresh = await k.connectedApp()
      const ready = fresh.rec.of('ready', 'in')[0] as unknown as { open_cards: Array<{ id: string }> }
      expect(ready.open_cards.map((c) => c.id)).toEqual([card.id])
      const again = await app.resolveCard(card, 'primary', payloadHash(bindingFrom(card)))
      await app.expectFrame('ack', (f) => f.ref === again.id)
      expect(r.runtime.store.outboxRow(String(again.id))).toBeDefined()
    },
  )

  it('a card the Mac did decide is left alone, with no note', async () => {
    const { r, app, card, clock } = await queuedDecision(7, 'primary')
    const at = new Date(clock.now()).toISOString()
    const resolution = { action: 'primary' as const, at, edited: false, payload_hash: payloadHash(bindingFrom(card)) }
    r.runtime.store.setCardState(card.id, { state: 'resolved', resolution })
    clock.set(clock.now() + 2 * DAY + HOUR)
    r.runtime.hub.sweep()
    app.send({ type: 'ping', nonce: 'swept' })
    await app.expectFrame('pong', (f) => f.nonce === 'swept')
    expect(app.rec.of('card.update', 'in')).toEqual([])
    expect(app.rec.of('message.stored', 'in')).toEqual([])
  })

  it('a card whose own time is up is not offered again', async () => {
    const { k, app, card } = await lostDecision(1)
    const end = await app.expectFrame('card.update', (f) => f.card_id === card.id)
    expect(end.state).toBe('expired')
    const fresh = await k.connectedApp()
    const ready = fresh.rec.of('ready', 'in')[0] as unknown as { open_cards: unknown[] }
    expect(ready.open_cards).toEqual([])
  })
})

/** Everything the relay sent this app before now has arrived: it answers one socket's frames in order. */
async function settled(app: FakeApp) {
  const nonce = `after-${newUlid()}`
  app.send({ type: 'ping', nonce })
  await app.expectFrame('pong', (f) => f.nonce === nonce)
}

type Via = 'app' | 'notification'

/**
 * The Mac takes a first decision, refuses it, and the link drops before its `consumed` ack: the card is pending again and the
 * first frame is still queued. A day later, the Mac still away, the owner decides again (`second`, a tap in the app is a Kill).
 */
async function decidedTwice(first: Via, second: Via) {
  const clock = fakeClock(new Date().toISOString())
  relay = await startTestRelay({ clock, env: { BUFFER_DAYS: '2' } })
  const r = relay
  const k = kit(r)
  const { hub, store } = r.runtime
  const app = await k.connectedApp({ visible: false })
  const macOpts = {
    verifyOwner: false,
    autoReply: false,
    consume: 'manual' as const,
    features: [NATIVE_ACT_FEATURE],
    now: () => clock.now(),
  }
  const bridge = await k.bridge(macOpts).connect()
  bridge.send({ type: 'ack', ref: newUlid(), stage: 'consumed' }) // this Mac acks in two stages
  const newCard = async () => {
    const expires_at = new Date(clock.now() + 7 * DAY).toISOString()
    const card = bridge.createCard({ thread_id: 'general', title: 'Send the email', expires_at })
    await app.expectFrame('card.create', (f) => f.card.id === card.id)
    return card
  }
  const decide = async (card: CardT, via: Via, action: Action): Promise<string> => {
    const payload_hash = payloadHash(bindingFrom(card))
    if (via === 'app') {
      const sent = await app.resolveCard(card, action, payload_hash)
      await app.expectFrame('ack', (f) => f.ref === sent.id)
      return String(sent.id)
    }
    // after the route's own checks (native-act.test.ts has those): the same entry point the route calls
    const shown = shownHash(cardNotice(card).text, noticeSubtitle(card.thread_id, DEFAULT_AGENT_CONFIG))
    const act = { a: 'approve' as const, card_id: card.id, shown, shown_v: '3' as const, payload_hash }
    const phone = await createPhoneKeys()
    const grant = await signNativeGrant({
      deviceId: app.device.deviceId,
      devicePrivateKey: app.device.privateKey,
      encPub: phone.encPub,
      actPub: phone.actPub,
      nowMs: clock.now(),
    })
    const frame = await signNativeAct({
      deviceId: app.device.deviceId,
      id: newUlid(),
      ts: new Date(clock.now()).toISOString(),
      grant,
      body: act,
      actPrivateKey: phone.act.privateKey,
    })
    expect(hub.acceptNativeAct({ frame, act }, frame)).toEqual({ ok: true, duplicate: false })
    return frame.id
  }
  const card = await newCard()
  const otherCard = await newCard()
  const a = await decide(card, first, 'primary')
  const taken = (id: string) => waitFor(() => store.outboxRow(id)?.delivered === 1, 5000, 'the Mac took the decision')
  await taken(a)
  const refuse = (mac: typeof bridge) => mac.send(mkFrame('error', { ref: a, code: 'stale', message: 'clock is off' }))
  refuse(bridge)
  await app.expectFrame('card.update', (f) => f.card_id === card.id && f.state === 'pending')
  await bridge.close()
  await waitFor(() => !hub.bridgeOnline(), 5000, 'the Mac is away')
  clock.set(clock.now() + DAY)
  const b = await decide(card, second, 'kill')
  await settled(app)
  const seen = app.rec.of('card.update', 'in').length
  return {
    r,
    k,
    app,
    card,
    otherCard,
    clock,
    a,
    b,
    decide,
    taken,
    refuse,
    macOpts,
    state: () => store.getCard(card.id)?.state,
    queued: () => store.outboxAll().map((x) => x.frame_id),
    /** What the apps were told after the second decision. */
    updates: () => app.rec.of('card.update', 'in').slice(seen),
    /** The rows about a lost decision (a refused notification tap has a row of its own). */
    notes: () => app.rec.of('message.stored', 'in').filter((f) => f.message.text?.includes('may need deciding again')),
  }
}

describe.each<[Via, Via]>([
  ['app', 'app'],
  ['app', 'notification'],
  ['notification', 'app'],
  ['notification', 'notification'],
])('a card decided again after the Mac refused the first decision (%s, then %s)', (first, second) => {
  it('is not reopened when the first one ages out: the newer one is on its way, and no third is taken', async () => {
    const w = await decidedTwice(first, second)
    w.clock.set(w.clock.now() + DAY + HOUR)
    w.r.runtime.hub.sweep()
    await settled(w.app)
    expect(w.state()).toBe('resolved')
    expect(w.updates()).toEqual([])
    expect(w.notes()).toEqual([])
    expect(w.queued()).toEqual([w.b])
    const third = await w.app.resolveCard(w.card, 'kill', payloadHash(bindingFrom(w.card)))
    expect((await w.app.expectFrame('error', (f) => f.ref === third.id)).code).toBe('card_not_pending')
    // the newer one is lost too in the end: now the card comes back, and the owner is told
    w.clock.set(w.clock.now() + DAY)
    w.r.runtime.hub.sweep()
    await settled(w.app)
    expect(w.state()).toBe('pending')
    expect(w.updates().map((f) => f.state)).toEqual(['pending'])
    expect(w.notes()).toHaveLength(1)
  })

  it('is not reopened when the Mac has taken the newer one and its answer is not here yet', async () => {
    const w = await decidedTwice(first, second)
    w.r.runtime.store.dropOutbox(w.b) // what a `consumed` ack does
    w.clock.set(w.clock.now() + DAY + HOUR)
    w.r.runtime.hub.sweep()
    await settled(w.app)
    expect(w.state()).not.toBe('pending') // the sweep drops a closed card past the buffer once nothing about it is queued
    expect(w.updates()).toEqual([])
    expect(w.notes()).toEqual([])
  })

  it('is not reopened when the Mac, back again, repeats its refusal of the first one', async () => {
    const w = await decidedTwice(first, second)
    const mac = await w.k.bridge(w.macOpts).connect()
    await w.taken(w.b)
    w.refuse(mac)
    mac.send({ type: 'ping', nonce: 'refused' })
    await mac.expectFrame('pong', (f) => f.nonce === 'refused')
    await settled(w.app)
    expect(w.state()).toBe('resolved')
    expect(w.updates()).toEqual([])
    // a refusal of the newer one still reopens it
    mac.send(mkFrame('error', { ref: w.b, code: 'stale', message: 'clock is off' }))
    await waitFor(() => w.state() === 'pending', 5000, 'the card is pending again')
  })
})

describe('what does not count as a newer decision on the card', () => {
  it('a newer decision on another card', async () => {
    const w = await decidedTwice('app', 'app')
    w.clock.set(w.clock.now() + HOUR)
    await w.decide(w.otherCard, 'app', 'primary')
    w.clock.set(w.clock.now() + 2 * DAY - HOUR / 2) // the card's own decision is due, the other card's is not
    w.r.runtime.hub.sweep()
    await settled(w.app)
    expect(w.state()).toBe('pending')
    expect(w.r.runtime.store.getCard(w.otherCard.id)?.state).toBe('resolved')
    expect(w.notes()).toHaveLength(1)
  })
})
