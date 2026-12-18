// Ask again for a message Main read (#2058). Main's messages are in no worker's routes, so the router's `held` has to find the owner's text
// in the stored message instead; otherwise the card shows "(no text)" and a tap says the message is gone. Real harness; made-up words.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import type { CardT } from '@talos-app/protocol'
import { type Harness, startHarness } from './helpers.ts'

const ID = 'm_B7KAAAAAAAAAAAAAAAAAAAAAAA'
const FILE_ID = 'm_B7KBBBBBBBBBBBBBBBBBBBBBBB'
let h: Harness
beforeEach(async () => {
  h = await startHarness()
})
afterEach(async () => {
  await h.stop()
})

const store = (id: string, extra: Record<string, unknown> = {}) =>
  h.bridge.ctx.store.addMessage({
    id,
    thread_id: h.bridge.ctx.config.config.default_thread,
    author: 'owner',
    kind: 'text',
    text: 'Is the Ferris Quay boat booked?',
    format: 'plain',
    attachments: [],
    via: 'app',
    created_at: '2026-12-17T10:00:00.000Z',
    ...extra,
  } as never)
const offered = async (id: string) => {
  const ctx = h.bridge.ctx
  expect(
    await ctx.updateResend?.offer({
      thread: ctx.config.config.default_thread,
      name: 'General',
      ids: [id],
      why: 'unanswered',
    }),
  ).toBe(true)
  const frame = h.relay.frames.filter((r) => r.direction === 'from_bridge' && r.raw.type === 'card.create').at(-1)
  return (frame as unknown as { raw: { card: CardT } }).raw.card
}

test('the card for a message Main read shows its words, taken from the stored message', async () => {
  store(ID)
  expect((await offered(ID)).fields[0]?.value).toBe('Is the Ferris Quay boat booked?')
})

test('a file, a message with attachments or one never stored gets no Ask again card at all: the plain row is posted instead (R1-8)', async () => {
  const ctx = h.bridge.ctx
  const thread = ctx.config.config.default_thread
  store(FILE_ID, { kind: 'file', attachments: [{ id: 'md_x' }] })
  store('m_B7KDDDDDDDDDDDDDDDDDDDDDDD', { text: 'Please check the tide table.', attachments: [{ id: 'md_y' }] })
  const cards = () => h.relay.frames.filter((r) => r.direction === 'from_bridge' && r.raw.type === 'card.create').length
  const before = cards()
  for (const id of [FILE_ID, 'm_B7KDDDDDDDDDDDDDDDDDDDDDDD', 'm_B7KCCCCCCCCCCCCCCCCCCCCCCC'])
    expect(await ctx.updateResend?.offer({ thread, name: 'General', ids: [id], why: 'unanswered' })).toBe(false)
  expect(cards()).toBe(before)
})

test('one message that can be sent again is enough for the card', async () => {
  store(ID)
  const ctx = h.bridge.ctx
  expect(
    await ctx.updateResend?.offer({
      thread: ctx.config.config.default_thread,
      name: 'General',
      ids: [FILE_ID, ID],
      why: 'unanswered',
    }),
  ).toBe(true)
})

test("an update's own card for a message whose route was pruned still says it is gone (R1-11)", async () => {
  store(ID) // stored, but no route row holds it: only a card about an unanswered message may fall back to the stored text
  const ctx = h.bridge.ctx
  expect(await ctx.updateResend?.offer({ thread: ctx.config.config.default_thread, name: 'General', ids: [ID] })).toBe(
    true,
  )
  const frame = h.relay.frames.filter((r) => r.direction === 'from_bridge' && r.raw.type === 'card.create').at(-1)
  const card = (frame as unknown as { raw: { card: CardT } }).raw.card
  expect(card.fields[0]?.value).toBe('(no text)')
  const row = ctx.ledger.get(card.id)
  if (!row) throw new Error('the offer left no ledger row')
  await ctx.updateResend?.onResolved(row, 'primary', 'card.resolve')
  const update = h.relay.frames.filter((r) => r.direction === 'from_bridge' && r.raw.type === 'card.update').at(-1)
  expect(JSON.stringify(update?.raw)).toContain('no longer holds that message')
})
