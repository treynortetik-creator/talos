// A card with `supersedes` goes out just as the Mac's database stops taking writes: the tool says the card is pending (an error
// would make the agent post it again), and the card it replaces is closed once the database can be written.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CardT } from '@talos-app/protocol'
import { type FakeRelayOptions, t } from '@talos-app/testkit'
import { Bridge } from '../src/bridge.ts'
import type { Clock } from '../src/clock.ts'
import { loadEnv } from '../src/config.ts'
import { cardCreateFrame } from '../src/frames-out.ts'
import { pgidOf } from '../src/hub/server.ts'
import { nullLogger } from '../src/log.ts'
import { ACK_WAIT_MS, type LiveTransport } from '../src/transport.ts'
import { type Harness, sleep, startHarness, waitFor } from './helpers.ts'
import { draft, startSched } from './schedules/harness.ts'

setDefaultTimeout(t(60_000))
let h: Harness
let other: Bridge | undefined
afterEach(async () => {
  await other?.stop()
  other = undefined
  await h?.stop()
})

type Ctx = Bridge['ctx']
const live = (b: Bridge = h.bridge) => b.ctx.transport as LiveTransport
const readOnly = (ctx: Ctx, on: boolean) => ctx.store.db.exec(`PRAGMA query_only=${on ? 'ON' : 'OFF'}`)
const state = (id: string, b: Bridge = h.bridge) => b.ctx.ledger.get(id)?.state
const markers = (b: Bridge = h.bridge) => b.ctx.store.kvKeys('card_closing:')
const updates = (id: string) =>
  h.relay.frames.filter(
    (r) => r.direction === 'from_bridge' && r.frame?.type === 'card.update' && JSON.stringify(r.frame).includes(id),
  ).length

/** The real clock, with the eight seconds a card waits for the relay's ack cut short. */
const quickAck: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms === ACK_WAIT_MS ? 60 : ms),
  clearTimeout: (x) => clearTimeout(x as ReturnType<typeof setTimeout>),
}

const post = (over: Record<string, unknown> = {}, b: Bridge = h.bridge) =>
  b.callTool('card', {
    thread_id: 'general',
    kind: 'generic',
    title: 'Send the update',
    primary_label: 'Send',
    kill_label: 'Kill draft',
    risk: 'low',
    origin: 'chat',
    ...over,
  })
const idOf = (res: Awaited<ReturnType<typeof post>>) => {
  expect(res.isError, res.content[0]?.text).toBeFalsy()
  return /card (c_[0-9A-Z]{26}) pending/.exec(res.content[0]?.text ?? '')?.[1] as string
}

/** The store stops taking writes right after it took the relay's ack of the next card. */
function stopAfterCard() {
  const onAck = live().onAck.bind(live())
  live().onAck = (ref, seq) => {
    const card = h.bridge.ctx.store.outboxGet(ref)?.type === 'card.create'
    const took = onAck(ref, seq)
    if (card) readOnly(h.bridge.ctx, true)
    return took
  }
  return () => {
    live().onAck = onAck
    readOnly(h.bridge.ctx, false)
  }
}

test('the accepted card is not a tool error, and the old one is closed and the app told once the store recovers', async () => {
  h = await startHarness()
  const old = idOf(await post())
  const recover = stopAfterCard()
  const next = idOf(await post({ supersedes: old }))
  expect(state(old)).toBe('pending')
  h.bridge.expiry.sync()
  await sleep(50)
  expect(state(old)).toBe('pending')
  recover()
  h.bridge.expiry.sync()
  expect(state(old)).toBe('superseded')
  expect(state(next)).toBe('pending')
  await waitFor(() => updates(old) > 0, 3000, 'the app to hear of it')
  h.bridge.expiry.sync()
  await sleep(50)
  expect(updates(old)).toBe(1)
  expect(updates(next)).toBe(0)
  expect(markers()).toEqual([])
})

test('a queued replacement the relay refuses after the store recovers leaves the old card to the owner', async () => {
  let refuse = false
  h = await startHarness({
    clock: quickAck,
    relay: {
      rejectBridgeFrame: (f) => {
        if (!refuse || f.type !== 'card.create') return undefined
        h.bridge.ctx.store.db.exec('PRAGMA query_only=ON')
        return { code: 'bad_frame', message: 'no' }
      },
    },
  })
  ;(live() as unknown as { http: { post: () => Promise<never> } }).http.post = () => Promise.reject(new Error('down'))
  const old = idOf(await post())
  refuse = true
  const next = idOf(await post({ supersedes: old }))
  const exec = h.bridge.ctx.store.db.exec.bind(h.bridge.ctx.store.db)
  exec('PRAGMA query_only=OFF')
  h.bridge.ctx.store.db.exec = ((sql: string) => (sql.includes('query_only') ? undefined : exec(sql))) as typeof exec
  h.bridge.expiry.sync()
  live().flushOutbox()
  await waitFor(() => state(next) === 'expired', 3000, 'the refused card to be retired')
  h.bridge.expiry.sync()
  expect(state(old)).toBe('pending')
  expect(updates(old)).toBe(0)
  expect(markers()).toEqual([])
})

test('a restart before the store recovered still closes the old card', async () => {
  h = await startHarness()
  const old = idOf(await post())
  stopAfterCard()
  idOf(await post({ supersedes: old }))
  const { env } = h.bridge.ctx
  await h.bridge.stop()
  other = await Bridge.create({ env, logger: nullLogger, inbound: { settleMs: 10 } })
  expect(state(old, other)).toBe('pending')
  other.expiry.sync()
  expect(state(old, other)).toBe('superseded')
  other.start()
  await waitFor(() => updates(old) > 0, 5000, 'the app to hear of it')
  expect(markers(other)).toEqual([])
})

test('a tap on the old card after the store recovers, before the next poll, does not approve it', async () => {
  h = await startHarness()
  const old = idOf(await post())
  const { card } = await h.relay.expectFrame('card.create', (f) => f.card.id === old, { direction: 'from_bridge' })
  const recover = stopAfterCard()
  const next = idOf(await post({ supersedes: old }))
  recover()
  await h.app.resolveCard(card as CardT, 'primary', card.payload_hash)
  await waitFor(() => state(old) !== 'pending', 3000, 'the tap to be judged')
  expect(state(old)).toBe('superseded')
  expect(state(next)).toBe('pending')
  expect(h.notes.filter((n) => n.meta.card_action === 'primary')).toHaveLength(0)
})

/** The live bridge and a thread session (`trip`) beside it, on the same database. `retryMs`: the wait of the session's own retry. */
async function withSession(relay?: FakeRelayOptions, retryMs = 10_000): Promise<Bridge> {
  h = await startHarness({
    ...(relay ? { relay } : {}),
    config: (c) => ({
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
        } as (typeof c.threads)[number],
      ],
      dedicated: { enabled: true } as never,
    }),
  })
  const nonce = 'test-nonce-0123456789abcdef'
  mkdirSync(join(h.home, 'workers', 'trip'), { recursive: true })
  writeFileSync(join(h.home, 'workers', 'trip', 'nonce'), nonce)
  writeFileSync(
    join(h.home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: {
        pid: 1,
        heartbeat_at: new Date().toISOString(),
        workers_supported: true,
        reads_control: true,
      },
      threads: {
        trip: {
          state: 'live',
          session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
          tmux: 't-trip',
          pane_pid: pgidOf(process.pid),
          cwd: h.home,
          error: null,
        },
      },
    }),
  )
  const worker = await Bridge.create({
    env: loadEnv({
      TALOS_APP_HOME: h.home,
      TALOS_APP_RELAY_URL: h.relay.httpUrl,
      TALOS_APP_WORKER_THREAD: 'trip',
      TALOS_APP_WORKER_NONCE: nonce,
    }),
    logger: nullLogger,
    clock: {
      now: () => Date.now(),
      setTimeout: (fn, ms) => setTimeout(fn, ms === 10_000 ? retryMs : ms),
      clearTimeout: (x) => clearTimeout(x as ReturnType<typeof setTimeout>),
    },
  })
  other = worker
  worker.setEmit(async () => {})
  await worker.startWorker()
  return worker
}
const trip = { thread_id: 'trip' }

test('a thread session, which has no poll, closes the old card by itself', async () => {
  const worker = await withSession(undefined, 100)
  const old = idOf(await post({ thread_id: 'trip' }, worker))
  const recover = stopAllAfterCard(worker)
  const next = idOf(await post({ ...trip, supersedes: old }, worker))
  await sleep(50)
  expect(state(old)).toBe('pending')
  recover() // and the live bridge has not polled yet
  await waitFor(() => state(old) === 'superseded', 3000, 'the old card to be closed')
  expect(state(next)).toBe('pending')
  await waitFor(() => updates(old) > 0, 3000, 'the app to hear of it')
  h.bridge.expiry.sync()
  await sleep(50)
  expect(updates(old)).toBe(1)
  expect(markers()).toEqual([])
})

/** The disk fills right after the relay took the next card: no connection to the database can write, the session's included. */
function stopAllAfterCard(worker: Bridge) {
  const recover = stopAfterCard()
  const onAck = live().onAck
  live().onAck = (ref, seq) => {
    const card = h.bridge.ctx.store.outboxGet(ref)?.type === 'card.create'
    const took = onAck(ref, seq)
    if (card) readOnly(worker.ctx, true)
    return took
  }
  return () => {
    recover()
    if (!worker.ctx.closing) readOnly(worker.ctx, false)
  }
}

test("a tap on a thread session's old card before the session's own retry does not approve it", async () => {
  const worker = await withSession()
  const old = idOf(await post(trip, worker))
  const { card } = await h.relay.expectFrame('card.create', (f) => f.card.id === old, { direction: 'from_bridge' })
  const recover = stopAllAfterCard(worker)
  const next = idOf(await post({ ...trip, supersedes: old }, worker))
  recover()
  await h.app.resolveCard(card as CardT, 'primary', card.payload_hash)
  await waitFor(() => state(old) !== 'pending', 3000, 'the tap to be judged')
  expect(state(old)).toBe('superseded')
  expect(state(next)).toBe('pending')
})

test('the live bridge closes only a card the thread session itself may replace', async () => {
  const worker = await withSession()
  const theirs = idOf(await post()) // in general
  const mine = idOf(await post(trip, worker))
  const old = h.bridge.ctx.ledger.get(mine)
  const { card } = await h.relay.expectFrame('card.create', (f) => f.card.id === mine, { direction: 'from_bridge' })
  expect(old?.state).toBe('pending')
  await worker.ctx.transport.sendDurable(cardCreateFrame(Date.now(), { ...(card as CardT), supersedes: theirs }))
  h.bridge.expiry.sync()
  expect(state(theirs)).toBe('pending')
  expect(updates(theirs)).toBe(0)
  expect(markers()).toEqual([])
})

/** A replacement that is still queued when the store is back, and that the relay refuses when it is sent again. */
async function queuedThenRefused() {
  let refuse = false
  h = await startHarness({
    clock: quickAck,
    relay: {
      rejectBridgeFrame: (f) => {
        if (!refuse || f.type !== 'card.create') return undefined
        if (first) readOnly(h.bridge.ctx, true)
        first = false
        return { code: 'bad_frame', message: 'no' }
      },
    },
  })
  let first = true
  ;(live() as unknown as { http: { post: () => Promise<never> } }).http.post = () => Promise.reject(new Error('down'))
  const old = idOf(await post())
  refuse = true
  const next = idOf(await post({ supersedes: old }))
  readOnly(h.bridge.ctx, false)
  h.bridge.expiry.sync()
  expect(markers()).toHaveLength(1)
  // the store stops again once the refused row is out of the queue, before the card can be retired
  const del = h.bridge.ctx.store.outboxDelete.bind(h.bridge.ctx.store)
  let gone = false
  h.bridge.ctx.store.outboxDelete = (id) => {
    del(id)
    readOnly(h.bridge.ctx, true)
    gone = true
  }
  live().flushOutbox()
  await waitFor(() => gone, 3000, 'the refusal')
  await sleep(50)
  h.bridge.ctx.store.outboxDelete = del
  expect([state(old), state(next)]).toEqual(['pending', 'pending'])
  return { old, next }
}

test('a refused replacement whose card cannot be retired yet does not close the old card', async () => {
  const { old, next } = await queuedThenRefused()
  h.bridge.expiry.sync() // still stuck
  readOnly(h.bridge.ctx, false)
  h.bridge.expiry.sync()
  h.bridge.expiry.sync()
  await sleep(50)
  expect([state(old), state(next)]).toEqual(['pending', 'expired'])
  expect(updates(old)).toBe(0)
  expect(h.bridge.ctx.store.getMessage(`m_${next.slice(2)}`)).toBeUndefined() // the owner never saw it
  expect(h.bridge.ctx.store.getMessage(`m_${old.slice(2)}`)).toBeDefined()
})

/** An always-allowed schedule change that replaces a waiting card. */
async function passedSchedule(fault: () => void) {
  h = await startSched({
    jobs: [draft()],
    config: ((c: object) => ({ ...c, always_allow: [{ kind: 'schedule', destination: null }] })) as never,
  })
  const update = (set: Record<string, unknown>) =>
    h.bridge.callTool('schedule_propose', {
      op: 'update',
      id: 'daily-digest',
      thread_id: 'general',
      reason: 'The owner asked.',
      ...set,
    })
  const old = idOf(await update({ prompt: 'Something else.\n' }))
  fault()
  return { old, res: await update({ name: 'Morning Digest', supersedes: old }) }
}

test('an always-allowed schedule change: a store that stops before the old card is closed approves nothing', async () => {
  const { old, res } = await passedSchedule(() => {
    h.bridge.ctx.ledger.supersede = () => {
      throw new Error('attempt to write a readonly database')
    }
  })
  expect(res.isError).toBe(true)
  expect(state(old)).toBe('pending')
  expect(h.bridge.ctx.ledger.list().filter((r) => r.state === 'resolved' || r.state === 'done')).toEqual([])
})
