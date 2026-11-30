// Needs-you prompts on the relay: the feature flag, the dialog card carried unchanged, the owner's choice carried signed, and
// the first answer winning.
import {
  bindingFrom,
  type CardT,
  composeDialogCard,
  composeSignInCard,
  editedHash,
  NATIVE_APPROVABLE_KINDS,
  NEEDS_YOU_FEATURE,
  newId,
  payloadHash,
  SIGNIN_CARD_FEATURE,
  SIGNIN_CODE_FIELD,
  TURN_PUSH_FEATURE,
} from '@talos-app/protocol'
import { sleep, t, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startTestRelay, type TestRelay } from './harness.ts'
import { kit } from './helpers.ts'

vi.setConfig({ testTimeout: t(20_000) })

let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

async function setup() {
  relay = await startTestRelay({})
  const k = kit(relay)
  const app = await k.connectedApp()
  const bridge = await k
    .bridge({ pinnedDevices: { [app.device.deviceId]: app.device.publicJwk }, consume: 'manual', verifyOwner: false })
    .connect()
  return { k, app, bridge }
}

const dialogCard = (): CardT => {
  const now = Date.now()
  return composeDialogCard({
    card_id: newId('c'),
    thread_id: 'general',
    thread_name: 'General',
    now,
    dialog: {
      id: 'k3Xv9QpT2mLw8ZrNa5HdBe',
      kind: 'trust',
      subject: '~/Documents/x',
      options: ['No, exit', 'Yes, I trust this folder'],
      cursor: 1,
      seen_at: new Date(now).toISOString(),
      expires_at: new Date(now + 900_000).toISOString(),
    },
  }) as CardT
}

describe('needs-you prompts', () => {
  it('the relay lists needs-you/1, so a bridge knows it understands kind:dialog', async () => {
    const { bridge } = await setup()
    const ready = await bridge.expectFrame('ready', undefined, { direction: 'in' })
    expect(ready.features).toContain(NEEDS_YOU_FEATURE)
  })

  it('lists signin-card/1 (its web build has the code box) only to a bridge that reads a longer ready, and never to an app', async () => {
    relay = await startTestRelay({})
    const k = kit(relay)
    const app = await k.connectedApp()
    const old = await k.bridge({ pinnedDevices: {} }).connect()
    expect((await old.expectFrame('ready', undefined, { direction: 'in' })).features).not.toContain(SIGNIN_CARD_FEATURE)
    old.close()
    const bridge = await k.bridge({ pinnedDevices: {}, features: [TURN_PUSH_FEATURE] }).connect()
    expect((await bridge.expectFrame('ready', undefined, { direction: 'in' })).features).toContain(SIGNIN_CARD_FEATURE)
    expect((await app.expectFrame('ready', undefined, { direction: 'in' })).features).not.toContain(SIGNIN_CARD_FEATURE)
  })

  it('carries the dialog card to the app unchanged, and a notification can never approve it', async () => {
    const { app, bridge } = await setup()
    const card = dialogCard()
    bridge.send({ type: 'card.create', card })
    const got = await app.expectFrame('card.create', (f) => f.card.id === card.id)
    expect(got.card.kind).toBe('dialog')
    expect(got.card.payload_hash).toBe(card.payload_hash)
    expect(got.card.payload).toEqual(card.payload)
    expect(NATIVE_APPROVABLE_KINDS).not.toContain('dialog')
  })

  it("carries the owner's choice, signed, to the bridge", async () => {
    const { app, bridge } = await setup()
    const card = dialogCard()
    bridge.send({ type: 'card.create', card })
    await app.expectFrame('card.create', (f) => f.card.id === card.id)
    const sent = await app.resolveCard(card, 'primary', payloadHash(bindingFrom(card)), { choice: 1 })
    const got = await bridge.expectFrame('card.resolve', (f) => f.id === sent.id, { direction: 'in' })
    expect(got.choice).toBe(1)
    expect(got.osig).toBe(sent.osig)
  })

  it('a second answer is card_not_pending and only the first reaches the bridge', async () => {
    const { app, bridge } = await setup()
    const card = dialogCard()
    bridge.send({ type: 'card.create', card })
    await app.expectFrame('card.create', (f) => f.card.id === card.id)
    const hash = payloadHash(bindingFrom(card))
    const first = await app.resolveCard(card, 'primary', hash, { choice: 1 })
    await bridge.expectFrame('card.resolve', (f) => f.id === first.id, { direction: 'in' })
    const second = await app.resolveCard(card, 'primary', hash, { choice: 0 })
    expect((await app.expectFrame('error', (f) => f.ref === second.id)).code).toBe('card_not_pending')
    // timing-ok: nothing should reach the bridge, so there is no event to wait for
    await sleep(80)
    expect(bridge.rec.of('card.resolve', 'in')).toHaveLength(1)
  })

  it('refuses a choice outside 0 to 5 before it reaches the bridge', async () => {
    const { app, bridge } = await setup()
    const card = dialogCard()
    bridge.send({ type: 'card.create', card })
    await app.expectFrame('card.create', (f) => f.card.id === card.id)
    const bad = await app.resolveCard(card, 'primary', payloadHash(bindingFrom(card)), { choice: 9 })
    expect((await app.expectFrame('error', (f) => f.ref === bad.id)).code).toBe('bad_frame')
    // timing-ok: nothing should reach the bridge, so there is no event to wait for
    await sleep(80)
    expect(bridge.rec.of('card.resolve', 'in')).toHaveLength(0)
  })

  it("refuses an answers tap that doesn't fit the card's questions, and carries the one that does", async () => {
    const { app, bridge } = await setup()
    const asking = (questions: boolean): CardT => {
      const now = Date.now()
      return composeDialogCard({
        card_id: newId('c'),
        thread_id: 'general',
        thread_name: 'General',
        now,
        dialog: {
          id: questions ? 'Tb4Zq3LmWt5RcXvNa2KdBe' : 'k3Xv9QpT2mLw8ZrNa5HdBe',
          kind: 'agent_question',
          subject: questions ? null : 'Which color do you prefer?',
          options: questions ? [] : ['Red', 'Blue'],
          cursor: null,
          ...(questions
            ? {
                questions: [
                  { header: 'Color', question: 'Which color do you prefer?', options: ['Red', 'Blue'] },
                  { header: 'Size', question: 'Which size do you want?', options: ['Small', 'Large'] },
                ],
              }
            : {}),
          seen_at: new Date(now).toISOString(),
          expires_at: new Date(now + 900_000).toISOString(),
        },
      }) as CardT
    }
    const card = asking(true)
    const single = asking(false)
    for (const c of [card, single]) {
      expect(c).not.toBeNull()
      bridge.send({ type: 'card.create', card: c })
      await app.expectFrame('card.create', (f) => f.card.id === c.id)
    }
    const hash = payloadHash(bindingFrom(card))
    const refused: Array<[CardT, Record<string, unknown>]> = [
      [card, { answers: [{ choice: 0 }] }], // one answer for two questions
      [card, { answers: [{ choice: 0 }, { choice: 5 }] }], // not one of the options
      [card, { choice: 0 }], // a one-question tap on a card of several
      [single, { answers: [{ choice: 0 }, { choice: 1 }] }], // answers for a card with one question
    ]
    for (const [c, extra] of refused) {
      const bad = await app.resolveCard(c, 'primary', payloadHash(bindingFrom(c)), extra)
      expect((await app.expectFrame('error', (f) => f.ref === bad.id)).code, JSON.stringify(extra)).toBe('bad_frame')
    }
    // the card is still pending: the right tap goes through, and it is the only one the computer ever saw
    const good = await app.resolveCard(card, 'primary', hash, { answers: [{ choice: 0 }, { choice: 1 }] })
    await bridge.expectFrame('card.resolve', (f) => f.id === good.id, { direction: 'in' })
    expect(bridge.rec.of('card.resolve', 'in')).toHaveLength(1)
  })

  it('shows every app who answered, and the result', async () => {
    const { app, bridge } = await setup()
    const card = dialogCard()
    bridge.send({ type: 'card.create', card })
    await app.expectFrame('card.create', (f) => f.card.id === card.id)
    const at = new Date().toISOString()
    bridge.send({
      type: 'card.update',
      card_id: card.id,
      state: 'done',
      resolution: { action: 'primary', at, edited: false, payload_hash: card.payload_hash, by: "Alex's iPhone" },
      result: { ok: true, text: 'Trusted ~/Documents/x', at, ran: true },
    })
    const upd = await app.expectFrame('card.update', (f) => f.card_id === card.id)
    expect(upd.resolution?.by).toBe("Alex's iPhone")
    expect(upd.result?.text).toBe('Trusted ~/Documents/x')
  })

  it("drops a sign-in card's code from its stored copy once the computer has taken the tap", async () => {
    const { app, bridge } = await setup()
    const code = 'SecretSignInCode123456'
    const card = composeSignInCard({
      card_id: newId('c'),
      prompt: {
        id: 'Hc4Pq9ZtLm2Xw7RvNa5KdB',
        url: 'https://claude.ai/oauth/authorize?code=true&state=abc',
        thread: null,
        retry: false,
        expires_at: new Date(Date.now() + 900_000).toISOString(),
      },
      thread_id: 'general',
      thread_name: 'General',
      now: Date.now(),
    }) as CardT
    bridge.send({ type: 'card.create', card })
    await app.expectFrame('card.create', (f) => f.card.id === card.id)
    const edited = { fields: [{ key: SIGNIN_CODE_FIELD, value: code }] }
    const sent = await app.resolveCard(card, 'primary', card.payload_hash, {
      edited,
      edited_hash: editedHash(bindingFrom(card), edited),
    })
    await bridge.expectFrame('card.resolve', (f) => f.id === sent.id, { direction: 'in' })
    const store = (relay as TestRelay).runtime.store
    const stored = () => JSON.stringify(store.getEventByFrameId(sent.id))
    // the computer has not taken it yet: the copy it will be sent again from still has the code
    expect(stored()).toContain(code)
    expect(bridge.consume(sent.id)).toBe(true)
    await waitFor(() => !stored().includes(code), t(5_000), 'the code to be dropped')
    // the event stays, so a device that was away still learns the card was answered
    expect(store.getEventByFrameId(sent.id)).toMatchObject({ type: 'card.resolve', card_id: card.id })
    // what a device catching up is sent comes from these rows
    expect(JSON.stringify(store.appEventsAfter(0, 100))).not.toContain(code)
  })
})
