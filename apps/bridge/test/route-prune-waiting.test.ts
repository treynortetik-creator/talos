// The retention pass runs at bridge start BEFORE the router looks at what still waits (bridge.ts start), so a message whose claim deadline was
// still running when the Mac went away for more than a week was deleted there, with no card and no word. Real bridge, stopped and started again.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeClock, t } from '@talos-app/testkit'
import { Bridge } from '../src/bridge.ts'
import { nullLogger } from '../src/log.ts'
import type { Notification } from '../src/notify.ts'
import { readInbound } from '../src/tools/read-inbound.ts'
import { inboxPath, placeFilesInInbox, pruneInbox, pruneInboxes } from '../src/worker/inbox.ts'
import type { WorkerStore } from '../src/worker/store.ts'
import { eventually, type Harness, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(30_000))
const DAY = 24 * 3600_000
const HOUR = 3600_000
const A1 = 'm_01JBF3V7Q8K2M4N6P8R0S2T4A1'
const B1 = 'm_01JBF3V7Q8K2M4N6P8R0S2T4B1'
const CARD = 'c_01JBF3V7Q8K2M4N6P8R0S2T4D1'

let h: Harness | undefined
let second: Bridge | undefined
afterEach(async () => {
  await second?.stop()
  second = undefined
  await h?.stop()
  h = undefined
})

async function hub() {
  const clock = fakeClock(new Date().toISOString())
  const x = await startHarness({
    clock,
    bridge: { pollMs: 2_000_000_000 },
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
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
          session_opts: { cwd: '/home/alex/trip' },
        },
      ],
      dedicated: { enabled: true },
    })) as never,
  })
  h = x
  await waitFor(() => existsSync(join(x.home, 'run', 'hub.sock')))
  const workers = (state = 'busy') =>
    writeFileSync(
      join(x.home, 'workers.json'),
      JSON.stringify({
        v: 1,
        supervisor: { pid: 1, heartbeat_at: new Date(clock.now()).toISOString(), workers_supported: true },
        threads: {
          trip: {
            state,
            session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
            tmux: 't-trip',
            pane_pid: 0,
            cwd: '/home/alex/trip',
            restarts: [],
            error: null,
          },
        },
      }),
    )
  workers()
  /** The Mac is off for `days`, then Talos starts again. */
  const restartAfter = async (days: number, state = 'busy') => {
    await x.bridge.stop()
    clock.advance(days * DAY)
    workers(state)
    second = await Bridge.create({
      env: x.bridge.ctx.env,
      logger: nullLogger,
      clock,
      homeWatch: false,
      scheduleWatch: false,
      pollMs: 2_000_000_000,
      apps: { watch: false },
    })
    const got: Notification[] = []
    second.setEmit(async (n) => void got.push(n))
    second.start()
    clock.advance(1_000)
    return { bridge: second, got }
  }
  return { x, clock, restartAfter }
}

const owner: Notification = {
  content: 'Book it',
  meta: { message_id: A1, thread_id: 'trip', chat_id: 'trip', kind: 'text', trust: 'owner' } as never,
}

test('a message still waiting when the Mac went off for eight days is offered at the next start, not deleted', async () => {
  const { x, restartAfter } = await hub()
  await x.bridge.router?.route(owner) // the session is in a turn: it has not read it
  const { bridge } = await restartAfter(8)
  expect(bridge.router?.store.route(A1)?.notification.content).toBe('Book it')
  await eventually(() => expect(bridge.router?.store.offer(A1)?.card_id).toBeTruthy()) // "Have Main take it" / "Keep waiting"
})

test('a message the owner gave to Main, cut off by the stop, still reaches Main eight days later', async () => {
  const { x, clock, restartAfter } = await hub()
  await x.bridge.router?.route(owner)
  const store = x.bridge.router?.store
  store?.park(A1, 'trip', 'deadline', clock.now())
  store?.stampTaken([A1], clock.now())
  store?.claim(A1, 'main', clock.now()) // the take's own two writes (router.claimLate); the Mac goes off before Main gets it
  store?.beginMainHandover(A1, clock.now())
  const { got } = await restartAfter(8)
  await eventually(() => expect(got.map((n) => n.meta.message_id)).toContain(A1))
})

/** Puts a download in the media folder and returns the notification that names it. */
function withFile(home: string, id = A1, name = 'md_one.png'): Notification {
  mkdirSync(join(home, 'media'), { recursive: true })
  writeFileSync(join(home, 'media', name), 'the photo')
  return {
    content: 'See the photo',
    meta: { ...owner.meta, message_id: id, kind: 'file', file_path: join(home, 'media', name) } as never,
  }
}

const texts = (b: Bridge) => b.ctx.store.page({ thread_id: 'trip', limit: 50 }).messages.map((m) => m.text ?? '')

describe('the files of a message that is kept', () => {
  test('a file message read eight days later still has its file', async () => {
    const { x, restartAfter } = await hub()
    await x.bridge.router?.route(withFile(x.home))
    const { bridge } = await restartAfter(8)
    const read = readInbound(bridge.ctx, 'trip').messages
    expect(read.map((m) => m.meta.message_id)).toEqual([A1])
    expect(readFileSync(read[0]?.meta.file_path as string, 'utf8')).toBe('the photo')
  })

  test('a file message on its way to Main when the Mac went off reaches Main with its file, which outlives the next clean-up', async () => {
    const { x, clock, restartAfter } = await hub()
    await x.bridge.router?.route(withFile(x.home))
    const store = x.bridge.router?.store
    store?.park(A1, 'trip', 'deadline', clock.now())
    store?.stampTaken([A1], clock.now())
    store?.claim(A1, 'main', clock.now())
    store?.beginMainHandover(A1, clock.now())
    // the claim is a week old and more, so once Main has the message nothing but the hand-over a moment ago keeps the file
    const { bridge, got } = await restartAfter(8)
    await eventually(() => expect(got.map((n) => n.meta.message_id)).toContain(A1))
    const path = got.find((n) => n.meta.message_id === A1)?.meta.file_path as string
    expect(readFileSync(path, 'utf8')).toBe('the photo')
    await eventually(() => expect(bridge.router?.store.hasMainHandover(A1)).toBe(false))
    clock.advance(7 * HOUR) // past PRUNE_EVERY_MS
    await bridge.poll()
    expect(readFileSync(path, 'utf8')).toBe('the photo')
  })

  test('a new file for the thread does not push out the file of a message that waits', async () => {
    const { x, clock } = await hub()
    await x.bridge.router?.route(withFile(x.home))
    const path = x.bridge.router?.store.route(A1)?.notification.meta.file_path as string
    clock.jump(8 * DAY) // each timer once, not every tick of eight days
    await x.bridge.router?.route(withFile(x.home, B1, 'md_two.png'))
    expect(x.bridge.router?.store.route(B1)).toBeDefined()
    expect(existsSync(path)).toBe(true)
  })
})

test('a message the session read and had not answered is still reported after eight days off', async () => {
  const { x, restartAfter } = await hub()
  await x.bridge.router?.route(owner)
  expect(readInbound(x.bridge.ctx, 'trip').messages).toHaveLength(1)
  const { bridge } = await restartAfter(8, 'parked')
  bridge.optionCTick()
  await eventually(() => expect(texts(bridge).filter((l) => l.includes('stopped before it answered'))).toHaveLength(1))
  expect(bridge.router?.store.isSettled(A1)).toBe(true)
})

test('a card tap that waited eight days is never given to the session: its card ends', async () => {
  const { x, clock, restartAfter } = await hub()
  x.bridge.router?.store.setCardRaiser(CARD, 'trip', clock.now())
  await x.bridge.router?.route({
    content: 'Card "Send" tapped.',
    meta: {
      message_id: CARD,
      thread_id: 'trip',
      chat_id: 'trip',
      kind: 'card_action',
      trust: 'owner',
      card_id: CARD,
    } as never,
  })
  expect(x.bridge.router?.store.route(CARD)).toBeDefined()
  const { bridge, got } = await restartAfter(8)
  expect(readInbound(bridge.ctx, 'trip').messages).toHaveLength(0) // at once: before the router has looked at it
  const store = bridge.router?.store as WorkerStore
  await eventually(() => expect(store.isSettled(CARD)).toBe(true))
  expect(store.offer(CARD)).toBeUndefined()
  expect(got.filter((n) => n.meta.message_id === CARD)).toHaveLength(0)
})

describe('what the clean-up keeps and deletes', () => {
  /** Each row is routed nine days ago; returns the ids left after a clean-up now. */
  async function left(rows: Record<string, (s: WorkerStore, id: string, old: number, now: number) => void>) {
    const { x, clock } = await hub()
    const s = x.bridge.router?.store as WorkerStore
    const now = clock.now()
    const old = now - 9 * DAY
    for (const [id, set] of Object.entries(rows)) {
      s.addRoute({
        message_id: id,
        thread_id: 'trip',
        notification: { ...owner, meta: { ...owner.meta, message_id: id } },
        woke_at: old,
        deadline_at: old,
        cold: true,
      })
      set(s, id, old, now)
    }
    s.prune(now)
    const ids = x.bridge.ctx.store.db.query('SELECT message_id AS id FROM worker_routes ORDER BY id').all()
    return { s, ids: (ids as Array<{ id: string }>).map((r) => r.id), db: x.bridge.ctx.store.db, now, old }
  }
  const raw = (json: string) => (_: WorkerStore, id: string) => {
    h?.bridge.ctx.store.db.query('UPDATE worker_routes SET notification_json = ? WHERE message_id = ?').run(json, id)
  }

  test('every unfinished state is kept, every finished one goes a week after it was finished', async () => {
    const r = await left({
      keep_unclaimed: () => {},
      keep_parked: (s, id, old) => void s.park(id, 'trip', 'deadline', old),
      keep_read: (s, id, old) => void s.claim(id, 'worker:trip', old),
      keep_handover: (s, id, old) => {
        s.claim(id, 'main', old)
        s.beginMainHandover(id, old)
      },
      keep_take_without_its_row: (s, id, old) => {
        s.park(id, 'trip', 'deadline', old)
        s.stampTaken([id], old)
        s.claim(id, 'main', old)
      },
      keep_just_settled: (s, id, old, now) => {
        s.claim(id, 'worker:trip', old)
        s.settleClaims([id], now - DAY)
      },
      keep_just_taken: (s, id, _old, now) => void s.claim(id, 'main', now - DAY),
      keep_no_kind: (s, id) => raw(JSON.stringify({ content: 'x', meta: { message_id: id } }))(s, id),
      gone_settled: (s, id, old) => {
        s.claim(id, 'worker:trip', old)
        s.settleClaims([id], old)
      },
      gone_main_has_it: (s, id, old) => void s.claim(id, 'main', old),
    })
    expect(r.ids).toEqual(r.ids.filter((id) => id.startsWith('keep_')))
    expect(r.ids).toHaveLength(8)
  })
})

describe('the inbox clean-up and the files still in use', () => {
  async function inbox() {
    const { x } = await hub()
    const root = x.bridge.ctx.paths.inbox
    const mediaDir = join(x.home, 'media')
    const put = (name: string) => {
      const n = placeFilesInInbox(withFile(x.home, A1, name), { root, mediaDir, thread: 'trip', now: Date.now() })
      return n.meta.file_path as string
    }
    const age = (...paths: string[]) => {
      const at = new Date(Date.now() - 9 * DAY)
      for (const p of paths) utimesSync(p, at, at)
    }
    return { root, mediaDir, put, age, home: x.home }
  }

  test('age takes only what no row names; size takes a finished one but never one that is needed', async () => {
    const { root, put, age } = await inbox()
    const needed = put('md_a.png')
    const kept = put('md_b.png')
    const free = put('md_c.png')
    age(needed, kept, free)
    const inUse = new Map([
      [needed, 'needed'],
      [kept, 'kept'],
    ] as const)
    pruneInboxes(root, Date.now(), undefined, inUse)
    expect([needed, kept, free].map(existsSync)).toEqual([true, true, false])
    pruneInbox(root, 'trip', Date.now(), { maxAgeMs: 7 * DAY, maxBytes: 0 }, inUse)
    expect([needed, kept].map(existsSync)).toEqual([true, false])
  })

  test('when what is in use cannot be read, the message still gets its file and nothing is removed', async () => {
    const { root, mediaDir, put, age, home } = await inbox()
    const old = put('md_old.png')
    age(old)
    const n = placeFilesInInbox(withFile(home, B1, 'md_new.png'), {
      root,
      mediaDir,
      thread: 'trip',
      now: Date.now(),
      inUse: () => {
        throw new Error('locked')
      },
    })
    expect(n.meta.file_path).toBe(join(inboxPath(root, 'trip'), 'md_new.png'))
    expect(existsSync(n.meta.file_path as string)).toBe(true)
    expect(existsSync(old)).toBe(true)
  })
})
