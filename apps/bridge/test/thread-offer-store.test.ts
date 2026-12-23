// The store behind "a message the thread did not take is parked for the owner" (worker/store.ts): the migration of a database made before
// it, the parking step, and the lists the status lines, the dead-session sweep and the re-arm loop read. Plain SQLite in memory; no bridge.
import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import type { Notification } from '../src/notify.ts'
import { type RouteRow, WorkerStore } from '../src/worker/store.ts'

const note = (id: string): Notification => ({
  content: 'Book it',
  meta: { message_id: id, thread_id: 'trip', kind: 'text', trust: 'owner' } as Notification['meta'],
})
const route = (id: string, at = 1_000, extra: Partial<RouteRow> = {}): RouteRow => ({
  message_id: id,
  thread_id: 'trip',
  notification: note(id),
  woke_at: at,
  deadline_at: at + 180_000,
  cold: false,
  ...extra,
})

describe('a database made before parking', () => {
  test('gets the offer table and the held-files column, keeps its rows, and a second open changes nothing', () => {
    const db = new Database(':memory:')
    // the routing table as the build before this one made it: no `held_files`, no offers
    db.exec(`CREATE TABLE worker_routes (
      message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, notification_json TEXT NOT NULL,
      woke_at INTEGER NOT NULL, deadline_at INTEGER NOT NULL, cold INTEGER NOT NULL DEFAULT 0)`)
    db.query(
      'INSERT INTO worker_routes(message_id, thread_id, notification_json, woke_at, deadline_at, cold) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('m_old', 'trip', JSON.stringify(note('m_old')), 1_000, 2_000, 0)
    const store = new WorkerStore(db)
    expect(store.route('m_old')?.held_files).toBeUndefined()
    expect(store.allWaiting().map((r) => r.message_id)).toEqual(['m_old'])
    expect(store.allOffers()).toEqual([])
    expect(store.addRoute(route('m_new', 3_000, { held_files: true }))).toBe(true)
    expect(store.route('m_new')?.held_files).toBe(true)
    store.markSwitchHeld('m_old')
    expect(store.route('m_old')?.switch_held).toBe(true)
    store.endSwitchHold('m_old', 9_000)
    expect(store.route('m_old')).toMatchObject({ deadline_at: 9_000 })
    expect(store.route('m_old')?.switch_held).toBeUndefined()
    new WorkerStore(db) // the hub and every worker open the same file
    expect(store.allWaiting()).toHaveLength(2)
  })
})

describe('parking', () => {
  test('a lead change moves the route and takes its offer, unless the session claimed it first', () => {
    const store = new WorkerStore(new Database(':memory:'))
    store.addRoute(route('m_a'))
    store.park('m_a', 'trip', 'deadline', 5_000)
    expect(store.rekey('m_a', 'packing', 6_000, 9_000, true)).toBe(true)
    expect(store.route('m_a')).toMatchObject({ thread_id: 'packing', woke_at: 6_000, deadline_at: 9_000, cold: true })
    expect(store.offer('m_a')).toBeUndefined()
    expect(store.waiting('packing')).toHaveLength(1)
    store.addRoute(route('m_b'))
    store.claim('m_b', 'worker:trip', 7_000)
    expect(store.rekey('m_b', 'packing', 8_000, 9_000, true)).toBe(false)
  })
})
