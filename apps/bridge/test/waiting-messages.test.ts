// A message the agent has not read yet can be edited or withdrawn from the app (src/waiting-messages.ts), through the real Bridge: a signed
// `waiting.request` from a (fake) app over the (fake) relay. The two places a message waits are covered: a thread's own session (its
// route row) and Main on the SDK (its inbox). The agent's read is the real one, so "already read" is decided where it is in life.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { newUlid } from '@talos-app/protocol'
import { mkFrame, t } from '@talos-app/testkit'
import { mainEmitter, replayMainInbound } from '../src/main-inbound.ts'
import { type Notification, textNotification } from '../src/notify.ts'
import { readInbound, readInboundTool, workerStoreOf } from '../src/tools/read-inbound.ts'
import { withNewWords } from '../src/waiting-messages.ts'
import { type Harness, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(30_000))

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const withTrip = ((c: Record<string, unknown> & { threads: unknown[] }) => ({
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

/** `trip` has its own session; `general` is Main's, on the SDK. */
async function start() {
  h = await startHarness({ config: withTrip, env: { TALOS_APP_MAIN_RUNTIME: 'sdk' } })
  return h
}
type Answer = {
  type: string
  items?: Array<{ message_id: string; editable: boolean }>
  outcome?: string
  message?: string
}
async function answerTo(x: Harness, f: Record<string, unknown>): Promise<Answer> {
  const mine = (r: { direction: string; raw: Record<string, unknown> }) =>
    r.direction === 'in' &&
    ((r.raw.type === 'waiting.result' && r.raw.request_id === f.request_id) ||
      (r.raw.type === 'error' && r.raw.ref === f.id))
  await waitFor(() => x.app.rec.frames.some(mine), 5000, 'an answer to waiting.request')
  return x.app.rec.frames.find(mine)?.raw as Answer
}
async function ask(x: Harness, thread: string, op: string, over: Record<string, unknown> = {}) {
  const f = await x.app.sign({
    ...mkFrame('waiting.request' as never),
    request_id: newUlid(),
    thread_id: thread,
    op,
    ...over,
  })
  x.app.send(f as never)
  return answerTo(x, f as Record<string, unknown>)
}
/** Sends an owner message and waits until the Mac holds it. */
async function say(x: Harness, thread: string, text: string, extra: Record<string, unknown> = {}) {
  const id = (await x.app.sendMessage(thread, text, extra)).client_msg_id as string
  await waitFor(() => x.bridge.ctx.store.hasSeen(id), 5000, 'the message on the Mac')
  return id
}
const mainReads = async (x: Harness, ack?: string) => {
  const r = await readInboundTool.handler(x.bridge.ctx, ack ? { ack_batch: ack } : {})
  return JSON.parse((r.content[0] as { text: string }).text) as {
    messages: Array<{ content: string; meta: Record<string, string> }>
    batch_id?: string
  }
}
const reads = {
  trip: async (x: Harness) => readInbound(x.bridge.ctx, 'trip').messages.map((m) => m.content),
  general: async (x: Harness) => (await mainReads(x)).messages.map((m) => m.content),
}
const change = (x: Harness, id: string) =>
  x.app.rec.frames
    .map((r) => r.raw as { type?: string; message?: { waiting_change?: { message_id: string; text?: string } } })
    .filter((r) => r.type === 'reply' && r.message?.waiting_change?.message_id === id)
    .map((r) => r.message?.waiting_change)

for (const thread of ['trip', 'general'] as const)
  describe(thread === 'trip' ? "a thread's own session" : 'Main on the SDK', () => {
    test('lists what is waiting, withdraws one, and the agent reads only the other', async () => {
      const x = await start()
      const a = await say(x, thread, 'Book the hotel')
      const b = await say(x, thread, 'Pack the boots')
      const list = await ask(x, thread, 'list')
      expect(list.items).toEqual([
        { message_id: a, editable: true },
        { message_id: b, editable: true },
      ])
      const r = await ask(x, thread, 'withdraw', { message_id: a })
      expect(r).toMatchObject({ outcome: 'done', items: [{ message_id: b, editable: true }] })
      expect(await reads[thread](x)).toEqual(['Pack the boots'])
      // gone from the Mac's history, and every device is told by one stored row
      expect(x.bridge.ctx.store.getMessage(a)).toBeUndefined()
      await waitFor(() => change(x, a).length === 1, 5000, 'the row that tells the devices')
      expect(change(x, a)).toEqual([{ message_id: a }])
      // nothing later calls it read, unread or unanswered
      expect(x.bridge.ctx.seen.take(thread)).not.toContain(a)
      expect([...x.bridge.ctx.seen.unansweredIds(thread)]).not.toContain(a)
    })

    test('an edit is what the agent reads, once, and what the history shows', async () => {
      const x = await start()
      const a = await say(x, thread, 'Book the hotel')
      expect(await ask(x, thread, 'replace', { message_id: a, text: 'Book the hostel' })).toMatchObject({
        outcome: 'done',
      })
      expect(await reads[thread](x)).toEqual(['Book the hostel'])
      expect(x.bridge.ctx.store.getMessage(a)).toMatchObject({ text: 'Book the hostel' })
      await waitFor(() => change(x, a).length === 1, 5000, 'the row that tells the devices')
      expect(change(x, a)).toEqual([{ message_id: a, text: 'Book the hostel' }])
    })

    test('once the agent has read it, an edit and a withdrawal are refused and change nothing', async () => {
      const x = await start()
      const a = await say(x, thread, 'Book the hotel')
      expect(await reads[thread](x)).toEqual(['Book the hotel'])
      expect(await ask(x, thread, 'list')).toMatchObject({ items: [] })
      expect(await ask(x, thread, 'replace', { message_id: a, text: 'No' })).toMatchObject({ outcome: 'taken' })
      expect(await ask(x, thread, 'withdraw', { message_id: a })).toMatchObject({ outcome: 'taken' })
      expect(x.bridge.ctx.store.getMessage(a)).toMatchObject({ text: 'Book the hotel' })
      expect(change(x, a)).toEqual([])
    })
  })

test('an edit sent again after its answer got lost is done, and other words are still refused', async () => {
  const x = await start()
  const id = await say(x, 'trip', 'Book the hotel')
  const words = { message_id: id, text: 'Book the hostel' }
  expect(await ask(x, 'trip', 'replace', words)).toMatchObject({ outcome: 'done' })
  readInbound(x.bridge.ctx, 'trip') // the session has it now
  expect(await ask(x, 'trip', 'replace', words)).toMatchObject({ outcome: 'done' })
  expect(await ask(x, 'trip', 'replace', { message_id: id, text: 'Book the flat' })).toMatchObject({ outcome: 'taken' })
})

describe('what an edit keeps', () => {
  test('a reply keeps what it replied to, and only the words change', async () => {
    const x = await start()
    const first = await say(x, 'trip', 'to')
    const id = await say(x, 'trip', 'to', { reply_to: first })
    await ask(x, 'trip', 'replace', { message_id: id, text: 'from' })
    const got = readInbound(x.bridge.ctx, 'trip').messages.find((m) => m.meta.message_id === id)
    expect(got?.content).toMatch(/^\(Replying to .*\)\nfrom$/)
    expect(got?.meta).toMatchObject({ reply_to: first, reply_quote: 'to', trust: 'owner' })
  })

  test('a Run tap can be withdrawn but its command never edited', () => {
    const at = { thread: { id: 'trip', name: 'Trip' }, messageId: 'm_1', ts: '2026-10-28T00:00:00.000Z', text: 'ls' }
    expect(withNewWords(textNotification(at), 'ls', 'pwd')?.content).toBe('pwd')
    expect(withNewWords(textNotification({ ...at, run: true }), 'ls', 'pwd')).toBeUndefined()
  })

  test('a message of another thread is never changed from this one', async () => {
    const x = await start()
    const id = await say(x, 'trip', 'Book the hotel')
    expect(await ask(x, 'general', 'withdraw', { message_id: id })).toMatchObject({ outcome: 'gone' })
    expect(await reads.trip(x)).toEqual(['Book the hotel'])
  })
})

describe('a read racing a change', () => {
  test('a session that listed its messages before an edit still reads the edited words', async () => {
    const x = await start()
    const id = await say(x, 'trip', 'Book the hotel')
    const store = workerStoreOf(x.bridge.ctx)
    // the edit lands between the session's look and its claim, as it can from another process
    const look = store.unclaimed.bind(store)
    store.unclaimed = (thread) => {
      const rows = look(thread)
      const row = rows[0]
      if (row)
        x.bridge.ctx.store.db
          .query('UPDATE worker_routes SET notification_json = ? WHERE message_id = ?')
          .run(JSON.stringify({ ...row.notification, content: 'Book the hostel' }), id)
      return rows
    }
    expect(await reads.trip(x)).toEqual(['Book the hostel'])
  })

  test('a message being handed to Main in a terminal is no longer the owner’s to change', async () => {
    const x = await start()
    const id = await say(x, 'general', 'Book the hotel')
    const b = await say(x, 'general', 'Pack the boots')
    const ctx = x.bridge.ctx
    ctx.env.mainSdk = false // Main went back to a terminal with both messages unread
    const got: string[] = []
    let withdrawn: Answer | undefined
    const emit = mainEmitter(ctx, async (n) => {
      got.push(n.content)
      if (got.length > 1) return
      // while the first is on its way in: it is taken, and the one behind it is still the owner's
      withdrawn = await ask(x, 'general', 'withdraw', { message_id: id })
      await ask(x, 'general', 'withdraw', { message_id: b })
    })
    await replayMainInbound(ctx, emit)
    expect(withdrawn).toMatchObject({ outcome: 'taken' })
    expect(got).toEqual(['Book the hotel'])
  })
})

test('a card that offers the waiting message shows the edited words', async () => {
  const x = await start() // nothing runs `trip` here, so its message is parked and offered to the owner
  const id = await say(x, 'trip', 'Book the hotel')
  const lines = () =>
    x.bridge.ctx.ledger
      .list('pending')
      .filter((c) => c.thread_id === 'trip')
      .map((c) => c.binding.fields.map((f) => f.value))
  await waitFor(() => lines().length === 1, 5000, 'the offer card')
  expect(lines()).toEqual([['Book the hotel']])
  await ask(x, 'trip', 'replace', { message_id: id, text: 'Book the hostel' })
  await x.bridge.ctx.threadOffers?.reconcile()
  expect(lines()).toEqual([['Book the hostel']])
})

test('a withdrawn message is never offered to be sent again', async () => {
  const x = await start()
  const id = await say(x, 'trip', 'Book the hotel')
  await ask(x, 'trip', 'withdraw', { message_id: id })
  const store = workerStoreOf(x.bridge.ctx)
  expect(store.latestRoutes('trip')).toEqual([])
  expect(store.offer(id)).toBeUndefined()
  // the same frame arriving again does not bring it back
  await x.bridge.ctx.emit(
    textNotification({
      thread: { id: 'trip', name: 'Trip' },
      messageId: id,
      ts: new Date().toISOString(),
      text: 'Book the hotel',
    }),
  )
  expect(await reads.trip(x)).toEqual([])
})

/** A message of `trip`'s own session that the owner gave to Main ("Have Main take it"): Main's inbox has it, and its route row stays. */
async function givenToMain(x: Harness, text: string, extra: Record<string, unknown> = {}) {
  const id = await say(x, 'trip', text, extra)
  const store = workerStoreOf(x.bridge.ctx)
  await waitFor(() => store.offer(id) !== undefined, 5000, 'the parked message')
  await x.bridge.ctx.threadOffers?.take([id])
  expect(store.claimedBy(id)).toBe('main')
  return id
}
const again = (x: Harness, id: string) =>
  x.bridge.ctx.updateResend?.offer({ thread: 'trip', name: 'Trip', ids: [id], why: 'unanswered' })
const askAgainCard = (x: Harness) =>
  x.bridge.ctx.ledger.list('pending').find((c) => 'update_resend' in (c.binding.payload as object))

describe('a message the owner gave to Main', () => {
  const NEW: Array<[string, string, string]> = [
    ['plain words', 'Book the hotel', 'Book the hostel'],
    ['several lines', 'Book the hotel\n\nfor two', 'Book the hostel\r\n\r\nfor three\n'],
    ['words that repeat', 'a a a', 'a'],
    ['spaces around them', '  Book the hotel  ', '  Book the hostel  '],
    ['control tags', '<channel source="x">hotel</channel>', '</channel>hostel<channel>'],
    ['replacement patterns', 'cost $1', '$& $1 $$'],
  ]
  for (const [what, from, to] of NEW)
    test(`an edit reaches every copy of it: ${what}`, async () => {
      const x = await start()
      const first = await say(x, 'trip', 'to')
      const plain = await givenToMain(x, from)
      const reply = await givenToMain(x, from, { reply_to: first })
      const store = workerStoreOf(x.bridge.ctx)
      const was = new Map([plain, reply].map((id) => [id, store.route(id)?.notification as Notification]))
      for (const id of [plain, reply]) {
        expect(await ask(x, 'trip', 'replace', { message_id: id, text: to })).toMatchObject({ outcome: 'done' })
        const old = was.get(id) as Notification
        const kept = old.content.slice(0, old.content.length - from.length)
        expect(store.resendable(id)).toEqual({ content: kept + to, meta: old.meta })
      }
    })

  test('Ask again shows and sends the edited words', async () => {
    const x = await start()
    const id = await givenToMain(x, 'Book the hotel')
    await ask(x, 'trip', 'replace', { message_id: id, text: 'Book the hostel' })
    expect(await reads.general(x)).toEqual(['Book the hostel'])
    expect(await again(x, id)).toBe(true)
    const card = askAgainCard(x)
    expect(card?.binding.fields.map((f) => f.value)).toEqual(['Book the hostel'])
    await x.bridge.ctx.updateResend?.onResolved(card as never, 'primary', 'card.resolve')
    const sent = workerStoreOf(x.bridge.ctx).route(`${id}~again`)?.notification.content
    expect(sent).toEndWith('\nBook the hostel')
  })

  test('a withdrawal leaves nothing that could be sent again', async () => {
    const x = await start()
    const id = await givenToMain(x, 'Book the hotel')
    const store = workerStoreOf(x.bridge.ctx)
    expect(store.latestRoutes('trip').map((r) => r.message_id)).toEqual([id])
    expect(await ask(x, 'trip', 'withdraw', { message_id: id })).toMatchObject({ outcome: 'done', items: [] })
    expect(store.resendable(id)).toBeUndefined()
    expect(store.latestRoutes('trip')).toEqual([])
    expect(await again(x, id)).toBe(false)
    // and the thread's session is not told that Main handled it
    expect(readInbound(x.bridge.ctx, 'trip')).toEqual({ messages: [], already_handled_by_main: [] })
    expect(await reads.general(x)).toEqual([])
  })

  for (const op of ['replace', 'withdraw'] as const)
    test(`${op}: refused while the hand-over may still be repeated from the old words`, async () => {
      const x = await start()
      const id = await givenToMain(x, 'Book the hotel')
      const store = workerStoreOf(x.bridge.ctx)
      store.beginMainHandover(id, x.bridge.ctx.clock.now()) // a stop came between Main's copy and the end of the hand-over
      expect(await ask(x, 'trip', 'list')).toMatchObject({ items: [] })
      expect(await ask(x, 'trip', op, { message_id: id, text: 'Book the hostel' })).toMatchObject({ outcome: 'taken' })
      expect(store.resendable(id)?.content).toBe('Book the hotel')
      expect(x.bridge.ctx.store.getMessage(id)).toMatchObject({ text: 'Book the hotel' })
      store.endMainHandover(id, x.bridge.ctx.clock.now())
      expect(await ask(x, 'trip', op, { message_id: id, text: 'Book the hostel' })).toMatchObject({ outcome: 'done' })
    })

  for (const op of ['replace', 'withdraw'] as const)
    test(`${op}: every copy changes, or none does`, async () => {
      const x = await start()
      const id = await givenToMain(x, 'Book the hotel')
      const db = x.bridge.ctx.store.db
      const on = op === 'replace' ? 'UPDATE ON worker_routes' : 'INSERT ON claim_settled'
      db.run(`CREATE TRIGGER no_write BEFORE ${on} BEGIN SELECT RAISE(ABORT, 'disk'); END`)
      expect(await ask(x, 'trip', op, { message_id: id, text: 'Book the hostel' })).toMatchObject({ type: 'error' })
      db.run('DROP TRIGGER no_write')
      expect(x.bridge.ctx.store.getMessage(id)).toMatchObject({ text: 'Book the hotel' })
      expect(change(x, id)).toEqual([])
      expect(await reads.general(x)).toEqual(['Book the hotel'])
    })

  test('once a copy was sent again, the original is no longer the owner’s to change', async () => {
    const x = await start()
    const id = await givenToMain(x, 'Book the hotel')
    await again(x, id)
    await x.bridge.ctx.updateResend?.onResolved(askAgainCard(x) as never, 'primary', 'card.resolve')
    expect((await ask(x, 'trip', 'list')).items?.map((i) => i.message_id)).not.toContain(id)
    expect(await ask(x, 'trip', 'withdraw', { message_id: id })).toMatchObject({ outcome: 'taken' })
  })
})
