// A `needs_you` the agent set with `set_status` ends when the owner answers the thread's last open card, as it does when the owner
// replies (needs-you-cleared.test.ts): before, the thread came back under Needs you once its card was approved (#2415).
import { bindingFrom, type CardT, payloadHash } from '@talos-app/protocol'
import { t, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildHome } from '../../../web/src/features/home/groups.ts'
import { startTestRelay, type TestRelay } from './harness.ts'
import { kit } from './helpers.ts'

vi.setConfig({ testTimeout: t(20_000) })

let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

const iso = () => new Date().toISOString()
const needsYou = (thread_id = 'general') => ({
  type: 'status',
  thread_id,
  state: 'needs_you',
  label: 'Which hotel?',
  since: iso(),
})
const store = () => (relay as TestRelay).runtime.store
const stateOf = (id = 'general') => store().getStatus(id)?.state
const hashOf = (card: CardT) => payloadHash(bindingFrom(card))

async function start() {
  relay = await startTestRelay()
  const k = kit(relay)
  const app = await k.connectedApp()
  const bridge = await k
    .bridge({ pinnedDevices: { [app.device.deviceId]: app.device.publicJwk }, consume: 'manual', verifyOwner: false })
    .connect()
  const mark = async (id = 'general') => {
    const from = app.rec.frames.length
    bridge.send(needsYou(id))
    await app.expectFrame('status', (f) => f.state === 'needs_you' && f.thread_id === id, { since: from })
  }
  const post = async (title: string, thread_id = 'general', more: Partial<CardT> = {}) => {
    const card = bridge.createCard({ thread_id, title, ...more })
    await app.expectFrame('card.create', (f) => f.card.id === card.id)
    return card
  }
  /** Answers the card and waits until the relay has taken the tap and the Mac has it. */
  const answer = async (card: CardT, action: 'primary' | 'revise' | 'kill' = 'primary') => {
    const sent = await app.resolveCard(card, action, hashOf(card))
    await app.expectFrame('ack', (f) => f.ref === sent.id)
    await bridge.expectFrame('card.resolve', (f) => f.id === sent.id, { direction: 'in' })
    return sent
  }
  return { k, app, bridge, mark, post, answer }
}

type World = Awaited<ReturnType<typeof start>>
/** The Mac's own word on a card. */
const update = async (w: World, card: CardT, state: CardT['state'], extra: Record<string, unknown> = {}) => {
  const since = w.app.rec.frames.length
  w.bridge.send({ type: 'card.update', card_id: card.id, state, ...extra })
  await w.app.expectFrame('card.update', (f) => f.card_id === card.id && f.state === state, { since })
}
const decision = (card: CardT, action = 'primary', at = iso()) => ({
  resolution: { action, at, edited: false, payload_hash: hashOf(card) },
})

/** What Home shows from what the relay holds: the ids under Needs you, and the number. */
function home() {
  const s = store()
  const m = buildHome(
    {
      cards: s.openCards(Date.now()),
      threads: [{ id: 'general', name: 'General', kind: 'agent', created_at: iso() } as never],
      statuses: Object.fromEntries(s.allStatuses().map((x) => [x.thread_id, x])),
      unread: {},
      inbox: [],
    },
    { nowMs: Date.now(), timeZone: 'UTC', localSnoozed: new Map() },
  )
  return { rows: m.groups.find((g) => g.id === 'needs_you')?.rows.map((r) => r.id), count: m.needsYouCount }
}

describe('answering the last open card', () => {
  it.each(['primary', 'revise', 'kill'] as const)('%s: ends needs_you and tells every device', async (action) => {
    const { k, app, mark, post, answer } = await start()
    const other = await k.connectedApp()
    await mark()
    const card = await post('Book it')
    expect(home()).toEqual({ rows: [card.id], count: 1 })
    const from = [app.rec.frames.length, other.rec.frames.length] as const
    await answer(card, action)
    const idle = (f: { state: string; thread_id: string }) => f.state === 'idle' && f.thread_id === 'general'
    await app.expectFrame('status', idle, { since: from[0] })
    await other.expectFrame('status', idle, { since: from[1] })
    expect(stateOf()).toBe('idle')
    expect(home()).toEqual({ rows: [], count: 0 })
  })

  it('allowing a permission leaves the agent`s own question open', async () => {
    const { mark, post, answer } = await start()
    await mark()
    await answer(await post('Run the tests', 'general', { kind: 'permission' }))
    expect(stateOf()).toBe('needs_you')
    await answer(await post('Book it'))
    expect(stateOf()).toBe('idle')
  })

  it('a second open card in the thread keeps it, until that one is answered too', async () => {
    const { mark, post, answer } = await start()
    await mark()
    const one = await post('One')
    const two = await post('Two')
    await answer(one)
    expect(store().getStatus('general')).toMatchObject({ state: 'needs_you', label: 'Which hotel?' })
    await answer(two)
    expect(stateOf()).toBe('idle')
  })
})

describe('what does not end it', () => {
  it('a needs_you set after the answer stays, through the Mac`s own update of that card and the same tap again', async () => {
    const { app, bridge, mark, post, answer } = await start()
    await mark()
    const card = await post('Book it')
    const sent = await answer(card)
    expect(stateOf()).toBe('idle')
    await mark() // the agent asks again
    const from = app.rec.frames.length
    app.send(sent) // its ack was lost
    await app.expectFrame('ack', (f) => f.ref === sent.id, { since: from })
    bridge.send({ type: 'card.update', card_id: card.id, state: 'done' })
    await app.expectFrame('card.update', (f) => f.card_id === card.id && f.state === 'done', { since: from })
    expect(stateOf()).toBe('needs_you')
  })

  it('an answer the Mac refuses: the open card lists the thread again, and answering it once more ends it', async () => {
    const { app, bridge, mark, post, answer } = await start()
    await mark()
    const card = await post('Book it')
    const sent = await answer(card)
    bridge.send({ type: 'error', ref: sent.id, code: 'stale', message: 'the clock is off' })
    await app.expectFrame('card.update', (f) => f.card_id === card.id && f.state === 'pending')
    expect(home()).toEqual({ rows: [card.id], count: 1 })
    await answer(card)
    expect(home()).toEqual({ rows: [], count: 0 })
  })
})

// The relay ends the mark as it takes the tap; the Mac judges the tap later, when it wakes, and may take none of it.
describe('an answer that decided nothing puts the mark back', () => {
  const refuse = async (w: World, sent: { id: string }, code: string) => {
    const since = w.app.rec.frames.length
    w.bridge.send({ type: 'error', ref: sent.id, code, message: 'no' })
    await w.app.expectFrame('error', (f) => f.ref === sent.id, { since })
  }
  /** The Mac woke after the card's expiry: what inbound-cards.ts sends. */
  const ranOut = async (w: World, card: CardT, sent: { id: string }) => {
    await update(w, card, 'expired', { reason: 'expired' })
    await refuse(w, sent, 'card_expired')
  }
  /** needs_you, a card, and its answer taken by the relay. */
  async function answered(action: 'primary' | 'revise' | 'kill' = 'primary') {
    const w = await start()
    await w.mark()
    const marked = store().getStatus('general')
    const card = await w.post('Book it')
    const sent = await w.answer(card, action)
    expect(stateOf()).toBe('idle')
    return { w, marked, card, sent }
  }
  const back = { rows: ['general'], count: 1 }

  it.each(['primary', 'revise', 'kill'] as const)('%s, but the card ran out while the Mac slept', async (action) => {
    const { w, marked, card, sent } = await answered(action)
    const other = await w.k.connectedApp()
    const from = [w.app.rec.frames.length, other.rec.frames.length] as const
    await ranOut(w, card, sent)
    expect(home()).toEqual(back)
    expect(store().getStatus('general')).toEqual(marked) // the same mark: a Mark done made on its row still fits
    const same = (f: { state: string; label?: string; since: string }) =>
      f.state === 'needs_you' && f.label === 'Which hotel?' && f.since === marked?.since
    await w.app.expectFrame('status', same, { since: from[0] })
    await other.expectFrame('status', same, { since: from[1] })
  })

  it('a relay restart in between keeps it', async () => {
    const { w, marked, card } = await answered()
    const { dir, bridgeKey } = relay as TestRelay
    await w.bridge.close()
    await (relay as TestRelay).stopKeepData()
    relay = await startTestRelay({ dir, bridgeKey })
    expect(stateOf()).toBe('idle')
    const bridge = await kit(relay).bridge({ consume: 'manual', verifyOwner: false }).connect()
    bridge.send({ type: 'card.update', card_id: card.id, state: 'expired' })
    await waitFor(() => stateOf() === 'needs_you', 5000, 'the mark to be back')
    expect(store().getStatus('general')).toEqual(marked)
  })

  it('the words of the kept mark are sealed in the database', async () => {
    await answered()
    const rows = store()
      .db.prepare("select value from core_state where key = 'needs_you_kept:general'")
      .all() as Array<{
      value: Buffer
    }>
    expect(rows).toHaveLength(1)
    expect(rows[0]?.value.toString('latin1')).not.toContain('hotel')
  })
})

// The owner pressed the button of the Mac's own popup: the relay sees no card.resolve, only the Mac's word (dialog-card.ts).
describe('answered on the Mac itself', () => {
  const none = { rows: [], count: 0 }

  it.each(['done', 'resolved', 'failed'] as const)('ends needs_you on every device (%s)', async (state) => {
    const w = await start()
    const other = await w.k.connectedApp()
    await w.mark()
    const card = await w.post('Trust this folder?')
    const from = [w.app.rec.frames.length, other.rec.frames.length] as const
    await update(w, card, state, decision(card))
    const idle = (f: { state: string; thread_id: string }) => f.state === 'idle' && f.thread_id === 'general'
    await w.app.expectFrame('status', idle, { since: from[0] })
    await other.expectFrame('status', idle, { since: from[1] })
    expect(home()).toEqual(none)
    expect(store().stateKeys('needs_you_kept:')).toEqual([]) // the Mac has already decided: nothing to bring back
  })
})
