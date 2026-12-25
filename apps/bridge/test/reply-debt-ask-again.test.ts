// The Ask again card for a message a session read and never answered (#2058): the update-resend card with its own words and button, and a tap
// that sends one marked copy. Fakes for the ledger and the transport; made-up thread and words.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { join } from 'node:path'
import { bindingFrom, type CardT } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import type { LedgerRow } from '../src/cards-ledger.ts'
import { type BridgeContext, SeenTracker } from '../src/context.ts'
import { HistoryStore } from '../src/history-store.ts'
import type { Notification } from '../src/notify.ts'
import { ReplyDebt } from '../src/reply-debt.ts'
import { ThreadRouter } from '../src/router/router.ts'
import { UpdateResendCards, updateCopy } from '../src/router/update-resend.ts'
import { noAnswer } from '../src/tools/no-answer.ts'
import { workerStoreOf } from '../src/tools/read-inbound.ts'
import { reply } from '../src/tools/send.ts'
import { type Harness, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(30_000))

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

describe('the Ask again card once the agent has answered', () => {
  let h: Harness | undefined
  afterEach(async () => {
    await h?.stop()
    h = undefined
  })

  /** `trip` has its own session; `general` is Main's, on the SDK. */
  const config = ((c: { threads: unknown[] }) => ({
    ...c,
    threads: [
      ...c.threads,
      {
        id: 'trip',
        name: 'Trip',
        kind: 'fixed',
        order: 5,
        notify: 'all',
        archived: false,
        created_at: '2026-10-28T00:00:00.000Z',
        session: 'dedicated',
      },
    ],
    dedicated: { enabled: true },
  })) as never

  /** The owner's messages, read and left unanswered, and the card the hub's tick made for them (`update`: an update's card). */
  async function carded(thread: 'general' | 'trip', texts: string[], why: 'unanswered' | 'update' = 'unanswered') {
    h = await startHarness({ config, env: { TALOS_APP_MAIN_RUNTIME: 'sdk' } })
    const { ctx } = h.bridge
    const debt = ctx.seen.debt as NonNullable<typeof ctx.seen.debt>
    const ids: string[] = []
    for (const text of texts) {
      const id = (await h.app.sendMessage(thread, text)).client_msg_id as string
      await waitFor(() => ctx.store.hasSeen(id), 5000, 'the message on the Mac')
      if (thread === 'trip') await waitFor(() => workerStoreOf(ctx).resendable(id) !== undefined, 5000, 'its route')
      debt.arm(thread === 'trip' ? 'trip' : 'main', thread, id, text, { trust: 'owner', kind: 'text' })
      ids.push(id)
    }
    if (why === 'unanswered') {
      debt.set(ids, 'due')
      h.bridge.router?.tick(() => {})
      await waitFor(() => ids.every((id) => debt.get(id)?.state === 'posted'), 5000, 'the card')
    } else await ctx.updateResend?.offer({ thread, name: thread, ids })
    const row = ctx.ledger.list('pending').find((c) => 'update_resend' in (c.binding.payload as object)) as LedgerRow
    return { x: h, ctx, ids, row, state: () => ctx.ledger.get(row.id)?.state }
  }

  /** A thread session answers from its own process: its own handle on the same database. */
  function fromItsOwnProcess(x: Harness, thread: string, ids: string[]) {
    const store = new HistoryStore(join(x.home, 'history.sqlite'))
    const seen = SeenTracker.withDebt(false, store, x.bridge.ctx.clock, { warn() {} })
    for (const id of ids) seen.answered(thread, new Set(ids), id)
    store.close()
  }

  const updates = (x: Harness, card: string) =>
    x.app.rec.frames
      .map((r) => r.raw as { type?: string; card_id?: string; state?: string; result?: { text: string } })
      .filter((f) => f.type === 'card.update' && f.card_id === card)

  test('Main answers with reply: the card ends by itself, on the devices too', async () => {
    const w = await carded('general', ['Is the boat booked?'])
    await reply.handler(w.ctx, { thread_id: 'general', text: 'Yes.', reply_to: w.ids[0] })
    w.x.bridge.router?.tick(() => {})
    expect(w.state()).toBe('done')
    await waitFor(() => updates(w.x, w.row.id).length === 1, 5000, 'the card.update')
    expect(updates(w.x, w.row.id)[0]).toMatchObject({ state: 'done' })
  })

  test('an answer to a newer message, no_answer while a newer one waits, or a post that names none leaves the card', async () => {
    const w = await carded('general', ['Is the boat booked?'])
    const later = new ReplyDebt(w.ctx.store.db, () => w.ctx.clock.now() + 60_000) // armed after the message on the card
    const ways = [
      (id: string) => reply.handler(w.ctx, { thread_id: 'general', text: 'Yes.', reply_to: id }),
      () => reply.handler(w.ctx, { thread_id: 'general', text: 'Yes.' }),
      () => noAnswer.handler(w.ctx, { thread_id: 'general' }),
    ]
    for (const [i, way] of ways.entries()) {
      const id = `m_C${i}AAAAAAAAAAAAAAAAAAAAAAAA`
      later.arm('main', 'general', id, 'And the car?', { trust: 'owner', kind: 'text' })
      await way(id)
      w.x.bridge.router?.tick(() => {})
      expect([w.ctx.seen.debt?.get(id)?.state === 'posted', w.state()]).toEqual([false, 'pending'])
    }
    await reply.handler(w.ctx, { thread_id: 'general', text: 'Morning brief: sunny, two meetings.' }) // nothing newer waits now
    w.x.bridge.router?.tick(() => {})
    expect(w.state()).toBe('pending')
    await noAnswer.handler(w.ctx, { thread_id: 'general' })
    w.x.bridge.router?.tick(() => {})
    expect(w.state()).toBe('done')
  })

  test('a thread session, after a restart: one of two answered keeps the card, both end it', async () => {
    const w = await carded('trip', ['Is the boat booked?', 'And the car?'])
    const after = new ThreadRouter(w.ctx, async () => {})
    fromItsOwnProcess(w.x, 'trip', [w.ids[0] as string])
    after.tick(() => {})
    expect(w.state()).toBe('pending')
    fromItsOwnProcess(w.x, 'trip', w.ids)
    after.tick(() => {})
    expect(w.state()).toBe('done')
  })

  test('a tap after the answer sends nothing and says so', async () => {
    const w = await carded('trip', ['Is the boat booked?'])
    fromItsOwnProcess(w.x, 'trip', w.ids)
    await w.ctx.updateResend?.onResolved(w.row, 'primary', 'card.resolve')
    expect(workerStoreOf(w.ctx).route(`${w.ids[0]}~again`)).toBeUndefined()
    await waitFor(() => updates(w.x, w.row.id).length === 1, 5000, 'the card.update')
    expect(updates(w.x, w.row.id)[0]).toMatchObject({
      state: 'done',
      result: { text: 'Your agent has already answered.' },
    })
  })

  test("an update's card stays, and still sends, whether or not the agent answered", async () => {
    const w = await carded('trip', ['Is the boat booked?'], 'update')
    fromItsOwnProcess(w.x, 'trip', w.ids)
    w.x.bridge.router?.tick(() => {})
    expect(w.state()).toBe('pending')
    await w.ctx.updateResend?.onResolved(w.row, 'primary', 'card.resolve')
    expect(workerStoreOf(w.ctx).route(`${w.ids[0]}~again`)).toBeDefined()
  })
})
