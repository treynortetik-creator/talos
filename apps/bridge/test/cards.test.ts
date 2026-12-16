import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { bindingFrom, type CardT, ChannelMeta, editedHash, newUlid, parseFrame, payloadHash } from '@talos-app/protocol'
import { fakeClock, mkFrame, t } from '@talos-app/testkit'
import {
  advanceSteps,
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
  test('the ledger hash is payloadHash(binding) and card.create parses', async () => {
    h = await startHarness()
    const res = await h.bridge.callTool('card', cardArgs())
    expect(res.content[0]?.text).toMatch(/^card c_[0-9A-HJKMNP-TV-Z]{26} pending, expires \S+, sha256:[0-9a-f]{64}$/)
    const f = await h.relay.expectFrame('card.create', undefined, { direction: 'from_bridge' })
    expect(parseFrame(f, { direction: 'bridge_to_relay' }).ok).toBe(true)
    expect(f.card.payload_hash).toBe(payloadHash(bindingFrom(f.card)))
    const row = h.bridge.ctx.ledger.get(f.card.id)
    expect(row?.payload_hash).toBe(f.card.payload_hash)
    expect(row?.state).toBe('pending')
    expect(f.card.state).toBe('pending')
  })

  test('validation: destination required for a message card, expiry bounds, bad enums', async () => {
    h = await startHarness()
    expect((await h.bridge.callTool('card', cardArgs({ destination: [] }))).isError).toBe(true)
    expect((await h.bridge.callTool('card', cardArgs({ expires_in_s: 604_801 }))).isError).toBe(true)
    expect((await h.bridge.callTool('card', cardArgs({ risk: 'medium' }))).isError).toBe(true)
    expect((await h.bridge.callTool('card', cardArgs({ title: 'x'.repeat(121) }))).isError).toBe(true)
    // decision and generic cards need no destination
    expect((await h.bridge.callTool('card', cardArgs({ kind: 'decision', destination: [] }))).isError).toBeFalsy()
  })

  test('default expiry is 86400 s for background and for chat (O2: a background card no longer dies in 30 minutes)', async () => {
    h = await startHarness()
    const bg = await makeCard({ origin: 'background' })
    const chat = await makeCard({ origin: 'chat' })
    expect(Date.parse(bg.expires_at) - Date.parse(bg.created_at)).toBe(86_400_000)
    expect(Date.parse(chat.expires_at) - Date.parse(chat.created_at)).toBe(86_400_000)
  })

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
    expect(meta.card_edited).toBe('false')
    expect(meta.message_id).toBe(card.id)
    expect(meta.payload_path).toBe(join(h.home, 'approved', `${card.id}.json`))
    expect(n?.content).toContain(
      `Card ${card.id} "Send the update" → PRIMARY (Send). Edited: no. Approved binding: ${meta.payload_path} (${card.payload_hash}). Do exactly what it says, nothing more, then call card_result.`,
    )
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

  test('replaying the same card.resolve frame is answered consumed and never runs twice', async () => {
    h = await startHarness()
    const card = await makeCard()
    const f = await h.app.resolveCard(card, 'primary', card.payload_hash)
    await h.waitNotes(1)
    const consumedAcks = () =>
      h.relay.frames.filter(
        (r) =>
          r.direction === 'from_bridge' &&
          r.frame.type === 'ack' &&
          (r.frame as { ref?: string }).ref === f.id &&
          (r.frame as { stage?: string }).stage === 'consumed',
      ).length
    await eventually(() => expect(consumedAcks()).toBe(1)) // the first delivery
    h.relay.sendToBridge(f, { durable: false }) // the relay replays the very same frame, straight to the bridge
    // A quiet answer is the seen-id check: consumed again. The ledger refusing instead would be card_not_pending.
    await eventually(() => expect(consumedAcks()).toBe(2))
    const errors = h.relay.frames.filter(
      (r) => r.direction === 'from_bridge' && r.frame.type === 'error' && (r.frame as { ref?: string }).ref === f.id,
    )
    expect(errors).toHaveLength(0)
    expect(h.notes).toHaveLength(1)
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

  test('a card that repeats a field key is refused at creation: the agent is told, nothing is stored or sent', async () => {
    h = await startHarness()
    const before = h.bridge.ctx.ledger.list('pending').length
    const res = await h.bridge.callTool(
      'card',
      cardArgs({
        fields: [
          { key: 'to', label: 'To', value: 'someone@example.com' },
          { key: 'to', label: 'To', value: 'someone@example.com', editable: true },
        ],
      }),
    )
    expect(res.isError).toBe(true)
    expect(res.content[0]?.text).toContain('duplicate_field_key')
    expect(h.bridge.ctx.ledger.list('pending')).toHaveLength(before)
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

  test('an older app that changes both copies of a repeated key is refused as edited_hash_mismatch; the card stays pending', async () => {
    h = await startHarness()
    const a = await makeCard()
    const old = {
      ...a,
      id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4D2',
      fields: [
        { key: 'cc', label: 'Cc', value: 'nobody@example.com', editable: false, multiline: false },
        { key: 'cc', label: 'Cc', value: 'nobody@example.com', editable: true, multiline: false },
      ],
    } as CardT
    old.payload_hash = payloadHash(bindingFrom(old))
    h.bridge.ctx.ledger.create(old)
    const binding = bindingFrom(old)
    const edited = { fields: [{ key: 'cc', value: 'other@example.net' }] }
    // the hash an app built before this fix sends: its edit applied by key, to every field with it
    const oldStyle = payloadHash({
      ...binding,
      fields: binding.fields.map((f) => (f.key === 'cc' ? { ...f, value: 'other@example.net' } : { ...f })),
    })
    expect(oldStyle).not.toBe(editedHash(binding, edited))
    await pushCardResolvePastRelay(h, old, old.payload_hash, 'primary', { edited, edited_hash: oldStyle })
    await h.relay.expectFrame('card.update', (f) => f.reason === 'edited_hash_mismatch', { direction: 'from_bridge' })
    expect(h.bridge.ctx.ledger.get(old.id)?.state).toBe('pending')
    expect(h.notes).toHaveLength(0)
  })

  test('kill and revise tell the agent not to run it; revise carries the note', async () => {
    h = await startHarness()
    const a = await makeCard()
    await h.app.resolveCard(a, 'kill', a.payload_hash)
    await h.waitNotes(1)
    expect(h.notes[0]?.content).toContain('→ KILL (owner tapped "Kill draft"). Do not run it.')
    expect(h.notes[0]?.meta.payload_path).toBeUndefined()
    expect(existsSync(join(h.home, 'approved', `${a.id}.json`))).toBe(false)
    const b = await makeCard()
    await h.app.resolveCard(b, 'revise', b.payload_hash, { note: 'make it shorter' })
    await h.waitNotes(2)
    expect(h.notes[1]?.content).toContain('→ REVISE')
    expect(h.notes[1]?.content).toContain('make it shorter')
  })

  test.each(['kill', 'revise'] as const)(
    'a %s ends the card: the ledger and every app see it done, after the resolved frame, with the owner action kept',
    async (action) => {
      h = await startHarness()
      const card = await makeCard()
      await h.app.resolveCard(card, action, card.payload_hash, action === 'revise' ? { note: 'shorter' } : {})
      await h.waitNotes(1)
      const done = await h.relay.expectFrame('card.update', (u) => u.card_id === card.id && u.state === 'done', {
        direction: 'from_bridge',
      })
      expect(done.resolution?.action).toBe(action)
      expect(done.result).toBeUndefined() // nothing ran, so there is no result to report
      expect(Date.parse(done.resolution?.taken_at ?? '')).toBeGreaterThan(0) // the apps get the Mac's own time too
      const row = h.bridge.ctx.ledger.get(card.id)
      expect(row?.state).toBe('done')
      expect(row?.resolution?.action).toBe(action)
      const mine = h.relay.frames
        .filter((r) => r.direction === 'from_bridge' && r.raw.type === 'card.update' && r.raw.card_id === card.id)
        .map((r) => r.raw.state)
      expect(mine).toEqual(['resolved', 'done']) // the app keeps the last frame, so done must come last
      // the agent cannot report on it, and a second resolve is refused
      expect((await h.bridge.callTool('card_result', { card_id: card.id, ok: true, text: 'x' })).isError).toBe(true)
      const again = await pushCardResolvePastRelay(h, card, card.payload_hash)
      expect(await errFor(again.id)).toBe('card_not_pending')
      // the refusal re-states the card as decided: a `done` with no resolution would read as a sent email
      const restated = await h.relay.expectFrame(
        'card.update',
        (u) => u.card_id === card.id && u.reason === 'state_done',
        { direction: 'from_bridge' },
      )
      expect(restated.state).toBe('done')
      expect(restated.resolution?.action).toBe(action)
    },
  )

  test('an approved card is not closed by the bridge: it waits for the agent result', async () => {
    h = await startHarness()
    const card = await makeCard()
    await h.app.resolveCard(card, 'primary', card.payload_hash)
    await h.waitNotes(1)
    await h.relay.expectFrame('card.update', (u) => u.card_id === card.id && u.state === 'resolved', {
      direction: 'from_bridge',
    })
    expect(h.bridge.ctx.ledger.get(card.id)?.state).toBe('resolved')
  })

  test('a resolve arriving 11 minutes after its ts is expired, not run', async () => {
    h = await startHarness()
    const card = await makeCard()
    const old = new Date(Date.now() - 11 * 60_000).toISOString()
    const f = await h.app.resolveCard(card, 'primary', card.payload_hash, { ts: old })
    expect(await errFor(f.id)).toBe('card_expired')
    await h.waitNotes(1)
    expect(h.notes[0]?.meta.card_action).toBe('expired')
    expect(h.notes[0]?.content).toContain('EXPIRED. Nothing ran')
    expect(h.bridge.ctx.ledger.get(card.id)?.state).toBe('expired')
    const upd = await h.relay.expectFrame('card.update', (u) => u.state === 'expired', { direction: 'from_bridge' })
    expect(upd.reason).toBe('mac_offline_too_long')
    expect(existsSync(join(h.home, 'approved', `${card.id}.json`))).toBe(false)
    // and a later resolve of that card is rejected too
    const again = await pushCardResolvePastRelay(h, card, card.payload_hash)
    expect(await errFor(again.id)).toBe('card_expired')
  })

  test('the expiry timer fires card_action=expired with a fake clock', async () => {
    const clock = fakeClock(new Date().toISOString())
    h = await startHarness({ clock })
    const card = await makeCard({ expires_in_s: 120 })
    expect(h.notes).toHaveLength(0)
    await advanceSteps(clock, 119_000, 20_000, h.bridge.client)
    expect(h.notes).toHaveLength(0)
    await advanceSteps(clock, 2_000, 20_000, h.bridge.client)
    await h.waitNotes(1)
    expect(h.notes[0]?.meta.card_action).toBe('expired')
    expect(h.notes[0]?.meta.card_id).toBe(card.id)
    await h.relay.expectFrame('card.update', (u) => u.state === 'expired' && u.reason === 'expired', {
      direction: 'from_bridge',
    })
    expect(h.bridge.ctx.ledger.get(card.id)?.state).toBe('expired')
    const f = await pushCardResolvePastRelay(h, card, card.payload_hash)
    expect(await errFor(f.id)).toBe('card_expired')
    expect(h.notes).toHaveLength(1) // not notified twice
  })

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

  test('card_result moves a resolved card to done/failed and rejects bad use', async () => {
    h = await startHarness()
    const card = await makeCard()
    expect((await h.bridge.callTool('card_result', { card_id: card.id, ok: true, text: 'early' })).isError).toBe(true) // still pending
    await h.app.resolveCard(card, 'primary', card.payload_hash)
    await h.waitNotes(1)
    const res = await h.bridge.callTool('card_result', { card_id: card.id, ok: true, text: 'Published' })
    expect(res.isError).toBeFalsy()
    const upd = await h.relay.expectFrame('card.update', (u) => u.state === 'done', { direction: 'from_bridge' })
    expect(upd.result?.ok).toBe(true)
    expect(upd.result?.text).toBe('Published')
    expect((await h.bridge.callTool('card_result', { card_id: card.id, ok: true, text: 'again' })).isError).toBe(true)
    const killed = await makeCard()
    await h.app.resolveCard(killed, 'kill', killed.payload_hash)
    await h.waitNotes(2)
    expect((await h.bridge.callTool('card_result', { card_id: killed.id, ok: true, text: 'x' })).isError).toBe(true)
  })

  test('a new card can supersede a pending one', async () => {
    h = await startHarness()
    const a = await makeCard()
    const b = await makeCard({ supersedes: a.id })
    expect(h.bridge.ctx.ledger.get(a.id)?.state).toBe('superseded')
    await h.relay.expectFrame('card.update', (u) => u.card_id === a.id && u.state === 'superseded', {
      direction: 'from_bridge',
    })
    const f = await pushCardResolvePastRelay(h, a, a.payload_hash)
    expect(await errFor(f.id)).toBe('card_not_pending')
    expect(b.id).not.toBe(a.id)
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

  for (const action of ['primary', 'kill'] as const) {
    test(`a ${action} tap on the old card while its replacement is being sent withdraws the replacement`, async () => {
      h = await startHarness()
      const a = await makeCard()
      whileSending(a, async () => {
        await h.app.resolveCard(a, action, a.payload_hash)
        await h.waitNotes(1)
      })
      const res = await replace(a)
      expect(res.isError).toBe(true)
      expect(res.content[0]?.text).toContain(`already decided card ${a.id}`)
      const b = await replacement(a)
      expect(h.bridge.ctx.ledger.get(a.id)?.state).not.toBe('superseded')
      expect(h.bridge.ctx.ledger.get(b.id)?.state).toBe('superseded')
      await closedForApps(b.id)
      const f = await pushCardResolvePastRelay(h, b, b.payload_hash)
      expect(await errFor(f.id)).toBe('card_not_pending')
    })
  }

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

  test('an old card that expires during the send does not block its replacement', async () => {
    h = await startHarness()
    const a = await makeCard()
    whileSending(a, async () => void h.bridge.ctx.ledger.expire(a.id))
    const res = await replace(a)
    expect(res.isError, res.content[0]?.text).toBeFalsy()
    const b = await replacement(a)
    await approve(b)
    await h.waitNotes(1)
    expect(notedCards()).toEqual([`${b.id} primary`])
  })

  test('a card made after the owner asked for changes can still be approved', async () => {
    h = await startHarness()
    const a = await makeCard({ allow_revise: true })
    await h.app.resolveCard(a, 'revise', a.payload_hash)
    await h.waitNotes(1)
    const res = await replace(a)
    expect(res.isError, res.content[0]?.text).toBeFalsy()
    const b = await replacement(a)
    await approve(b)
    await h.waitNotes(2)
    expect(notedCards()).toEqual([`${a.id} revise`, `${b.id} primary`])
  })

  for (const after of ['unreported', 'done', 'failed'] as const) {
    test(`a replacement for a card the owner approved (${after}) is refused, and no card is made`, async () => {
      h = await startHarness()
      const a = await makeCard()
      await approve(a)
      await h.waitNotes(1)
      if (after !== 'unreported')
        await h.bridge.callTool('card_result', { card_id: a.id, ok: after === 'done', text: 'result' })
      const res = await replace(a)
      expect(res.isError).toBe(true)
      expect(res.content[0]?.text).toContain('already approved')
      expect(h.bridge.ctx.ledger.list('pending')).toEqual([])
    })
  }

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

  test('a resolve for an unknown card is card_not_pending', async () => {
    h = await startHarness()
    const card = await makeCard()
    const fake = { ...card, id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4V6' }
    const f = await pushCardResolvePastRelay(h, fake, card.payload_hash)
    expect(await errFor(f.id)).toBe('card_not_pending')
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

  test('a tap three hours old that the relay took at once is run, and a replay or second tap runs nothing more', async () => {
    h = await startHarness()
    const card = await makeCard({ expires_in_s: 24 * 3600 })
    const first = await tap(card, card.payload_hash, { tsAgoMs: 3 * HOUR, stampAgoMs: 3 * HOUR - 1000 })
    await h.waitNotes(1)
    expect(h.notes[0]?.meta.card_action).toBe('primary')
    expect(h.bridge.ctx.ledger.get(card.id)?.state).toBe('resolved')
    expect(first).toBeTruthy()
    // a second tap of the same card, and a Kill for a card already decided
    const again = await tap(card, card.payload_hash, { tsAgoMs: 3 * HOUR, stampAgoMs: 3 * HOUR - 2000 })
    expect(await errFor(again)).toBe('card_not_pending')
    const kill = await tap(card, card.payload_hash, { tsAgoMs: 3 * HOUR, stampAgoMs: 3 * HOUR - 3000, action: 'kill' })
    expect(await errFor(kill)).toBe('card_not_pending')
    expect(h.notes).toHaveLength(1)
  })

  test('a tap the phone held for three hours before the relay took it is still expired, as before', async () => {
    h = await startHarness()
    const card = await makeCard({ expires_in_s: 24 * 3600 })
    const id = await tap(card, card.payload_hash, { tsAgoMs: 3 * HOUR, stampAgoMs: 0 })
    expect(await errFor(id)).toBe('card_expired')
    expect(h.bridge.ctx.ledger.get(card.id)?.state).toBe('expired')
  })

  test('a tap thirteen hours old on the Mac clock is refused and the card stays pending; a fresh tap then works', async () => {
    h = await startHarness()
    const card = await makeCard({ expires_in_s: 48 * 3600 })
    const id = await tap(card, card.payload_hash, { tsAgoMs: 13 * HOUR, stampAgoMs: 13 * HOUR - 1000 })
    expect(await errFor(id)).toBe('stale')
    expect(h.bridge.ctx.ledger.get(card.id)?.state).toBe('pending')
    expect(h.notes).toHaveLength(0)
    await tap(card, card.payload_hash, { tsAgoMs: 1000, stampAgoMs: 500 })
    await h.waitNotes(1)
    expect(h.bridge.ctx.ledger.get(card.id)?.state).toBe('resolved')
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
    /** Every frame the relay sent before this has REACHED the bridge (it answers a ping at once, in order). */
    const pinged = async () => {
      const nonce = `after-${newUlid().slice(-12)}`
      h.relay.sendToBridge({ type: 'ping', nonce }, { durable: false })
      await h.relay.expectFrame('pong', (f) => f.nonce === nonce, { direction: 'from_bridge' })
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
        await sleep(t(300)) // start point: the failed send was seen just above; then the bridge would have marked the tap seen
        expect(h.bridge.ctx.store.hasSeen(f.id)).toBe(false) // not forgotten
        expect(state.acks).toBe(0)
        state.drop = false
        h.relay.sendToBridge(f, { durable: true }) // the relay replays it on the next hello
        expect(await errFor(String(f.id))).toBe('stale')
        expect(errorsFor(String(f.id))).toHaveLength(1)
        expect(h.bridge.ctx.store.seenOutcome(String(f.id))).toBe('rejected:stale')
        expect(h.bridge.ctx.ledger.get(card.id)?.state).toBe('pending')
        expect(h.notes).toHaveLength(0)
        // a replay after that is the stored refusal again plus an ack, never a decision
        h.relay.sendToBridge(f, { durable: true })
        await eventually(() => expect(errorsFor(String(f.id))).toHaveLength(2))
        // the resent words are true whoever's clock was off, or none: the stored code alone does not say
        const words = (errorsFor(String(f.id))[1]?.frame as { message?: string } | undefined)?.message
        expect(words).toBe('That tap did not go through. Open Talos to check.')
        expect(h.bridge.ctx.ledger.get(card.id)?.state).toBe('pending')
        expect(h.notes).toHaveLength(0)
      },
      t(30_000),
    )

    test(
      'a card tap that does not parse, refused before, gets its refusal again on replay and is then acked',
      async () => {
        h = await startHarness()
        const card = await makeCard({ expires_in_s: 48 * 3600 })
        const state = dropRefusals()
        state.drop = false
        const signed = await h.app.sign({
          ...mkFrame('card.resolve'),
          action: 'primary',
          payload_hash: card.payload_hash, // no card_id: the frame cannot be read
        })
        const f = { ...signed, relay: { seq: 1, received_at: new Date().toISOString() } }
        h.relay.sendToBridge(f, { durable: true })
        await errFor(String(f.id))
        await eventually(() => expect(state.acks).toBe(1)) // refused once, marked seen, acked consumed
        h.relay.sendToBridge(f, { durable: true }) // the refusal or its ack died with the socket: the relay replays it
        await eventually(() => expect(errorsFor(String(f.id))).toHaveLength(2))
        await eventually(() => expect(state.acks).toBe(2))
        // and when the resend cannot go out, no ack: the relay replays once more
        state.drop = true
        h.relay.sendToBridge(f, { durable: true })
        await eventually(() => expect(state.tried).toBe(1))
        await sleep(t(300)) // start point: the failed resend was seen just above; an ack would have followed it
        expect(state.acks).toBe(2)
      },
      t(60_000),
    )

    test(
      'an accepted tap replayed is only acked: not run again, no refusal',
      async () => {
        h = await startHarness()
        const card = await makeCard({ expires_in_s: 48 * 3600 })
        const f = await stampedTap(card, 1000)
        const state = dropRefusals()
        h.relay.sendToBridge(f, { durable: true })
        await h.waitNotes(1)
        h.relay.sendToBridge(f, { durable: true })
        await pinged() // start point (bridge side: the replay has reached the bridge); then a quiet window
        await sleep(t(300))
        expect(h.notes).toHaveLength(1)
        expect(state.tried).toBe(0)
        expect(errorsFor(String(f.id))).toHaveLength(0)
        expect(h.bridge.ctx.store.seenOutcome(String(f.id))).not.toMatch(/^rejected:/)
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

  test('a wrong hash and an unknown card are refused whatever the stamp says', async () => {
    h = await startHarness()
    const card = await makeCard({ expires_in_s: 24 * 3600 })
    const bad = await tap(card, `sha256:${'0'.repeat(64)}`, { tsAgoMs: 3 * HOUR, stampAgoMs: 3 * HOUR - 1000 })
    expect(await errFor(bad)).toBe('card_hash_mismatch')
    const unknown = await tap({ id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4V6' }, card.payload_hash, {
      tsAgoMs: 3 * HOUR,
      stampAgoMs: 3 * HOUR - 1000,
    })
    expect(await errFor(unknown)).toBe('card_not_pending')
    expect(h.bridge.ctx.ledger.get(card.id)?.state).toBe('pending')
  })

  test('a phone clock ten minutes fast is refused as a clock problem and moves nothing', async () => {
    h = await startHarness()
    const card = await makeCard({ expires_in_s: 24 * 3600 })
    const id = await tap(card, card.payload_hash, { tsAgoMs: 0, stampAgoMs: 0, tsAheadMs: 10 * 60_000 })
    expect(await errFor(id)).toBe('stale')
    expect(h.bridge.ctx.ledger.get(card.id)?.state).toBe('pending')
  })

  test('a tap a minute in the Mac future (the Mac clock a little slow) is taken, dated no later than now', async () => {
    h = await startHarness()
    const card = await makeCard({ expires_in_s: 24 * 3600 })
    await tap(card, card.payload_hash, { tsAgoMs: 0, stampAgoMs: 0, tsAheadMs: 60_000 })
    await h.waitNotes(1)
    expect(Date.parse(h.bridge.ctx.ledger.get(card.id)?.resolution?.at as string)).toBeLessThanOrEqual(Date.now())
  })

  test('with no relay stamp the 10-minute rule is judged at the Mac clock, as before', async () => {
    h = await startHarness()
    const card = await makeCard({ expires_in_s: 24 * 3600 })
    const old = new Date(Date.now() - HOUR).toISOString()
    const signed = await h.app.sign({
      ...mkFrame('card.resolve'),
      card_id: card.id,
      action: 'primary',
      payload_hash: card.payload_hash,
      ts: old,
    })
    h.relay.sendToBridge({ ...signed, relay: undefined }, { durable: false })
    expect(await errFor(String(signed.id))).toBe('card_expired')
  })
})

test('a later owner message stays unanswered when a card send completes', async () => {
  h = await startHarness()
  const ctx = h.bridge.ctx
  await h.app.sendMessage('general', 'First question')
  await h.waitNotes(1)
  const first = h.notes[0]!.meta.message_id
  expect(ctx.seen.unansweredIds('general')).toContain(first)
  let later: string
  const send = ctx.transport.sendDurable.bind(ctx.transport)
  ctx.transport.sendDurable = async (frame) => {
    const result = await send(frame)
    if (frame.type === 'card.create') {
      await h.app.sendMessage('general', 'One more question')
      await h.waitNotes(2)
      const note = h.notes.find((n) => n.content.includes('One more question'))
      if (!note) throw new Error('Later owner message was not delivered')
      later = note.meta.message_id
      expect(ctx.seen.unansweredIds('general')).toContain(later)
    }
    return result
  }
  await makeCard()
  expect(ctx.seen.unansweredIds('general')).toEqual(new Set([later!]))
})

test('an acknowledged card succeeds even if saving the answer receipt fails', async () => {
  h = await startHarness()
  await h.app.sendMessage('general', 'First question')
  await h.waitNotes(1)
  const ctx = h.bridge.ctx
  const first = h.notes[0]!.meta.message_id
  expect(ctx.seen.unansweredIds('general')).toEqual(new Set([first]))
  const set = ctx.store.kvSet.bind(ctx.store)
  let failed = false
  ctx.store.kvSet = (key, value) => {
    if (key === 'unanswered_v1' && !failed) {
      failed = true
      throw new Error('could not save the answer receipt')
    }
    set(key, value)
  }
  const res = await h.bridge.callTool('card', cardArgs())
  const { card } = await h.relay.expectFrame('card.create', undefined, { direction: 'from_bridge' })
  expect(failed).toBe(true)
  expect(res.isError, res.content[0]?.text).toBeFalsy()
  expect(res.content[0]?.text).toContain(`card ${card.id} pending`)
  expect(ctx.ledger.get(card.id)?.state).toBe('pending')
  expect(ctx.seen.unansweredIds('general')).toEqual(new Set([first]))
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
