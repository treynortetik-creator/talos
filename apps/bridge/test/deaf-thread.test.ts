// The deaf-thread alarm's bridge side (packages/protocol/src/deaf-thread.ts): what Main handled while a thread's session could not be
// typed into (the tally the Mac reads to say it), nothing lost and nothing delivered twice when typing works again, the supervisor's
// word reaching `workers.status` and `talos-app doctor`, and a hostile or old file saying nothing.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEAF_THREADS_FILE, NEEDS_YOU_UNTYPEABLE, WorkersFile } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { deafThreadChecks } from '../src/doctor-deaf.ts'
import { pgidOf } from '../src/hub/server.ts'
import type { Notification } from '../src/notify.ts'
import { mainHandledSince } from '../src/router/deaf.ts'
import { ThreadRouter } from '../src/router/router.ts'
import { readInbound, workerStoreOf } from '../src/tools/read-inbound.ts'
import { type Harness, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(30_000))

const NOW = Date.parse('2026-11-22T10:00:00Z')
const home = () => mkdtempSync(join(tmpdir(), 'deaf-'))
const put = (h: string, file: string, body: unknown) =>
  writeFileSync(join(h, file), typeof body === 'string' ? body : JSON.stringify(body))

describe("the supervisor's word that a thread is deaf", () => {
  const file = (over: Record<string, unknown> = {}) => ({
    v: 1,
    at: NOW,
    threads: { delphi: { since: NOW - 11 * 60_000, refusals_1h: 640 } },
    ...over,
  })

  test("doctor: one WARN row per thread past the alarm's wait, with its minutes and count; a short blip has none", () => {
    const h = home()
    put(
      h,
      DEAF_THREADS_FILE,
      file({
        threads: {
          delphi: { since: NOW - 11 * 60_000, refusals_1h: 640 },
          talos: { since: NOW - 30_000, refusals_1h: 30 },
        },
      }),
    )
    const rows = deafThreadChecks(h, NOW)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ level: 'warn', name: 'thread delphi' })
    expect(rows[0]?.detail).toContain('11 min')
    expect(rows[0]?.detail).toContain('640 refused keys')
  })
})

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

async function hub() {
  h = await startHarness({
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
        },
        {
          id: 'trip_sub',
          name: 'Trip Sub',
          kind: 'fixed',
          order: 6,
          notify: 'all',
          archived: false,
          created_at: '2026-10-28T00:00:00.000Z',
          parent_id: 'trip',
        },
      ],
      dedicated: { enabled: true },
    })) as never,
  })
  await waitFor(() => existsSync(join((h as Harness).home, 'run', 'hub.sock')))
  return h
}

const owner = (id: string): Notification => ({
  content: 'Book it',
  meta: { message_id: id, thread_id: 'trip', kind: 'text', trust: 'owner' } as Notification['meta'],
})

function liveWorker(hh: Harness) {
  mkdirSync(hh.home, { recursive: true })
  writeFileSync(
    join(hh.home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: { pid: 1, heartbeat_at: new Date().toISOString(), workers_supported: true },
      threads: {
        trip: {
          state: 'live',
          session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
          tmux: 't-trip',
          pane_pid: pgidOf(process.pid) as number,
          cwd: hh.home,
          error: null,
        },
      },
    }),
  )
}

describe('typing works again: nothing lost, nothing delivered twice', () => {
  test('a message past its deadline is parked, and once the owner has Main take it, Main has it (counted once); one still inside it goes to the thread; neither comes twice', async () => {
    const hh = await hub()
    liveWorker(hh)
    const store = workerStoreOf(hh.bridge.ctx)
    const got: Notification[] = []
    const r = new ThreadRouter(hh.bridge.ctx, async (n) => void got.push(n), { store })
    const now = Date.now()
    // A: the Mac could not type its pointer; the hub's deadline passed
    store.addRoute({
      message_id: 'm-old',
      thread_id: 'trip',
      notification: owner('m-old'),
      woke_at: now - 60_000,
      deadline_at: now - 1,
      cold: false,
    })
    r.resume()
    await waitFor(() => store.offer('m-old') !== undefined, 4000, 'the late one was parked for the owner')
    expect(got).toHaveLength(0) // not given to Main on its own
    await r.offers.take(['m-old']) // the owner's tap: Have Main take it
    expect(got).toHaveLength(1)
    expect(got[0]?.meta).toMatchObject({ message_id: 'm-old', routed: 'fallback' })
    // B: typing recovered, a new message is routed to the thread's own session
    await r.route(owner('m-new'))
    expect(got).toHaveLength(1)
    const read = readInbound(hh.bridge.ctx, 'trip')
    expect(read.messages.map((m) => m.meta.message_id)).toEqual(['m-new']) // the new one, and only it
    expect(read.messages).toHaveLength(1) // only the new one: the old one is Main's
    expect(read.already_handled_by_main).toContain('m-old')
    // asked again, and the relay replays both: nothing is delivered a second time
    expect(readInbound(hh.bridge.ctx, 'trip').messages).toHaveLength(0)
    await r.route(owner('m-old'))
    await r.route(owner('m-new'))
    expect(got).toHaveLength(1)
    expect(mainHandledSince(hh.home, 'trip', 0)).toEqual({ message: 1, run: 0, card: 0 })
    r.close()
  })

  test('a Main claim made later in the same millisecond appears on the next inbound read, once', async () => {
    const hh = await hub()
    const { fakeClock } = await import('@talos-app/testkit')
    const ctx = { ...hh.bridge.ctx, clock: fakeClock() }
    const store = workerStoreOf(ctx)
    const now = ctx.clock.now()
    const mainTakes = (id: string) => {
      store.addRoute({
        message_id: id,
        thread_id: 'trip',
        notification: owner(id),
        woke_at: now,
        deadline_at: now,
        cold: false,
      })
      expect(store.claim(id, 'main', now)).toBe(true)
    }
    const handled = () => readInbound(ctx, 'trip').already_handled_by_main
    expect(handled()).toEqual([])
    mainTakes('m-first')
    expect(handled()).toEqual(['m-first'])
    // another one in the same millisecond, after that was reported: only the new one
    mainTakes('m-second')
    expect(handled()).toEqual(['m-second'])
    expect(handled()).toEqual([])
    ctx.clock.advance(1)
    expect(handled()).toEqual([])
    ctx.clock.advance(1)
    expect(handled()).toEqual([])
  })

  test("the Mac's needs_you for a deaf thread, as workers.json carries it, reaches workers.status with its kind and its step", async () => {
    const hh = await hub()
    liveWorker(hh)
    const raw = JSON.parse(readFileSync(join(hh.home, 'workers.json'), 'utf8'))
    const now = Date.now()
    raw.threads.trip.needs_you = { kind: NEEDS_YOU_UNTYPEABLE, since: new Date(now - 11 * 60_000).toISOString() }
    writeFileSync(join(hh.home, 'workers.json'), JSON.stringify(raw))
    const file = WorkersFile.parse(JSON.parse(readFileSync(join(hh.home, 'workers.json'), 'utf8')))
    const r = new ThreadRouter(hh.bridge.ctx, async () => {}, { store: workerStoreOf(hh.bridge.ctx) })
    const item = r.status(file, { state: 'open' } as never, now).threads[0]
    expect(item?.needs_you?.kind).toBe(NEEDS_YOU_UNTYPEABLE) // a known kind: named, not "a prompt"
    expect(item?.needs_you?.since).toBe(raw.threads.trip.needs_you.since)
    expect(item?.needs_you?.step).toContain('ask Main to take them')
    r.close()
  })
})

describe('work for a thread the Mac flagged as deaf falls back now, not at its claim deadline (issue 2105)', () => {
  const flag = (hh: Harness, kind: string) => {
    const raw = JSON.parse(readFileSync(join(hh.home, 'workers.json'), 'utf8'))
    raw.threads.trip.needs_you = { kind, since: new Date(Date.now() - 11 * 60_000).toISOString() }
    writeFileSync(join(hh.home, 'workers.json'), JSON.stringify(raw))
  }
  const run = (id: string): Notification => ({
    content: 'Hourly report',
    meta: { message_id: id, thread_id: 'trip', kind: 'schedule_run', trust: 'owner', schedule_id: 'report' } as never,
  })

  test('a flagged thread: a scheduled run goes to Main at once and an owner message waits a minute (thread-offer-hold.test.ts) before it is parked', async () => {
    const hh = await hub()
    liveWorker(hh)
    flag(hh, NEEDS_YOU_UNTYPEABLE)
    // the job is a plain session job (the harness has no schedule store of its own)
    const schedules = hh.bridge.ctx.schedules
    Object.assign(hh.bridge.ctx, { schedules: { sessionOnly: () => true, markRanInMain: () => {} } })
    try {
      const store = workerStoreOf(hh.bridge.ctx)
      const got: Notification[] = []
      const r = new ThreadRouter(hh.bridge.ctx, async (n) => void got.push(n), { store })
      expect(r.decide(run('r1'))).toMatchObject({
        to: 'fallback',
        thread: 'trip',
        reason: 'worker_unavailable',
        why: 'deaf_thread_flagged',
      })
      expect(r.decide(owner('m1'))).toMatchObject({ to: 'fallback', thread: 'trip' })
      await r.route(run('r1'))
      expect(got.map((n) => n.meta.message_id)).toEqual(['r1']) // Main has the run now
      await r.route(owner('m1'))
      // held for a minute first (the flag often clears by itself), then parked with the screen named as the cause (thread-offer-hold.test.ts)
      expect(store.offer('m1')).toBeUndefined()
      expect(store.route('m1')?.deadline_at).toBe((store.route('m1')?.woke_at ?? 0) + 60_000)
      expect(got).toHaveLength(1) // the message is not given to Main by itself
      r.close()
    } finally {
      Object.assign(hh.bridge.ctx, { schedules })
    }
  })

  test('not flagged, or flagged for a real prompt: still routed to the thread session, as before', async () => {
    const hh = await hub()
    liveWorker(hh)
    const r = new ThreadRouter(hh.bridge.ctx, async () => {}, { store: workerStoreOf(hh.bridge.ctx) })
    expect(r.decide(owner('m2'))).toMatchObject({ to: 'worker', thread: 'trip' })
    flag(hh, 'a tool permission')
    expect(r.decide(owner('m2'))).toMatchObject({ to: 'worker', thread: 'trip' })
    r.close()
  })
})
