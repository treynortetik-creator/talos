// A card with `supersedes` goes out just as the Mac's database stops taking writes: the tool says the card is pending (an error
// would make the agent post it again), and the card it replaces is closed once the database can be written.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CardT } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { Bridge } from '../src/bridge.ts'
import type { Clock } from '../src/clock.ts'
import { loadEnv } from '../src/config.ts'
import { cardCreateFrame } from '../src/frames-out.ts'
import { pgidOf } from '../src/hub/server.ts'
import { nullLogger } from '../src/log.ts'
import { ACK_WAIT_MS, type LiveTransport } from '../src/transport.ts'
import { type Harness, startHarness, waitFor } from './helpers.ts'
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

async function withSession() {
  h = await startHarness({
    config: (c) => ({
      ...c,
      threads: [
        ...c.threads,
        { ...c.threads[0]!, id: 'trip', name: 'Trip', kind: 'fixed', order: 5, session: 'dedicated' },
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
  })
  other = worker
  worker.setEmit(async () => {})
  await worker.startWorker()
  return worker
}
const trip = { thread_id: 'trip' }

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
