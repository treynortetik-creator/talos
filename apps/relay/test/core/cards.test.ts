// Card state checks on the relay (spec 9 WP1 acceptance, 10.4): pending, expiry, hash, edits, step-up.
import { bindingFrom, Card, editedHash, payloadHash, signBridgeHttp } from '@talos-app/protocol'
import { buildCard, fakeClock } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startTestRelay, type TestRelay } from './harness.ts'
import { handled, kit } from './helpers.ts'

vi.setConfig({ testTimeout: 20_000 })

let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

async function setup(opts: { fake?: boolean } = {}) {
  const c = fakeClock(new Date().toISOString())
  relay = await startTestRelay(opts.fake ? { clock: c } : {})
  const k = kit(relay)
  const app = await k.connectedApp()
  const bridge = await k
    .bridge({ pinnedDevices: { [app.device.deviceId]: app.device.publicJwk }, consume: 'manual', verifyOwner: false })
    .connect()
  return { c, k, app, bridge }
}

describe('card checks', () => {
  it('a second resolve of the same card is card_not_pending; the same tap sent again (its ack was lost) is acked', async () => {
    const { app, bridge } = await setup()
    const card = bridge.createCard({ thread_id: 'general', title: 'Once' })
    await app.expectFrame('card.create', (f) => f.card.id === card.id)
    const hash = payloadHash(bindingFrom(card))
    const other = await app.resolveCard(card, 'primary', `sha256:${'0'.repeat(64)}`) // not what this card shows
    expect((await app.expectFrame('error', (f) => f.ref === other.id)).code).toBe('card_hash_mismatch')
    const first = await app.resolveCard(card, 'primary', hash)
    await bridge.expectFrame('card.resolve', (f) => f.id === first.id, { direction: 'in' })
    const acks = () => app.rec.of('ack', 'in').filter((f) => f.ref === first.id).length
    await vi.waitFor(() => expect(acks()).toBe(1))
    app.send(first)
    await vi.waitFor(() => expect(acks()).toBe(2))
    const second = await app.resolveCard(card, 'kill', hash)
    const err = await app.expectFrame('error', (f) => f.ref === second.id)
    expect(err.code).toBe('card_not_pending')
    await handled(bridge)
    await vi.waitFor(() => expect(bridge.rec.of('card.resolve', 'in')).toHaveLength(1), { timeout: 10_000 })
  })

  it('edits: an allowed edit with the right edited_hash is forwarded; a forbidden or mis-hashed one is refused', async () => {
    const { app, bridge } = await setup()
    const card = bridge.createCard({
      thread_id: 'general',
      kind: 'email',
      title: 'Reply',
      destination: [{ label: 'To', value: 'alex@example.com' }],
      body: 'Hi',
      fields: [
        { key: 'subject', label: 'Subject', value: 'Hello', editable: true, multiline: false },
        { key: 'to', label: 'To', value: 'alex@example.com', editable: false, multiline: false },
      ],
    })
    await app.expectFrame('card.create', (f) => f.card.id === card.id)
    const hash = payloadHash(bindingFrom(card))
    const binding = bindingFrom(card)

    const forbidden = { fields: [{ key: 'to', value: 'evil@example.net' }] }
    const f1 = await app.resolveCard(card, 'primary', hash, {
      edited: forbidden,
      edited_hash: editedHash(binding, forbidden),
    })
    expect((await app.expectFrame('error', (f) => f.ref === f1.id)).code).toBe('card_edit_forbidden')

    const allowed = { fields: [{ key: 'subject', value: 'Hello there' }] }
    const f2 = await app.resolveCard(card, 'primary', hash, {
      edited: allowed,
      edited_hash: `sha256:${'1'.repeat(64)}`,
    })
    expect((await app.expectFrame('error', (f) => f.ref === f2.id)).code).toBe('card_hash_mismatch')

    const f3 = await app.resolveCard(card, 'primary', hash, {
      edited: allowed,
      edited_hash: editedHash(binding, allowed),
    })
    await bridge.expectFrame('card.resolve', (f) => f.id === f3.id, { direction: 'in' })
  })

  it('refuses a card that repeats a field key, and the apps never see it', async () => {
    const { app, bridge } = await setup()
    const card = Card.parse({
      ...buildCard({ thread_id: 'general', title: 'Repeats a key' }),
      fields: [
        { key: 'to', label: 'To', value: 'someone@example.com' },
        { key: 'to', label: 'To', value: 'someone@example.com', editable: true },
      ],
    })
    card.payload_hash = payloadHash(bindingFrom(card))
    const sent = bridge.send({ type: 'card.create', card })
    const err = await bridge.expectFrame('error', (f) => f.ref === sent.id, { direction: 'in' })
    expect(err.code).toBe('bad_frame')
    await handled(app)
    expect(app.rec.of('card.create', 'in')).toHaveLength(0)
  })

  it('refuses a card whose payload_hash does not match, over the socket and over POST /bridge/post', async () => {
    const { app, bridge } = await setup()
    const tampered = {
      ...buildCard({ thread_id: 'general', title: 'Tampered' }),
      payload_hash: `sha256:${'a'.repeat(64)}`,
    }
    const sent = bridge.send({ type: 'card.create', card: tampered })
    const err = await bridge.expectFrame('error', (f) => f.ref === sent.id, { direction: 'in' })
    expect(err.code).toBe('bad_frame')
    await handled(app)
    expect(app.rec.of('card.create', 'in')).toHaveLength(0)

    const frame = {
      v: 1,
      type: 'card.create',
      id: `01JBF3V7Q8K2M4N6P8R0S2T4V6`,
      ts: new Date().toISOString(),
      card: tampered,
    }
    const body = JSON.stringify(frame)
    const header = await signBridgeHttp({
      privateKey: (relay as TestRelay).bridgeKey.privateKey,
      keyId: (relay as TestRelay).bridgeKey.keyId,
      method: 'POST',
      pathWithQuery: '/bridge/post',
      body,
    })
    const res = await fetch(`${(relay as TestRelay).httpBase}/bridge/post`, {
      method: 'POST',
      body,
      headers: { 'content-type': 'application/json', authorization: header },
    })
    expect(res.status).toBe(400)
  })

  it('a resolve past expires_at is card_expired even if the expiry timer has not fired yet', async () => {
    const { c, app, bridge } = await setup({ fake: true })
    const now = new Date(c.now())
    const card = buildCard(
      { thread_id: 'general', title: 'Short', expires_at: new Date(now.getTime() + 60_000).toISOString() },
      now,
    )
    bridge.send({ type: 'card.create', card })
    await app.expectFrame('card.create', (f) => f.card.id === card.id)
    c.set(c.now() + 61_000) // no timers fired: set() only moves the clock
    const late = await app.resolveCard(card, 'primary', payloadHash(bindingFrom(card)))
    expect((await app.expectFrame('error', (f) => f.ref === late.id)).code).toBe('card_expired')
  })
})
