import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { bindingFrom, type CardT, ChannelMeta, editedHash, payloadHash } from '@talos-app/protocol'
import { fakeClock, mkFrame, t } from '@talos-app/testkit'
import {
  eventually,
  type Harness,
  pushCardResolvePastRelay,
  sleep,
  startHarness,
  tempHome,
  waitFor,
} from './helpers.ts'

let h: Harness
afterEach(async () => h?.stop())

const cardArgs = (extra: Record<string, unknown> = {}) => ({
  thread_id: 'general',
  kind: 'message',
  title: 'Send the update',
  primary_label: 'Send',
  kill_label: 'Kill draft',
  risk: 'low',
  origin: 'chat',
  destination: [{ label: 'To', value: 'someone@example.com' }],
  body: 'Draft body',
  fields: [
    { key: 'subject', label: 'Subject', value: 'Update', editable: true },
    { key: 'cc', label: 'Cc', value: 'nobody@example.com' },
  ],
  ...extra,
})

async function makeCard(extra: Record<string, unknown> = {}): Promise<CardT> {
  const res = await h.bridge.callTool('card', cardArgs(extra))
  expect(res.isError, res.content[0]?.text).toBeFalsy()
  const id = /card (c_[0-9A-HJKMNP-TV-Z]{26})/.exec(res.content[0]?.text ?? '')?.[1]
  return (await h.relay.expectFrame('card.create', (f) => f.card.id === id, { direction: 'from_bridge' })).card
}

const errFor = async (id: string) =>
  (await h.relay.expectFrame('error', (f) => f.ref === id, { direction: 'from_bridge' })).code

describe('cards', () => {
  test('primary resolves once: card_action, approved file, card.update; a second resolve is card_not_pending', async () => {
    h = await startHarness()
    const card = await makeCard()
    await h.app.resolveCard(card, 'primary', card.payload_hash)
    await h.waitNotes(1)
    const n = h.notes[0]
    const meta = ChannelMeta.parse(n?.meta)
    expect(meta.kind).toBe('card_action')
    expect(meta.card_action).toBe('primary')
    expect(meta.card_id).toBe(card.id)
    const approved = JSON.parse(readFileSync(meta.payload_path as string, 'utf8'))
    expect(payloadHash(approved)).toBe(card.payload_hash)
    const upd = await h.relay.expectFrame('card.update', (f) => f.state === 'resolved', { direction: 'from_bridge' })
    expect(upd.resolution?.action).toBe('primary')
    expect(upd.resolution?.edited).toBe(false)
    // The relay stops a second tap on its own (see the FakeRelay parity test); this one goes past it to the Mac's ledger.
    const again = await pushCardResolvePastRelay(h, card, card.payload_hash)
    expect(await errFor(again.id)).toBe('card_not_pending')
    expect(h.notes).toHaveLength(1)
  })

  test('a No is told to the agent as KILL, never as PRIMARY, and leaves no approval file', async () => {
    h = await startHarness()
    const card = await makeCard()
    await h.app.resolveCard(card, 'kill', card.payload_hash)
    await h.waitNotes(1)
    expect(h.notes[0]?.content).toContain('→ KILL')
    expect(h.notes[0]?.content).not.toContain('PRIMARY')
    expect(h.notes[0]?.meta.card_action).toBe('kill')
    expect(h.notes[0]?.meta.payload_path).toBeUndefined()
    expect(existsSync(join(h.home, 'approved', `${card.id}.json`))).toBe(false)
  })

  test('a wrong hash is rejected with card_hash_mismatch and nothing is delivered', async () => {
    h = await startHarness()
    const card = await makeCard()
    for (const flip of [
      { allow_edit: !card.allow_edit },
      { allow_revise: !card.allow_revise },
      { origin: 'background' as const },
    ]) {
      const altered = await pushCardResolvePastRelay(h, card, payloadHash(bindingFrom({ ...card, ...flip })))
      expect(await errFor(altered.id)).toBe('card_hash_mismatch')
    }
    const wrong = await pushCardResolvePastRelay(h, card, `sha256:${'f'.repeat(64)}`)
    expect(await errFor(wrong.id)).toBe('card_hash_mismatch')
    expect(h.notes).toHaveLength(0)
    expect(h.bridge.ctx.ledger.get(card.id)?.state).toBe('pending')
    await h.relay.expectFrame('card.update', (f) => f.reason === 'hash_mismatch', { direction: 'from_bridge' })
  })

  test('an edit of a non-editable field is rejected with card_edit_forbidden', async () => {
    h = await startHarness()
    const card = await makeCard()
    const binding = bindingFrom(card)
    const edited = { fields: [{ key: 'cc', value: 'attacker@example.net' }] }
    const f = await h.app.resolveCard(card, 'primary', card.payload_hash, {
      edited,
      edited_hash: editedHash(binding, edited),
    })
    expect(await errFor(f.id)).toBe('card_edit_forbidden')
    expect(h.notes).toHaveLength(0)
  })

  test('a wrong edited_hash, an unknown field and a body edit on a non-body kind are rejected', async () => {
    h = await startHarness()
    const card = await makeCard({ kind: 'decision', destination: [] })
    const binding = bindingFrom(card)
    const body = { fields: [], body: 'new' }
    const f1 = await pushCardResolvePastRelay(h, card, card.payload_hash, 'primary', {
      edited: body,
      edited_hash: editedHash(binding, body),
    })
    expect(await errFor(f1.id)).toBe('card_edit_forbidden') // decision card: body not editable
    const ok = { fields: [{ key: 'subject', value: 'New' }] }
    const f2 = await pushCardResolvePastRelay(h, card, card.payload_hash, 'primary', {
      edited: ok,
      edited_hash: `sha256:${'0'.repeat(64)}`,
    })
    expect(await errFor(f2.id)).toBe('card_edit_forbidden')
    const unknown = { fields: [{ key: 'nope', value: 'x' }] }
    const f3 = await pushCardResolvePastRelay(h, card, card.payload_hash, 'primary', {
      edited: unknown,
      edited_hash: editedHash(binding, unknown),
    })
    expect(await errFor(f3.id)).toBe('card_edit_forbidden')
  })

  test('a valid edit resolves with card_edited=true and the approved file holds the edited binding', async () => {
    h = await startHarness()
    const card = await makeCard()
    const binding = bindingFrom(card)
    const edited = { fields: [{ key: 'subject', value: 'Better subject' }], body: 'Better body' }
    const eh = editedHash(binding, edited)
    await h.app.resolveCard(card, 'primary', card.payload_hash, { edited, edited_hash: eh })
    await h.waitNotes(1)
    const meta = ChannelMeta.parse(h.notes[0]?.meta)
    expect(meta.card_edited).toBe('true')
    expect(h.notes[0]?.content).toContain('Edited: yes')
    expect(h.notes[0]?.content).toContain(eh)
    const approved = JSON.parse(readFileSync(meta.payload_path as string, 'utf8'))
    expect(approved.body).toBe('Better body')
    expect(approved.fields.find((f: { key: string }) => f.key === 'subject').value).toBe('Better subject')
    expect(payloadHash(approved)).toBe(eh)
  })

  test('an older stored card that repeats a key: editing the editable copy leaves the read-only copy as shown', async () => {
    h = await startHarness()
    const a = await makeCard()
    // inserted straight into the ledger, as a card made before duplicate keys were refused
    const old = {
      ...a,
      id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4D1',
      fields: [
        { key: 'cc', label: 'Cc', value: 'nobody@example.com', editable: false, multiline: false },
        { key: 'cc', label: 'Cc', value: 'nobody@example.com', editable: true, multiline: false },
      ],
    } as CardT
    old.payload_hash = payloadHash(bindingFrom(old))
    h.bridge.ctx.ledger.create(old)
    const binding = bindingFrom(old)
    const edited = { fields: [{ key: 'cc', value: 'other@example.net' }] }
    const eh = editedHash(binding, edited)
    await pushCardResolvePastRelay(h, old, old.payload_hash, 'primary', { edited, edited_hash: eh })
    await h.waitNotes(1)
    const meta = ChannelMeta.parse(h.notes[0]?.meta)
    const approved = JSON.parse(readFileSync(meta.payload_path as string, 'utf8'))
    expect(approved.fields).toEqual([
      { key: 'cc', label: 'Cc', value: 'nobody@example.com', editable: false, multiline: false },
      { key: 'cc', label: 'Cc', value: 'other@example.net', editable: true, multiline: false },
    ])
    // what the agent gets is exactly what the owner saw, with only the editable copy changed
    expect(payloadHash(approved)).toBe(eh)
    expect({ ...approved, fields: approved.fields.slice(0, 1) }).toEqual({
      ...binding,
      fields: binding.fields.slice(0, 1),
    })
  })

  // #2225: the relay is put back to a backup from before the card
  test(
    'a waiting card the relay lost is sent again after a reconnect and can be answered; an answered one is not',
    async () => {
      h = await startHarness({ bridge: { random: () => -1.9 } }) // redials after 40 ms, not a second
      const creates = (id: string) =>
        h.relay.rec.of('card.create', 'from_bridge').filter((f) => (f as { card: CardT }).card.id === id)
      const answered = await makeCard({ title: 'Answered' })
      const waiting = await makeCard()
      await h.app.resolveCard(answered, 'kill', answered.payload_hash)
      await waitFor(() => h.bridge.ctx.ledger.get(answered.id)?.state !== 'pending', t(5000))
      await waitFor(() => h.bridge.ctx.store.outboxCount() === 0, t(5000))
      const relay = h.relay as unknown as { cards: { cards: Map<string, unknown> }; seenBridgeIds: Map<string, number> }
      relay.cards.cards.clear()
      relay.seenBridgeIds.clear()
      h.relay.dropBridge()
      await waitFor(() => creates(waiting.id).length === 2, t(15_000))
      expect(creates(waiting.id)[1]).toEqual(creates(waiting.id)[0] as never)
      await h.app.resolveCard(waiting, 'primary', waiting.payload_hash)
      await waitFor(() => h.bridge.ctx.ledger.get(waiting.id)?.state === 'resolved', t(5000))
      expect(creates(answered.id)).toHaveLength(1)
    },
    t(100_000),
  )

  test('a card past its expiry at startup expires once on the first sweep', async () => {
    const clock = fakeClock(new Date().toISOString())
    h = await startHarness({ clock })
    const card = await makeCard({ expires_in_s: 60 })
    await h.bridge.stop()
    clock.advance(3600_000)
    // a fresh bridge process over the same home
    const { Bridge } = await import('../src/bridge.ts')
    const { nullLogger } = await import('../src/log.ts')
    const b2 = await Bridge.create({ env: h.bridge.ctx.env, logger: nullLogger, clock, inbound: { settleMs: 10 } })
    const seen: string[] = []
    b2.setEmit(async (n) => {
      seen.push(n.meta.card_action as string)
    })
    b2.expiry.sync()
    await waitFor(() => seen.length === 1)
    b2.expiry.sync()
    await sleep(30)
    await eventually(() => expect(seen).toEqual(['expired']))
    expect(b2.ctx.ledger.get(card.id)?.state).toBe('expired')
    await b2.stop()
  })

  /** Runs `during` once, while the card.create of the card replacing `a` is waiting on the relay. */
  function whileSending(a: CardT, during: (b: CardT) => Promise<void>) {
    const t = h.bridge.ctx.transport
    const send = t.sendDurable.bind(t)
    t.sendDurable = async (frame) => {
      if (frame.type !== 'card.create' || frame.card.supersedes !== a.id) return send(frame)
      const r = await send(frame)
      await during(frame.card)
      return r
    }
  }

  const approve = (c: CardT) => h.app.resolveCard(c, 'primary', c.payload_hash)
  const refused = () => h.relay.expectFrame('error', (f) => f.code === 'card_not_pending', { direction: 'from_bridge' })
  const notedCards = () => h.notes.map((n) => `${n.meta.card_id} ${n.meta.card_action}`)
  const replace = (a: CardT) => h.bridge.callTool('card', cardArgs({ supersedes: a.id, body: 'Draft body v2' }))
  const replacement = async (a: CardT) =>
    (await h.relay.expectFrame('card.create', (f) => f.card.supersedes === a.id, { direction: 'from_bridge' })).card
  const closedForApps = (id: string) =>
    h.relay.expectFrame('card.update', (u) => u.card_id === id && u.state === 'superseded', {
      direction: 'from_bridge',
    })

  test('the old card approved, then the new one, during the send: only the old approval stands', async () => {
    h = await startHarness()
    const a = await makeCard()
    whileSending(a, async (b) => {
      await approve(a)
      await h.waitNotes(1)
      await approve(b)
      await refused()
    })
    expect((await replace(a)).isError).toBe(true)
    const b = await replacement(a)
    expect(notedCards()).toEqual([`${a.id} primary`])
    expect(h.bridge.ctx.ledger.get(b.id)?.resolution).toBeNull()
  })

  test('the new card approved, then the old one, during the send: only the new approval stands', async () => {
    h = await startHarness()
    const a = await makeCard()
    whileSending(a, async (b) => {
      await approve(b)
      await h.waitNotes(1)
      await approve(a)
      await refused()
    })
    const res = await replace(a)
    expect(res.isError, res.content[0]?.text).toBeFalsy()
    const b = await replacement(a)
    expect(notedCards()).toEqual([`${b.id} primary`])
    expect(h.bridge.ctx.ledger.get(a.id)?.state).toBe('superseded')
    await closedForApps(a.id)
  })

  test("a card the bridge made, or of a kind the agent cannot make, is not the agent's to supersede", async () => {
    h = await startHarness()
    const a = await makeCard()
    const ledger = h.bridge.ctx.ledger
    const rehash = (c: CardT): CardT => ({ ...c, payload_hash: payloadHash(bindingFrom(c)) })
    const theBridges = rehash({ ...a, id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4B1' })
    ledger.create(theBridges, 'bridge')
    const permission = rehash({ ...a, id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4B2', kind: 'permission' } as CardT)
    ledger.create(permission)
    for (const id of [theBridges.id, permission.id]) {
      const res = await h.bridge.callTool('card', cardArgs({ supersedes: id }))
      expect(res.isError, id).toBe(true)
      expect(res.content[0]?.text).toMatch(/supersedes/)
      expect(ledger.get(id)?.state).toBe('pending')
    }
  })
})

// L15: an in-app tap is timed like a notification's Approve. The 10-minute rule is judged at the relay's stamp (the moment the
// relay took the tap), and the owner's device-signed `ts` may be at most twelve hours old on the Mac's clock. The card's own
// deadline, the hash, the card state and replays are the ledger's and stay as they were.
describe('an in-app tap made before the Mac slept', () => {
  const HOUR = 3_600_000
  /** The tap as the app signs it, delivered the way the relay does: stamped at `stampAgoMs` before now (a frame past the relay keeps it). */
  async function tap(
    card: { id: string },
    hash: string,
    o: { tsAgoMs: number; stampAgoMs: number; action?: 'primary' | 'kill'; tsAheadMs?: number },
  ) {
    const ts = new Date(Date.now() - o.tsAgoMs + (o.tsAheadMs ?? 0)).toISOString()
    const signed = await h.app.sign({
      ...mkFrame('card.resolve'),
      card_id: card.id,
      action: o.action ?? 'primary',
      payload_hash: hash,
      ts,
    })
    const stamped = { ...signed, relay: { seq: 1, received_at: new Date(Date.now() - o.stampAgoMs).toISOString() } }
    h.relay.sendToBridge(stamped, { durable: true })
    return String(stamped.id)
  }

  test('a tap three hours old that the relay took at once is run', async () => {
    h = await startHarness()
    const card = await makeCard({ expires_in_s: 24 * 3600 })
    await tap(card, card.payload_hash, { tsAgoMs: 3 * HOUR, stampAgoMs: 3 * HOUR - 1000 })
    await h.waitNotes(1)
    expect(h.notes[0]?.meta.card_action).toBe('primary')
    expect(h.bridge.ctx.ledger.get(card.id)?.state).toBe('resolved')
    expect(h.notes).toHaveLength(1)
  })

  test('a tap the phone held for three hours before the relay took it is still expired, as before', async () => {
    h = await startHarness()
    const card = await makeCard({ expires_in_s: 24 * 3600 })
    const id = await tap(card, card.payload_hash, { tsAgoMs: 3 * HOUR, stampAgoMs: 0 })
    expect(await errFor(id)).toBe('card_expired')
    expect(h.bridge.ctx.ledger.get(card.id)?.state).toBe('expired')
  })

  // A refusal the owner never hears of must not be lost with the socket: the relay says the tap went through, and only the
  // refusal puts the card back in the app (the relay's rollbackRejectedResolve). Same rule as a message and a notification tap.
  describe('a refused tap whose refusal dies with the socket', () => {
    /** A signed, stamped card.resolve the test can hand over again. */
    async function stampedTap(card: { id: string; payload_hash: string }, tsAgoMs: number) {
      const signed = await h.app.sign({
        ...mkFrame('card.resolve'),
        card_id: card.id,
        action: 'primary',
        payload_hash: card.payload_hash,
        ts: new Date(Date.now() - tsAgoMs).toISOString(),
      })
      return { ...signed, relay: { seq: 1, received_at: new Date(Date.now() - tsAgoMs + 1000).toISOString() } }
    }
    const errorsFor = (id: string) =>
      h.relay.frames.filter((x) => x.direction === 'from_bridge' && x.frame.type === 'error' && x.frame.ref === id)
    /** The bridge's send of an error frame fails while `state.drop` is set (the socket went down before it left). */
    function dropRefusals() {
      const transport = h.bridge.ctx.transport
      const real = transport.sendEphemeral.bind(transport)
      const state = { drop: true, tried: 0, acks: 0 }
      transport.sendEphemeral = (frame) => {
        if (frame.type === 'ack' && frame.stage === 'consumed') state.acks++
        if (state.drop && frame.type === 'error') {
          state.tried++
          return false
        }
        return real(frame)
      }
      return state
    }

    test(
      'is not marked seen or acked; the replay refuses it again, once, and the card stays pending',
      async () => {
        h = await startHarness()
        const card = await makeCard({ expires_in_s: 48 * 3600 })
        const f = await stampedTap(card, 13 * HOUR) // the Mac clock refuses it as stale
        const state = dropRefusals()
        h.relay.sendToBridge(f, { durable: true })
        await waitFor(() => state.tried === 1, 5000, 'the bridge to try the refusal')
        await h.bridge.inbound?.idle()
        expect(h.bridge.ctx.store.hasSeen(f.id)).toBe(false) // not forgotten
        expect(state.acks).toBe(0)
        state.drop = false
        h.relay.sendToBridge(f, { durable: true }) // the relay replays it on the next hello
        expect(await errFor(String(f.id))).toBe('stale')
        expect(errorsFor(String(f.id))).toHaveLength(1)
        expect(h.bridge.ctx.store.seenOutcome(String(f.id))).toBe('rejected:stale')
        expect(h.bridge.ctx.ledger.get(card.id)?.state).toBe('pending')
        expect(h.notes).toHaveLength(0)
      },
      t(30_000),
    )
  })

  test('the card own deadline still wins: a tap made in time but read after the deadline is expired', async () => {
    h = await startHarness()
    const ledger = h.bridge.ctx.ledger
    const card = await makeCard({ expires_in_s: 3600 })
    const expires = Date.parse(card.expires_at)
    const input = {
      card_id: card.id,
      action: 'primary' as const,
      payload_hash: card.payload_hash,
      ts: new Date(expires - 2 * HOUR).toISOString(),
    }
    const late = ledger.resolve(input, expires + 1000, { ageAtMs: expires - 2 * HOUR + 1000, maxTapAgeMs: 12 * HOUR })
    expect(!late.ok && late.code).toBe('card_expired')
    expect(ledger.get(card.id)?.state).toBe('expired')
  })
})

test('a relay-rejected card leaves the owner message unanswered', async () => {
  h = await startHarness({
    relay: {
      rejectBridgeFrame: (frame) =>
        frame.type === 'card.create' ? { code: 'bad_frame', message: 'card rejected' } : undefined,
    },
  })
  await h.app.sendMessage('general', 'First question')
  await h.waitNotes(1)
  const res = await h.bridge.callTool('card', cardArgs())
  expect(res.isError).toBe(true)
  expect(res.content[0]?.text).toContain('card rejected')
  const { card } = await h.relay.expectFrame('card.create', undefined, { direction: 'from_bridge' })
  expect(h.bridge.ctx.ledger.get(card.id)?.state).toBe('expired')
  expect(h.bridge.ctx.seen.unansweredIds('general')).toEqual(new Set([h.notes[0]!.meta.message_id]))
})

test('an owner message arriving during a card attachment upload stays unanswered', async () => {
  h = await startHarness()
  const { media, seen } = h.bridge.ctx
  const path = join(tempHome('card-file-'), 'draft.txt')
  writeFileSync(path, 'Draft')
  const reached = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const upload = media.upload.bind(media)
  media.upload = async (...args) => {
    reached.resolve()
    await resume.promise
    return upload(...args)
  }
  const pending = h.bridge.callTool('card', cardArgs({ attachments: [path] }))
  await reached.promise
  let id: string
  try {
    await h.app.sendMessage('general', 'When is the next meeting?')
    await h.waitNotes(1)
    id = h.notes.find((n) => n.content.includes('next meeting'))!.meta.message_id as string
    expect(seen.unansweredIds('general')).toContain(id)
  } finally {
    resume.resolve()
  }
  expect((await pending).isError).toBeFalsy()
  expect(seen.unansweredIds('general')).toContain(id)
})
