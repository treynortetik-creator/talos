// A queued card.create whose outbox row can no longer be read (issue 2125). The Mac must still know which card it was: the card is retired like
// any other the relay will never show, and one that cannot be told (a row from an older build) is named in the log.
import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { newUlid } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { HistoryStore } from '../src/history-store.ts'
import type { LiveTransport } from '../src/transport.ts'
import { type Harness, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(60_000))
let h: Harness
afterEach(async () => h?.stop())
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
