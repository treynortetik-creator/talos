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
    new WorkerStore(db) // the hub and every worker open the same file
    expect(store.allWaiting()).toHaveLength(2)
  })
})

describe('parking', () => {
  test('is one insert: once, only for a routed message nobody has claimed', () => {
    const store = new WorkerStore(new Database(':memory:'))
    store.addRoute(route('m_a'))
    expect(store.park('m_nope', 'trip', 'deadline', 5_000)).toBe(false) // no route
    expect(store.park('m_a', 'trip', 'deadline', 5_000)).toBe(true)
    expect(store.park('m_a', 'trip', 'switched_off', 6_000)).toBe(false) // parked already: the first reason stands
    expect(store.offer('m_a')).toMatchObject({
      reason: 'deadline',
      offered_at: 5_000,
      card_id: null,
      taken_at: null,
      kept_at: null,
    })
    store.addRoute(route('m_b'))
    expect(store.claim('m_b', 'worker:trip', 5_000)).toBe(true)
    expect(store.park('m_b', 'trip', 'deadline', 5_000)).toBe(false) // the session read it: nothing to offer
  })

  test('a parked route is unclaimed (the session can still read it) but not waiting (no deadline runs for it)', () => {
    const store = new WorkerStore(new Database(':memory:'))
    store.addRoute(route('m_a', 1_000))
    store.addRoute(route('m_b', 2_000))
    store.park('m_a', 'trip', 'deadline', 5_000)
    expect(store.unclaimed('trip').map((r) => r.message_id)).toEqual(['m_a', 'm_b'])
    expect(store.waiting('trip').map((r) => r.message_id)).toEqual(['m_b'])
    expect(store.allWaiting().map((r) => r.message_id)).toEqual(['m_b'])
    expect(store.allUnclaimed()).toHaveLength(2)
  })

  test('the tap is stamped first and returns only what is still unclaimed, in message order; a claim ends the offer', () => {
    const store = new WorkerStore(new Database(':memory:'))
    for (const [id, at] of [
      ['m_a', 1_000],
      ['m_b', 2_000],
      ['m_c', 3_000],
    ] as const) {
      store.addRoute(route(id, at))
      store.park(id, 'trip', 'deadline', at)
    }
    expect(store.claim('m_b', 'worker:trip', 4_000)).toBe(true) // the session got to it first
    expect(store.stampTaken(['m_c', 'm_b', 'm_a'], 5_000)).toEqual(['m_a', 'm_c'])
    expect(store.offer('m_a')?.taken_at).toBe(5_000)
    expect(store.stampTaken(['m_a'], 9_000)).toEqual(['m_a']) // stamped again: the first time stands
    expect(store.offer('m_a')?.taken_at).toBe(5_000)
    // the hand-over row ends the offer with it, in one step
    store.beginMainHandover('m_a', 5_000)
    store.endMainHandover('m_a')
    expect(store.offer('m_a')).toBeUndefined()
  })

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

  test('one fresh wake per recovery episode, never twice for the same one', () => {
    const store = new WorkerStore(new Database(':memory:'))
    expect(store.rewakeEpisodeOnce('trip', 'S1|t1|live', 1)).toBe(true)
    expect(store.rewakeEpisodeOnce('trip', 'S1|t1|live', 2)).toBe(false)
    expect(store.rewakeEpisodeOnce('trip', 'S2|t2|live', 3)).toBe(true)
    expect(store.rewakeEpisodeOnce('other', 'S1|t1|live', 4)).toBe(true)
  })

  test('held files: the route is marked until its files are placed, then it is the session’s to read', () => {
    const store = new WorkerStore(new Database(':memory:'))
    store.addRoute(route('m_a', 1_000, { held_files: true }))
    expect(store.unclaimed('trip')[0]?.held_files).toBe(true)
    store.releaseHeld('m_a', {
      content: 'Book it',
      meta: { ...note('m_a').meta, file_path: '/home/alex/.talos-inbox/trip/x.png' },
    })
    const row = store.route('m_a')
    expect(row?.held_files).toBeUndefined()
    expect(row?.notification.meta.file_path).toBe('/home/alex/.talos-inbox/trip/x.png')
  })
})
