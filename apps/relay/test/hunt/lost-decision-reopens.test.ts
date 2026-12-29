// A queued decision can age out while its card still has time left.
import { bindingFrom, type CardT, NATIVE_ACT_FEATURE, newUlid, payloadHash } from '@talos-app/protocol'
import { type FakeApp, fakeClock, mkFrame, t, waitFor } from '@talos-app/testkit'
import { afterEach, expect, it, vi } from 'vitest'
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
/** Everything the relay sent this app before now has arrived: it answers one socket's frames in order. */
async function settled(app: FakeApp) {
  const nonce = `after-${newUlid()}`
  app.send({ type: 'ping', nonce })
  await app.expectFrame('pong', (f) => f.nonce === nonce)
}
/**
 * The Mac takes a first decision, refuses it, and the link drops before its `consumed` ack: the card is pending again and the
 * first frame is still queued. A day later, the Mac still away, the owner decides again (`second`, a tap in the app is a Kill).
 */
async function decidedTwice() {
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
  const decide = async (card: CardT, action: Action): Promise<string> => {
    const payload_hash = payloadHash(bindingFrom(card))

    const sent = await app.resolveCard(card, action, payload_hash)
    await app.expectFrame('ack', (f) => f.ref === sent.id)
    return String(sent.id)
  }
  const card = await newCard()
  const a = await decide(card, 'primary')
  const taken = (id: string) => waitFor(() => store.outboxRow(id)?.delivered === 1, 5000, 'the Mac took the decision')
  await taken(a)
  const refuse = (mac: typeof bridge) => mac.send(mkFrame('error', { ref: a, code: 'stale', message: 'clock is off' }))
  refuse(bridge)
  await app.expectFrame('card.update', (f) => f.card_id === card.id && f.state === 'pending')
  await bridge.close()
  await waitFor(() => !hub.bridgeOnline(), 5000, 'the Mac is away')
  clock.set(clock.now() + DAY)
  const b = await decide(card, 'kill')
  await settled(app)
  const seen = app.rec.of('card.update', 'in').length
  return {
    r,
    k,
    app,
    card,
    clock,
    a,
    b,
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

it('is not reopened when the first one ages out: the newer one is on its way, and no third is taken', async () => {
  const w = await decidedTwice()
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
it('the newer decision stands', async () => {
  const w = await decidedTwice()
  const mac = await w.k.bridge(w.macOpts).connect()
  await w.taken(w.b)
  w.refuse(mac)
  mac.send({ type: 'ping', nonce: 'refused' })
  await mac.expectFrame('pong', (f) => f.nonce === 'refused')
  await settled(w.app)
  expect([w.state(), w.updates()]).toEqual(['resolved', []])
})
