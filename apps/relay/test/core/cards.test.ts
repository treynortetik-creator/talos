// Card state checks on the relay (spec 9 WP1 acceptance, 10.4): pending, expiry, hash, edits, step-up.
import { bindingFrom, Card, editedHash, type FrameOf, newUlid, payloadHash, signBridgeHttp } from '@talos-app/protocol'
import { buildCard, fakeClock, mkFrame, sleep, t } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { checkResolve } from '../../src/core/cards.ts'
import { startTestRelay, type TestRelay } from './harness.ts'
import { kit } from './helpers.ts'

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
    const first = await app.resolveCard(card, 'primary', hash)
    await bridge.expectFrame('card.resolve', (f) => f.id === first.id, { direction: 'in' })
    const acks = () => app.rec.of('ack', 'in').filter((f) => f.ref === first.id).length
    await vi.waitFor(() => expect(acks()).toBe(1))
    app.send(first)
    await vi.waitFor(() => expect(acks()).toBe(2))
    const second = await app.resolveCard(card, 'kill', hash)
    const err = await app.expectFrame('error', (f) => f.ref === second.id)
    expect(err.code).toBe('card_not_pending')
    await sleep(80)
    await vi.waitFor(() => expect(bridge.rec.of('card.resolve', 'in')).toHaveLength(1), { timeout: 10_000 })
  })

  it('a resolve after the card expired is card_expired, and the apps are told the card expired', async () => {
    const { c, k, app, bridge } = await setup({ fake: true })
    const card = bridge.createCard({ thread_id: 'general', title: 'Too late' })
    await app.expectFrame('card.create', (f) => f.card.id === card.id)
    const seen = app.lastSeq
    await app.close()
    await bridge.close()
    // a long jump with nobody connected: the sockets would otherwise be reaped for missing pongs (fake time passes in one step)
    c.jump(25 * 3_600_000)
    const back = k.app({ lastSeq: seen })
    await back.connect()
    const batch = await back.expectFrame('catchup.batch')
    const upd = batch.frames.find((f) => f.type === 'card.update') as unknown as {
      card_id: string
      state: string
      reason: string
    }
    expect(upd).toMatchObject({ card_id: card.id, state: 'expired', reason: 'expired' })
    expect(back.rec.of('ready', 'in')[0]?.open_cards).toEqual([])
    const late = await back.resolveCard(card, 'primary', payloadHash(bindingFrom(card)))
    expect((await back.expectFrame('error', (f) => f.ref === late.id)).code).toBe('card_expired')
  })

  it('a wrong payload_hash is card_hash_mismatch and nothing reaches the bridge', async () => {
    const { app, bridge } = await setup()
    const card = bridge.createCard({ thread_id: 'general', title: 'Hash' })
    await app.expectFrame('card.create', (f) => f.card.id === card.id)
    const sent = await app.resolveCard(card, 'primary', `sha256:${'0'.repeat(64)}`)
    expect((await app.expectFrame('error', (f) => f.ref === sent.id)).code).toBe('card_hash_mismatch')
    await sleep(80)
    expect(bridge.rec.of('card.resolve', 'in')).toHaveLength(0)
    // the card is still pending: a correct resolve goes through
    const ok = await app.resolveCard(card, 'primary', payloadHash(bindingFrom(card)))
    await bridge.expectFrame('card.resolve', (f) => f.id === ok.id, { direction: 'in' })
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

  it('open cards are in ready; a resolved or expired card is not', async () => {
    const { k, app, bridge } = await setup()
    const open = bridge.createCard({ thread_id: 'general', title: 'Still open' })
    const done = bridge.createCard({ thread_id: 'general', title: 'Done' })
    await app.expectFrame('card.create', (f) => f.card.id === done.id)
    bridge.send({ type: 'card.update', card_id: done.id, state: 'done' })
    await app.expectFrame('card.update', (f) => f.card_id === done.id && f.state === 'done')
    const late = await k.connectedApp()
    expect(late.rec.of('ready', 'in')[0]?.open_cards?.map((c) => c.id)).toEqual([open.id])
  })

  it("a stored card that repeats a key: an older app's tap (both copies changed) is card_hash_mismatch; the new one passes", async () => {
    const { c } = await setup({ fake: true })
    const store = (relay as TestRelay).runtime.store
    const card = Card.parse({
      ...buildCard({ thread_id: 'general', title: 'Older card', kind: 'email' }),
      fields: [
        { key: 'cc', label: 'Cc', value: 'nobody@example.com', editable: false },
        { key: 'cc', label: 'Cc', value: 'nobody@example.com', editable: true },
      ],
    })
    card.payload_hash = payloadHash(bindingFrom(card))
    store.putCard(card) // as a relay holding it from before the fix, past the create check
    const binding = bindingFrom(card)
    const edited = { fields: [{ key: 'cc', value: 'other@example.net' }] }
    const oldStyle = payloadHash({
      ...binding,
      fields: binding.fields.map((f) => (f.key === 'cc' ? { ...f, value: 'other@example.net' } : { ...f })),
    })
    const tap = (edited_hash: string) =>
      checkResolve(store, c, {
        ...mkFrame('card.resolve'),
        card_id: card.id,
        action: 'primary',
        payload_hash: card.payload_hash,
        edited,
        edited_hash,
      } as FrameOf<'card.resolve'>)
    expect(tap(oldStyle)).toMatchObject({ ok: false, code: 'card_hash_mismatch' })
    expect(tap(editedHash(binding, edited))).toMatchObject({ ok: true })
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
    await sleep(t(60)) // timing-ok: negative window, nothing reaches the app after the refusal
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
    await sleep(60)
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

it('a notification Approve for an unknown card is refused with 404, and its claim is rolled back so a retry runs fresh', async () => {
  relay = await startTestRelay()
  const r = relay
  const frame = {
    id: newUlid(),
    ts: new Date().toISOString(),
    grant: 'g'.repeat(8),
    body: 'b',
    asig: 'a',
    device_id: 'd_aaaaaaaaaaaaaaaaaaaa',
  }
  const act = { a: 'approve', card_id: `c_${newUlid()}`, shown: 's', payload_hash: 'h' }
  const run = () => r.runtime.hub.acceptNativeAct({ frame, act } as never, { type: 'native.act', id: frame.id })
  expect(run()).toMatchObject({ ok: false, status: 404, code: 'card_not_pending' })
  // the refusal rolled the claim back: the same id is refused for the same reason, never answered "duplicate"
  expect(run()).toMatchObject({ ok: false, status: 404, code: 'card_not_pending' })
})

describe('a card this relay never had', () => {
  it('is not pending, in words the app knows, and nothing goes to the Mac', async () => {
    const r = await startTestRelay()
    try {
      const app = await kit(r).connectedApp()
      const id = `c_${newUlid()}`
      const f = await app.sign({
        ...mkFrame('card.resolve'),
        card_id: id,
        action: 'kill',
        payload_hash: `sha256:${'0'.repeat(64)}`,
      })
      app.send(f)
      expect((await app.expectFrame('error', (e) => e.ref === f.id)).code).toBe('card_not_pending')
      expect(r.runtime.store.outboxDepth()).toBe(0)
    } finally {
      await r.stop()
    }
  })
})
