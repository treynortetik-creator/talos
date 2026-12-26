// Does a message still wait for a thread's session (#2422)? The runner asks before it starts one only for a message kept owed over a missing
// folder. Read from a real history.sqlite, written the way the hub writes it.
import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Notification } from '../src/notify.ts'
import { FLEET_HANDOVER_MS, PeerLedger } from '../src/peer/ledger.ts'
import { firstTurnPort } from '../src/sdk-thread/first-turn.ts'
import { giveBackFirstReads, noteFirstReads, takeFirstRead } from '../src/worker/first-reads.ts'
import { WorkerStore } from '../src/worker/store.ts'
import { holdsOpen, messageWaits } from '../src/worker/waiting.ts'

const NOW = Date.parse('2026-12-22T08:00:00.000Z')
const undo: Array<() => void> = []
afterEach(() => {
  for (const f of undo.splice(0).reverse()) f()
})
function place() {
  const home = mkdtempSync(join(tmpdir(), 'talos-waits-'))
  undo.push(() => rmSync(home, { recursive: true, force: true }))
  return home
}
function hub() {
  const home = place()
  const db = new Database(join(home, 'history.sqlite'))
  undo.push(() => db.close())
  db.exec('PRAGMA journal_mode = WAL')
  const store = new WorkerStore(db)
  const route = (id: string, o: { thread?: string; kind?: string; held?: boolean } = {}) =>
    store.addRoute({
      message_id: id,
      thread_id: o.thread ?? 'trip',
      notification: { content: 'x', meta: { message_id: id, kind: o.kind ?? 'text' } } as unknown as Notification,
      woke_at: NOW,
      deadline_at: NOW,
      cold: true,
      ...(o.held ? { held_files: true } : {}),
    })
  return { home, db, store, route, waits: (at = NOW) => messageWaits(home, 'trip', at) }
}

describe('messageWaits', () => {
  test('no database, or one that cannot be read: unknown, never "nothing waits"', () => {
    const none = place()
    expect(messageWaits(none, 'trip', NOW)).toBeNull()
    writeFileSync(
      join(none, 'history.sqlite'),
      'not a database, only some words that are long enough to be read as one',
    )
    expect(messageWaits(none, 'trip', NOW)).toBeNull()
  })

  test.each(['text', 'card_action', 'schedule_run', 'handoff', 'wake'])('an unclaimed %s message waits', (kind) => {
    const x = hub()
    expect(x.waits()).toBe(false)
    x.route('m1', { kind })
    expect(x.waits()).toBe(true)
  })

  test('another thread’s message is not this one’s', () => {
    const x = hub()
    x.route('m1', { thread: 'work' })
    expect(x.waits()).toBe(false)
  })

  const gone: Array<[string, (s: WorkerStore) => void]> = [
    ['Main took it', (s) => s.claimMainHandover('m1', NOW)],
    ['the owner gave it to Main and Talos closed before the hand-over', (s) => void s.stampTaken(['m1'], NOW)],
    ['the owner dropped it', (s) => void s.supersede('m1', 'trip', NOW, 'dropped')],
    ['the session read it', (s) => void s.claim('m1', 'worker:trip', NOW)],
  ]
  test.each(gone)('%s: it waits no more, and a second one still does', (_name, end) => {
    const x = hub()
    x.route('m1')
    x.store.park('m1', 'trip', 'deadline', NOW)
    expect(x.waits()).toBe(true) // parked and offered: the session can still read it
    end(x.store)
    expect(x.waits()).toBe(false)
    x.route('m2')
    expect(x.waits()).toBe(true)
  })

  test('a message whose files are not in the inbox yet cannot be read, so it is not waited for', () => {
    const x = hub()
    x.route('m1', { held: true })
    expect(x.waits()).toBe(false)
  })

  test('a fleet job offered again waits though Main has its route, until its window ends', () => {
    const x = hub()
    const ledger = new PeerLedger(x.db)
    const note = { content: 'x', meta: { message_id: 'p1', kind: 'fleet' } } as unknown as Notification
    x.route('p1', { kind: 'fleet' })
    ledger.holdTask(
      { job: 'j1', dir: 'in', peer: 'mini', msg_id: 'p1', thread: 'trip', label: 'TASK', at: NOW },
      note,
      undefined,
      false,
    )
    x.store.claim('p1', 'main', NOW)
    expect(x.waits()).toBe(false)
    ledger.offerTasks('trip', NOW)
    expect(x.waits()).toBe(true)
    expect(x.waits(NOW + FLEET_HANDOVER_MS)).toBe(false)
  })
})
test('a message put into a turn waits again only when the turn did nothing with it, and never while it may still go in', () => {
  const x = hub()
  const handOut = (id: string) => {
    if (x.store.claim(id, 'worker:trip', NOW)) noteFirstReads(x.db, 'trip', `turn-${id}`, [id])
    return `turn-${id}`
  }
  for (const id of ['late', 'unsent', 'worked', 'cut']) x.route(id)
  // the session read for itself first: the turn may not have it any more
  handOut('late')
  expect([giveBackFirstReads(x.db, 'trip'), takeFirstRead(x.home, 'turn-late')]).toEqual([1, false])
  expect([takeFirstRead(x.home, handOut('worked')), giveBackFirstReads(x.db, 'trip')]).toEqual([true, 0])
  handOut('unsent')
  // after a kill, with no conversation to look into: the saved mark of a used tool counts, for a message that went in
  const { recover } = firstTurnPort({ home: x.home, loginEnv: () => null } as Parameters<typeof firstTurnPort>[0])
  expect(recover('trip', x.home, null, true)).toBe(true)
  expect([takeFirstRead(x.home, handOut('cut')), recover('trip', x.home, null, false)]).toEqual([true, false])
  expect(x.store.unclaimed('trip').map((r) => r.message_id)).toEqual(['late', 'unsent', 'cut'])
})
test('a card or a set wake of the thread is open; with no database that cannot be told, so it counts as open', () => {
  expect(holdsOpen(place(), 'trip')).toBe(true)
  const x = hub()
  x.db.exec("CREATE TABLE cards (id, thread_id, state); INSERT INTO cards VALUES ('c_1', 'main', 'pending')")
  x.db.exec('CREATE TABLE wake_me (thread_id, state)')
  expect(holdsOpen(x.home, 'trip')).toBe(false)
  x.store.setCardRaiser('c_1', 'trip', NOW)
  expect(holdsOpen(x.home, 'trip')).toBe(true)
  x.db.exec("DELETE FROM cards; INSERT INTO wake_me VALUES ('trip', 'pending')")
  expect(holdsOpen(x.home, 'trip')).toBe(true)
})
