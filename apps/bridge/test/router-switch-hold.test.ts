import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CLAIM_DEADLINE_COLD_MS, WORKER_POINTER_TEXT } from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import type { Notification } from '../src/notify.ts'
import { ThreadRouter } from '../src/router/router.ts'
import { workerStoreOf } from '../src/tools/read-inbound.ts'
import { SDK_WORKERS_FILE, sdkSwitchingUntil, WorkersReader } from '../src/worker/files.ts'
import { type Harness, startHarness, waitFor } from './helpers.ts'
import { settle, world } from './sdk-thread/switch-world.ts'
import { cleanupHomes, live } from './worker-lifecycle/harness.ts'
import { discardTraces } from './worker-lifecycle/trace.ts'

setDefaultTimeout(t(30_000))

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
  discardTraces()
  cleanupHomes()
})

async function hub(runtime: 'sdk' | 'cli' = 'cli') {
  h = await startHarness({
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      // config says cli: the flip from sdk has happened, the runner has not let go yet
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
          runtime,
        },
      ],
      dedicated: { enabled: true },
    })) as never,
  })
  await waitFor(() => existsSync(join((h as Harness).home, 'run', 'hub.sock')))
  return h
}

const note = (id: string): Notification => ({
  content: 'Book it',
  meta: { message_id: id, thread_id: 'trip', kind: 'owner' } as Notification['meta'],
})

/** The runner's file with a thread still held, as the runner leaves it while a turn runs after a flip to cli. */
function holdFile(home: string, untilMs: number) {
  writeFileSync(
    join(home, SDK_WORKERS_FILE),
    JSON.stringify({
      v: 1,
      threads: {
        trip: {
          state: 'live',
          session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
          tmux: 't-trip',
          pane_pid: 0,
          cwd: home,
          restarts: [],
          error: null,
          runtime: 'sdk',
          sdk_switching_until: untilMs,
        },
      },
    }),
  )
}

function seed(hh: Harness, n: Notification) {
  const store = workerStoreOf(hh.bridge.ctx)
  const now = Date.now()
  store.addRoute({
    message_id: n.meta.message_id as string,
    thread_id: 'trip',
    notification: n,
    woke_at: now - 6 * 60_000,
    deadline_at: now - 1, // 3 minutes of a 6 minute turn have passed
    cold: true,
  })
  return store
}

test('sdk -> cli during a long turn: M is never answered by Main, and the pane that starts claims it', async () => {
  const hh = await hub()
  holdFile(hh.home, Date.now() + 30 * 60_000)
  const store = seed(hh, note('m-1'))
  const got: Notification[] = []
  const clock = fakeClock(new Date().toISOString())
  const r = new ThreadRouter({ ...hh.bridge.ctx, clock }, async (n) => void got.push(n), { store })
  r.resume() // past its deadline: fires now
  // timing-ok: negative window: the deadline has passed and Main must still not get it
  clock.advance(400)
  await settle()
  expect(got).toHaveLength(0)
  expect(store.claimedBy('m-1')).toBeUndefined()
  // the turn ends, the runner lets go (its entry is gone), and the pane's worker starts and claims
  rmSync(join(hh.home, SDK_WORKERS_FILE))
  // timing-ok: negative window: the router looks again and finds the hold over; the message gets a fresh deadline
  clock.advance(2600)
  await settle()
  expect(got).toHaveLength(0)
  expect(store.claim('m-1', 'worker:trip', Date.now())).toBe(true)
  // timing-ok: negative window: a claimed message is never given to Main
  clock.advance(200)
  await settle()
  expect(got).toHaveLength(0)
  expect(store.claimedBy('m-1')).toBe('worker:trip')
  r.close()
})

describe('a bridge restart around the end of a switch hold', () => {
  const owner = (id: string): Notification => ({
    content: 'hello',
    meta: { thread_id: 'trip', message_id: id, kind: 'text', trust: 'owner' } as Notification['meta'],
  })

  /** One home and one fake clock with a router that can be restarted at any moment. */
  async function restartable(n: Notification) {
    const hh = await hub()
    const store = seed(hh, n)
    const clock = fakeClock(new Date().toISOString())
    const got: Notification[] = []
    let r: ThreadRouter | undefined
    const start = () => {
      r = new ThreadRouter({ ...hh.bridge.ctx, clock }, async (x) => void got.push(x), { store })
      r.resume()
      clock.advance(0) // a deadline that has passed fires now
    }
    return { home: hh.home, db: hh.bridge.ctx.store.db, store, clock, got, start, stop: () => r?.close() }
  }

  test('the new session can still take the message after the restart, and nobody else gets it', async () => {
    const w = await restartable(owner('m-r0'))
    holdFile(w.home, w.clock.now() + 60_000)
    w.start()
    rmSync(join(w.home, SDK_WORKERS_FILE))
    w.clock.advance(2_000)
    w.stop()
    w.start()
    expect(w.store.offer('m-r0')).toBeUndefined()
    expect(w.store.claim('m-r0', 'worker:trip', w.clock.now())).toBe(true)
    w.clock.advance(CLAIM_DEADLINE_COLD_MS)
    await settle()
    expect(w.store.offer('m-r0')).toBeUndefined()
    expect(w.store.claimedBy('m-r0')).toBe('worker:trip')
    expect(w.got).toHaveLength(0)
    w.stop()
  })
})

test('M at t0 is never answered by Main, and the SDK session started when the pane parks claims it', async () => {
  const hh = await hub()
  // the real pane lifecycle on a fake pane and the real runner on a fake query share one home; the router reads that home's files
  const w = world()
  const clock = fakeClock(new Date().toISOString())
  w.clock.set(clock.now()) // the runner's hold and the router's deadlines use the same starting time
  await live(w.x)
  w.flip('sdk')
  expect(await w.runner.notify('trip')).toBe('held') // M at t0: the pane still holds the thread
  await w.x.tick() // the pane is asked to end after its turn
  expect(sdkSwitchingUntil(w.x.home, 'trip')).not.toBeNull() // the runner says so in its file
  const store = seed(hh, note('m-3')) // 3 minutes have passed: the cold deadline is due
  const got: Notification[] = []
  const r = new ThreadRouter({ ...hh.bridge.ctx, clock }, async (n) => void got.push(n), {
    store,
    workers: new WorkersReader(w.x.home),
  })
  r.resume()
  // timing-ok: negative window: the deadline has passed while the pane is still in its turn
  clock.advance(400)
  await settle()
  expect(got).toHaveLength(0)
  for (let s = 0; s < 240; s += 2) {
    w.clock.advance(2_000)
    await settle()
  }
  expect(w.sdk.children.length).toBe(0) // the pane's turn is 4 minutes long: nothing starts beside it
  w.x.host().exit(0) // the pane parks
  await w.x.tick()
  await w.x.tick()
  w.clock.advance(2_000)
  await settle()
  expect(w.sdk.children.length).toBe(1)
  expect((w.sdk.last().inputs[0] as { message: { content: string } }).message.content).toBe(WORKER_POINTER_TEXT)
  expect(sdkSwitchingUntil(w.x.home, 'trip')).toBeNull() // the SDK session started: the hold is gone
  expect(store.claim('m-3', 'worker:trip', Date.now())).toBe(true) // the SDK session reads it
  // timing-ok: negative window: the router looks again, finds the hold over and the message claimed
  clock.advance(2600)
  await settle()
  expect(got).toHaveLength(0)
  expect(store.claimedBy('m-3')).toBe('worker:trip')
  r.close()
})
