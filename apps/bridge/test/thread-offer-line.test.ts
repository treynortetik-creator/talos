// The persistent line for parked messages (no automatic hand-over to Main, 12-15): while anything is parked for a thread, its entry in
// workers.status carries `waiting` { count, ids_hash, oldest_at }; the owner's `main_take` (a signed, durable thread.session.control) hands
// exactly that list to Main through the same take as the card's primary button, and is refused when the list changed. Real hub and
// bridge over the FakeRelay on a fake clock; workers.json is written by the test as the supervisor would. No real claude.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type CardT, CLAIM_DEADLINE_MS, type StatusWaitingT } from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import type { Notification } from '../src/notify.ts'
import type { ThreadRouter } from '../src/router/router.ts'
import { readInbound } from '../src/tools/read-inbound.ts'
import { eventually, type Harness, pastClaimDeadline, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(30_000))

const [A1, B1] = ['A1', 'B1'].map((s) => `m_01JBF3V7Q8K2M4N6P8R0S2T4${s}`) as [string, string]
const SESSION_A = '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41'

let h: Harness | undefined
let clock: ReturnType<typeof fakeClock>
afterEach(async () => {
  await h?.stop()
  h = undefined
})

function workers(state = 'live') {
  const home = (h as Harness).home
  mkdirSync(home, { recursive: true })
  writeFileSync(
    join(home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: {
        pid: 1,
        heartbeat_at: new Date(clock.now()).toISOString(),
        workers_supported: true,
        reads_control: true,
        subthreads_supported: true,
      },
      threads: {
        trip: {
          state,
          session_id: SESSION_A,
          tmux: 't-trip',
          pane_pid: 0,
          cwd: '/home/alex/trip',
          restarts: [],
          error: null,
        },
      },
    }),
  )
}

async function hub() {
  clock = fakeClock(new Date().toISOString())
  h = await startHarness({
    clock,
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
  await waitFor(() => existsSync(join((h as Harness).home, 'run', 'hub.sock')))
  workers()
  return h
}

const router = () => (h as Harness).bridge.router as ThreadRouter
const store = () => router().store
const ctx = () => (h as Harness).bridge.ctx
const owner = (id: string, text = 'Book it'): Notification => ({
  content: text,
  meta: { message_id: id, thread_id: 'trip', chat_id: 'trip', kind: 'text', trust: 'owner' } as never,
})
const settle = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0))
}
const pump = (check: () => void | Promise<void>, ms = 10_000) =>
  eventually(() => {
    clock.advance(50)
    return check()
  }, ms)
const idle = async () => {
  await router().offers.offersIdle()
  await settle()
}
const mainGot = (id: string) => (h as Harness).notes.filter((n) => n.meta.message_id === id)
const cards = (): CardT[] =>
  (h as Harness).relay.frames
    .filter((f) => f.direction === 'from_bridge' && f.frame.type === 'card.create' && f.frame.card.kind === 'config')
    .map((f) => (f.frame as { card: CardT }).card)
    .filter((c) => typeof (c.payload as { thread_offer?: unknown } | undefined)?.thread_offer === 'object')

/** The newest workers.status entry for the thread, after a tick (the bridge sends only a changed one). */
async function waiting(): Promise<StatusWaitingT | undefined> {
  ;(h as Harness).bridge.optionCTick()
  await idle()
  const sent = (h as Harness).relay.frames.filter(
    (f) => f.direction === 'from_bridge' && f.frame.type === 'workers.status',
  )
  const last = sent[sent.length - 1]?.frame as {
    status: { threads: Array<{ thread_id: string; waiting?: StatusWaitingT }> }
  }
  return last?.status.threads.find((x) => x.thread_id === 'trip')?.waiting
}

/** Parks one more owner message: routed, past the claim deadline, nobody read it. */
async function park(id: string, text = 'Book it') {
  await router().route(owner(id, text))
  await pastClaimDeadline(clock, CLAIM_DEADLINE_MS + 1_000, () => workers())
  await idle()
  expect(mainGot(id)).toHaveLength(0)
}

const results = (controlId: string) =>
  (h as Harness).relay.frames
    .filter((f) => f.direction === 'from_bridge' && f.frame.type === 'session.control.result')
    .map((f) => f.frame as unknown as { control_id: string; ok: boolean; text: string })
    .filter((r) => r.control_id === controlId)
const take = async (hash: string) => {
  const f = await (h as Harness).app.sendThreadSessionControl('trip', 'main_take', { ids_hash: hash })
  await pump(() => expect(results(f.control_id as string).length).toBeGreaterThan(0), 6_000)
  return f
}

describe('the waiting line in workers.status', () => {
  test('appears with the count, a hash and the oldest time while messages are parked, and goes when the session claims them', async () => {
    await hub()
    expect(await waiting()).toBeUndefined()
    await park(A1)
    const one = await waiting()
    expect(one).toMatchObject({ count: 1 })
    expect(Date.parse(one?.oldest_at ?? '')).toBeGreaterThan(0)
    await park(B1, 'And a hotel')
    const two = await waiting()
    expect(two?.count).toBe(2)
    expect(two?.ids_hash).not.toBe(one?.ids_hash) // another list, another hash
    expect(two?.oldest_at).toBe(one?.oldest_at)
    // the session comes back and reads them
    expect(readInbound(ctx(), 'trip').messages).toHaveLength(2)
    expect(await waiting()).toBeUndefined()
  })

  test('stays after Keep waiting, goes when Main took the message', async () => {
    await hub()
    await park(A1)
    const c = cards()[0] as CardT
    await (h as Harness).app.resolveCard(c, 'kill', c.payload_hash)
    await pump(async () => expect(store().offer(A1)?.kept_at).not.toBeNull(), 4_000)
    expect((await waiting())?.count).toBe(1) // kept is still parked
    await router().offers.take([A1])
    await idle()
    expect(await waiting()).toBeUndefined()
  })

  test('a thread that was switched off still shows it (its messages are parked, not lost)', async () => {
    await hub()
    await router().route(owner(A1))
    ctx().config.update((cf) => ({
      ...cf,
      threads: cf.threads.map((x) => (x.id === 'trip' ? { ...x, session: 'shared' as const } : x)),
    }))
    expect((await waiting())?.count).toBe(1)
  })
})

describe('main_take from the line', () => {
  test('with the hash the owner saw: Main gets it exactly once, the result says so, the pending card is superseded', async () => {
    await hub()
    await park(A1)
    const c = cards()[0] as CardT
    const w = await waiting()
    const f = await take(w?.ids_hash ?? '')
    expect(results(f.control_id as string)[0]).toMatchObject({ ok: true, text: 'Main is taking it.' })
    await pump(() => expect(mainGot(A1)).toHaveLength(1), 4_000)
    expect(mainGot(A1)[0]?.meta).toMatchObject({ routed: 'fallback' })
    await idle()
    expect(mainGot(A1)).toHaveLength(1)
    expect(store().claimedBy(A1)).toBe('main')
    expect(ctx().ledger.get(c.id)?.state).not.toBe('pending') // the card no longer offers what Main already has
    expect(await waiting()).toBeUndefined()
  })

  test('with a hash of an older list: refused in plain words, nothing handed over, still parked', async () => {
    await hub()
    await park(A1)
    const old = await waiting()
    await park(B1, 'And a hotel') // the list changed after the owner looked
    const f = await take(old?.ids_hash ?? '')
    const r = results(f.control_id as string)[0]
    expect(r?.ok).toBe(false)
    expect(r?.text).toBe('The list of waiting messages changed. Look at it again, then try again.')
    await idle()
    expect(mainGot(A1)).toHaveLength(0)
    expect(mainGot(B1)).toHaveLength(0)
    expect((await waiting())?.count).toBe(2)
  })

  test('a replayed control is answered from the stored result and hands nothing over again', async () => {
    await hub()
    await park(A1)
    const w = await waiting()
    const f = await take(w?.ids_hash ?? '')
    await pump(() => expect(mainGot(A1)).toHaveLength(1), 4_000)
    const first = results(f.control_id as string)[0]
    await park(B1, 'And a hotel') // a new list now: the replay must NOT take it on the old hash
    ;(h as Harness).relay.sendToBridge(f as never)
    await pump(() => expect(results(f.control_id as string).length).toBeGreaterThan(1), 6_000)
    // a replay is a new delivery (#717): same control_id and outcome, its own id and ts
    const { id: _i, ts: _t, ...again } = results(f.control_id as string)[1] as Record<string, unknown>
    const { id: _i0, ts: _t0, ...was } = first as Record<string, unknown>
    expect(again).toEqual(was)
    await idle()
    expect(mainGot(A1)).toHaveLength(1)
    expect(mainGot(B1)).toHaveLength(0)
  })

  test('the line and the card tapped together: Main gets each message once', async () => {
    await hub()
    await park(A1)
    const c = cards()[0] as CardT
    const w = await waiting()
    const f = await (h as Harness).app.sendThreadSessionControl('trip', 'main_take', { ids_hash: w?.ids_hash ?? '' })
    await (h as Harness).app.resolveCard(c, 'primary', c.payload_hash)
    await pump(() => expect(results(f.control_id as string).length).toBeGreaterThan(0), 6_000)
    await pump(() => expect(mainGot(A1)).toHaveLength(1), 6_000)
    await idle()
    expect(mainGot(A1)).toHaveLength(1)
    expect(results(f.control_id as string)[0]?.ok).toBe(true)
    expect(store().offer(A1)).toBeUndefined()
  })
})
