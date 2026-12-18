// The Ask again card for a message a session read and never answered (#2058): the update-resend card with its own words and button, and a tap
// that sends one marked copy. Fakes for the ledger and the transport; made-up thread and words.
import { describe, expect, test } from 'bun:test'
import { bindingFrom, type CardT } from '@talos-app/protocol'
import type { LedgerRow } from '../src/cards-ledger.ts'
import type { BridgeContext } from '../src/context.ts'
import type { Notification } from '../src/notify.ts'
import { UNANSWERED_ASK_TEXT, UpdateResendCards, updateCopy } from '../src/router/update-resend.ts'

const ID = 'm_B7KAAAAAAAAAAAAAAAAAAAAAAA'
const held: Notification = {
  content: 'Is the boat booked?',
  meta: { trust: 'owner', kind: 'text', thread_id: 'boats', message_id: ID },
}
function world() {
  const cards: CardT[] = []
  const frames: unknown[] = []
  const routed: Notification[] = []
  const kv = new Map<string, string>()
  const ctx = {
    clock: { now: () => Date.parse('2026-12-17T12:00:00.000Z') },
    ledger: { create: (c: CardT) => cards.push(c), expire() {}, finish() {}, get: () => undefined },
    transport: { sendDurable: async (f: unknown) => void frames.push(f) },
    store: {
      kvGet: (k: string) => kv.get(k),
      kvSet: (k: string, v: string) => void kv.set(k, v),
      kvDelete: (k: string) => void kv.delete(k),
    },
    log: { info() {}, warn() {}, error() {} },
  } as unknown as BridgeContext
  const cardsApi = new UpdateResendCards(ctx, {
    held: (id) => (id === ID ? held : undefined),
    route: async (n) => void routed.push(n),
  })
  return { cards, frames, routed, cardsApi }
}

describe('Ask again', () => {
  test('the card says who read and did not answer, and its button is Ask again', async () => {
    const w = world()
    expect(await w.cardsApi.offer({ thread: 'boats', name: 'Boat trips', ids: [ID], why: 'unanswered' })).toBe(true)
    const card = w.cards[0] as CardT
    expect(card.title).toBe("Boat trips read your message but didn't answer")
    expect(card.primary_label).toBe(UNANSWERED_ASK_TEXT.primary)
    expect(card.primary_label).toBe('Ask again')
    expect(card.kill_label).toBe('Dismiss')
    expect(card.fields[0]?.value).toBe('Is the boat booked?')
    expect((card.payload as { update_resend: { why: string } }).update_resend.why).toBe('unanswered')
  })
  test('the update version is unchanged: Send again', async () => {
    const w = world()
    await w.cardsApi.offer({ thread: 'boats', name: 'Boat trips', ids: [ID] })
    expect(w.cards[0]?.primary_label).toBe('Send again')
  })
  test('a tap in the app sends one marked copy, once; the copy tells the agent to say no_answer rather than send twice', async () => {
    const w = world()
    await w.cardsApi.offer({ thread: 'boats', name: 'Boat trips', ids: [ID], why: 'unanswered' })
    const card = w.cards[0] as CardT
    const row = { id: card.id, thread_id: 'boats', binding: bindingFrom(card) } as unknown as LedgerRow
    await w.cardsApi.onResolved(row, 'primary', 'card.resolve')
    await w.cardsApi.onResolved(row, 'primary', 'card.resolve')
    expect(w.routed).toHaveLength(1)
    expect(w.routed[0]?.meta.message_id).toBe(`${ID}~again`)
    expect(w.routed[0]?.content).toContain('no_answer')
    expect(w.routed[0]?.content).toContain('Is the boat booked?')
  })
  test('a tap that does not come from the app sends nothing', async () => {
    const w = world()
    await w.cardsApi.offer({ thread: 'boats', name: 'Boat trips', ids: [ID], why: 'unanswered' })
    const card = w.cards[0] as CardT
    await w.cardsApi.onResolved(
      { id: card.id, thread_id: 'boats', binding: bindingFrom(card) } as unknown as LedgerRow,
      'primary',
      'card.action',
    )
    expect(w.routed).toEqual([])
  })
  test('updateCopy keeps the owner trust and gives its own id', () => {
    const c = updateCopy(held, 'unanswered')
    expect(c.meta).toMatchObject({ trust: 'owner', kind: 'text', redelivered: 'unanswered', message_id: `${ID}~again` })
  })
})
