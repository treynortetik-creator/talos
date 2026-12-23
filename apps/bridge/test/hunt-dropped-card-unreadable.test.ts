// A queued card.create whose outbox row can no longer be read (issue 2125). The Mac must still know which card it was: the card is retired like
// any other the relay will never show, and one that cannot be told (a row from an older build) is named in the log.
import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MAX_FRAME_BYTES, newUlid } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { HistoryStore } from '../src/history-store.ts'
import { tellAgentOfDrop } from '../src/outbox-drop.ts'
import type { LiveTransport } from '../src/transport.ts'
import { type Harness, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(60_000))
let h: Harness
afterEach(async () => h?.stop())

type Frame = { id: string; type: string; card: { id: string } }
const ctx = () => h.bridge.ctx
const transport = () => ctx().transport as LiveTransport
const state = (id: string) => ctx().ledger.get(id)?.state
const cardRow = () =>
  ctx()
    .store.outboxList()
    .find((r) => r.type === 'card.create') as { id: string; json: string }
const damage = (json: string) => ctx().store.db.query('UPDATE outbox SET json = ? WHERE id = ?').run(json, cardRow().id)

/** A bridge whose relay is gone, with one card queued by the real card tool. Returns the card's id. */
async function queuedCard(title = 'Book the hotel') {
  h = await startHarness()
  h.bridge.poll = async () => {}
  ;(transport() as unknown as { http: { post: () => Promise<never> } }).http.post = async () => {
    throw new Error('relay unreachable')
  }
  // no socket either, and none comes back: the test says when the outbox is read
  Object.defineProperty(transport(), 'client', { value: { connected: false, send: () => false } })
  return queueCard(title)
}
async function queueCard(title: string) {
  const id = await sentCard(title)
  expect(cardRow()).toBeDefined()
  return id
}
/** Makes a card with the real card tool, sent if the relay is there. */
async function sentCard(title = 'Book the hotel') {
  const res = await h.bridge.callTool('card', {
    thread_id: 'general',
    kind: 'generic',
    title,
    primary_label: 'Go',
    kill_label: 'Kill it',
    risk: 'low',
    origin: 'chat',
  })
  return /card (c_[0-9A-HJKMNP-TV-Z]{26})/.exec(res.content[0]?.text ?? '')?.[1] as string
}

/** Everything the bridge sent so far has reached the relay. */
async function relayRoundTrip(h: Harness) {
  const nonce = newUlid()
  h.relay.sendToBridge({ type: 'ping', nonce }, { durable: false })
  await h.relay.expectFrame('pong', (f) => f.nonce === nonce, { direction: 'from_bridge' })
}

describe('a dropped card.create row that cannot be read', () => {
  for (const [name, broken] of [
    ['cut short', (json: string) => json.slice(0, 40)],
    ['empty', () => ''],
    ['not JSON at all', () => '%% garbage'],
  ] as const)
    test(`${name}: its card is retired, its history row goes, and the agent hears which card it was`, async () => {
      const id = await queuedCard()
      const before = h.notes.length
      damage(broken(cardRow().json))
      transport().flushOutbox()
      await waitFor(() => state(id) === 'expired', 3000, 'the card retired')
      await waitFor(() => ctx().store.getMessage(`m_${id.slice(2)}`) === undefined, 3000, 'the history row removed')
      await waitFor(() => h.notes.slice(before).some((n) => n.content.includes(id)), 3000, 'the agent told')
      const note = h.notes.slice(before).find((n) => n.content.includes(id))
      expect(note?.content).toContain('could not be read back from the queue')
      expect(note?.content).toContain('Book the hotel')
      expect(note?.meta.thread_id).toBe('general')
    })

  test('refused by the relay, or too large: the same', async () => {
    const id = await queuedCard()
    damage('{"id":')
    transport().onError(cardRow().id, 'bad_frame', 'invalid frame')
    await waitFor(() => state(id) === 'expired', 3000, 'the refused card retired')

    const big = await queueCard('Too large now')
    damage('x'.repeat(MAX_FRAME_BYTES + 1))
    transport().flushOutbox()
    await waitFor(() => state(big) === 'expired', 3000, 'the too large card retired')
  })

  // valid JSON, but no longer the frame that was queued: no answer of the relay could ever name this row
  for (const [name, change] of [
    ['null', () => null],
    ['a number', () => 7],
    ['a string', () => 'x'],
    ['a list', () => []],
    ['an empty object', () => ({})],
    ['a frame without its id', ({ id: _id, ...f }: Frame) => f],
    ['a frame with another id', (f: Frame) => ({ ...f, id: '01JBF3V7Q8K2M4N6P8R0S2T4V6' })],
    ['a frame of another type', (f: Frame) => ({ ...f, type: 'card.update' })],
    ['a frame without its card', ({ card: _card, ...f }: Frame) => f],
    ['a frame with a null card', (f: Frame) => ({ ...f, card: null })],
    ['a frame naming another card', (f: Frame) => ({ ...f, card: { ...f.card, id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4V6' } })],
  ] as Array<[string, (f: Frame) => unknown]>)
    test(`JSON that is ${name}: dropped by the flush, and its card is retired`, async () => {
      const id = await queuedCard()
      const row = cardRow()
      damage(JSON.stringify(change(JSON.parse(row.json) as Frame)))
      transport().flushOutbox()
      expect(ctx().store.outboxGet(row.id)).toBeUndefined()
      await waitFor(() => state(id) === 'expired', 3000, 'the card retired')
    })

  test('a card the relay already holds (its ack was lost) is closed there too', async () => {
    h = await startHarness()
    const id = await sentCard()
    // the ack never arrived, so the row was still queued when it was damaged
    ctx().store.outboxAdd('f_lost_ack', 'card.create', '{"id":', Date.now(), id)
    transport().flushOutbox()
    await h.relay.expectFrame('card.update', (f) => f.card_id === id && f.state === 'expired', {
      direction: 'from_bridge',
    })
    expect(state(id)).toBe('expired')
  })

  test('a card the owner already decided stays decided, and no update says it expired', async () => {
    h = await startHarness()
    const id = await sentCard()
    ctx().store.db.query("UPDATE cards SET state = 'done' WHERE id = ?").run(id)
    ctx().store.outboxAdd('f_lost_ack', 'card.create', '{"id":', Date.now(), id)
    const before = h.notes.length
    transport().flushOutbox()
    await waitFor(() => h.notes.length > before, 3000, 'the agent told')
    await relayRoundTrip(h)
    expect(state(id)).toBe('done')
    expect(h.relay.frames.some((r) => r.frame.type === 'card.update')).toBe(false)
  })

  test('only that card: another pending card stays, and so does one the damaged text names', async () => {
    const other = await queuedCard('Still waiting')
    ctx().store.outboxDelete(cardRow().id) // the relay took this one
    const id = await queueCard('Damaged')
    damage(`{"card":{"id":"${other}"`)
    transport().flushOutbox()
    await waitFor(() => state(id) === 'expired', 3000, 'the damaged card retired')
    expect(state(other)).toBe('pending')
  })

  test('a row queued by an older build has no card id: nothing is guessed, and the log names the cards it can be', async () => {
    const id = await queuedCard()
    const warned: Array<[string, unknown]> = []
    const warn = ctx().log.warn.bind(ctx().log)
    ctx().log.warn = (msg: string, extra?: Record<string, unknown>) => {
      warned.push([msg, extra])
      warn(msg, extra)
    }
    ctx().store.db.query('UPDATE outbox SET card_id = NULL').run()
    damage('{"id":')
    const row = cardRow().id
    transport().flushOutbox()
    expect(warned).toContainEqual([
      'dropped card not known; it stays pending until it expires',
      { id: row, cards: [id] },
    ])
    expect(state(id)).toBe('pending')
  })

  test('a damaged row that is not a card retires nothing', async () => {
    const id = await queuedCard()
    tellAgentOfDrop(ctx(), { id: 'f_x', type: 'card.update', json: '{', reason: 'unreadable', cardId: id })
    tellAgentOfDrop(ctx(), { id: 'f_y', type: 'reply', json: '{', reason: 'unreadable' })
    expect(state(id)).toBe('pending')
  })
})

test('an outbox from before the card id column opens, keeps its rows, and takes new ones', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'outbox-')), 'history.sqlite')
  const old = new Database(file, { create: true })
  old.exec(
    'CREATE TABLE outbox (ord INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, type TEXT NOT NULL, json TEXT NOT NULL, created_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0)',
  )
  old.exec("INSERT INTO outbox (id, type, json, created_at) VALUES ('f_old', 'reply', '{}', 1)")
  old.close()
  const s = new HistoryStore(file)
  s.outboxAdd('f_new', 'card.create', '{}', 2, 'c_1')
  expect(s.outboxList().map((r) => [r.id, r.card_id])).toEqual([
    ['f_old', null],
    ['f_new', 'c_1'],
  ])
  s.close()
})
