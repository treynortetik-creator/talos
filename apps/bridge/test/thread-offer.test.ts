import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  type CardT,
  CLAIM_DEADLINE_MS,
  cardNotice,
  createPhoneKeys,
  newUlid,
  noticeSubtitle,
  type StatusWaitingT,
  shownHash,
  signNativeAct,
  signNativeGrant,
} from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import type { Notification } from '../src/notify.ts'
import { ThreadRouter } from '../src/router/router.ts'
import { readInbound } from '../src/tools/read-inbound.ts'
import { readWake, workerDir } from '../src/worker/files.ts'
import {
  configCards,
  eventually,
  type Harness,
  pastClaimDeadline,
  pushCardResolvePastRelay,
  startHarness,
  waitFor,
} from './helpers.ts'

setDefaultTimeout(t(30_000))

const HOUR = 3_600_000
// message and card ids of the shape the wake file takes (a ULID after the prefix)
const id = (s: string) => `m_01JBF3V7Q8K2M4N6P8R0S2T4${s}`
const [A1, B1, D1, E1] = [id('A1'), id('B1'), id('D1'), id('E1')]
const F1 = id('F1')
const CARD2 = 'c_01JBF3V7Q8K2M4N6P8R0S2T4D2'
const SESSION_A = '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41'
const SESSION_B = '7a2d3b0f-5c4e-4d9f-8b82-3e6f9a1c4d52'

let h: Harness | undefined
let clock: ReturnType<typeof fakeClock>
// what the test wrote for the thread's session; `workers()` writes it again at the clock's time (a fresh heartbeat)
let cur: { state: string; over: Record<string, unknown> } = { state: 'live', over: {} }
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const thread = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: id === 'trip' ? 'Trip' : id,
  kind: 'fixed',
  order: 5,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
  ...extra,
})

/** A session that failed, as the supervisor writes it (the failure carries its time). */
const failed = () => ({ error: { code: 'folder_claimed', detail: 'busy', at: new Date(clock.now()).toISOString() } })

function workers(state = cur.state, over: Record<string, unknown> = cur.over) {
  cur = { state, over }
  const home = (h as Harness).home
  const entry: Record<string, unknown> = {
    state,
    session_id: SESSION_A,
    tmux: 't-trip',
    pane_pid: 0,
    cwd: '/home/alex/trip',
    restarts: [],
    error: state === 'failed' ? { code: 'crash_loop', message: 'it keeps stopping' } : null,
    ...over,
  }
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
      threads: { trip: entry },
    }),
  )
}

async function hub(o: { quiet?: boolean } = {}) {
  clock = fakeClock(new Date().toISOString())
  h = await startHarness({
    clock,
    ...(o.quiet ? { bridge: { pollMs: 2_000_000_000 } } : {}),
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      threads: [
        ...c.threads,
        thread('trip', {
          session: 'dedicated',
          session_opts: { cwd: '/home/alex/trip' },
        }),
      ],
      dedicated: { enabled: true },
    })) as never,
  })
  await waitFor(() => existsSync(join((h as Harness).home, 'run', 'hub.sock')))
  workers('live', {})
  return h
}

const router = () => (h as Harness).bridge.router as ThreadRouter
const store = () => router().store
const ctx = () => (h as Harness).bridge.ctx

const owner = (id: string, text = 'Book it', extra: Record<string, unknown> = {}): Notification => ({
  content: text,
  meta: { message_id: id, thread_id: 'trip', chat_id: 'trip', kind: 'text', trust: 'owner', ...extra } as never,
})

/** Lets what is in flight finish: a few turns of the real event loop (the bridge's clock is fake, its I/O is not). */
const settle = async () => {
  for (let i = 0; i < 6; i++) await new Promise<void>((done) => setImmediate(done))
}

/** `eventually`, moving the fake clock a little at each look: the inbound queue's settle window runs on the bridge's clock. */
const pump = (check: () => void | Promise<void>, ms = 10_000) =>
  eventually(() => {
    clock.advance(50)
    return check()
  }, ms)

const idle = async () => {
  await router().offers.offersIdle()
  await settle()
}

const pastDeadline = (ms = CLAIM_DEADLINE_MS + 1_000) => pastClaimDeadline(clock, ms, () => workers())

type OfferPayload = { thread: string; reason: string; ids: string[]; primary: string; other: string }
const offerOf = (c: CardT) => (c.payload as { thread_offer: OfferPayload }).thread_offer
const cards = (): CardT[] =>
  configCards<CardT>(h as Harness).filter(
    (c) => typeof (c.payload as { thread_offer?: unknown } | undefined)?.thread_offer === 'object',
  )
const update = (cardId: string, states: string[]) =>
  [...(h as Harness).relay.frames]
    .reverse()
    .find(
      (f) =>
        f.direction === 'from_bridge' &&
        f.frame.type === 'card.update' &&
        f.frame.card_id === cardId &&
        states.includes(f.frame.state),
    )?.frame as { state: string; reason?: string; result?: { ok: boolean; text: string } } | undefined
const ended = (cardId: string) => update(cardId, ['done', 'failed'])
const mainGot = (id: string) => (h as Harness).notes.filter((n) => n.meta.message_id === id)
const offerRows = () => ctx().store.db.query('SELECT message_id FROM route_offers').all()
const tap = (c: CardT, action: 'primary' | 'kill' = 'primary') =>
  (h as Harness).app.resolveCard(c, action, c.payload_hash)
const oneCard = async () => {
  await pump(() => expect(cards()).toHaveLength(1), 4_000)
  return cards()[0] as CardT
}

/** An owner message routed to the live session that never claims it, and the deadline passed: parked, one card. */
async function parkNext(id = A1, text = 'Book it') {
  await router().route(owner(id, text))
  await pastDeadline()
  await idle()
  expect(mainGot(id)).toHaveLength(0) // the deadline passed: Main was NOT given it
}
async function parked() {
  await parkNext(A1)
  return oneCard()
}

describe('the taps', () => {
  test('5b a tap after the session claimed the message: nothing goes to Main, the hand-over ends', async () => {
    await hub()
    const c = await parked()
    expect(readInbound(ctx(), 'trip').messages.map((m) => m.meta.message_id)).toEqual([A1])
    await tap(c)
    await pump(() => expect(ended(c.id)).toBeDefined(), 4_000)
    await idle()
    expect(mainGot(A1)).toHaveLength(0)
  })

  test('5e an Approve tapped on the notification (native.act) is refused for this card: it stays pending and Main gets nothing', async () => {
    await hub()
    const c = await parked()
    const keys = await createPhoneKeys()
    const dev = (h as Harness).app.device
    const grant = await signNativeGrant({
      deviceId: dev.deviceId,
      devicePrivateKey: dev.privateKey,
      encPub: keys.encPub,
      actPub: keys.actPub,
      nowMs: clock.now(),
    })
    const frame = await signNativeAct({
      deviceId: dev.deviceId,
      id: newUlid(),
      ts: new Date(clock.now()).toISOString(),
      grant,
      body: {
        a: 'approve',
        shown_v: '3',
        card_id: c.id,
        payload_hash: c.payload_hash,
        shown: shownHash(
          cardNotice(ctx().ledger.get(c.id)?.binding as never).text,
          noticeSubtitle('trip', ctx().config.config),
        ),
      },
      actPrivateKey: keys.act.privateKey,
    })
    // the relay's stamp is on the bridge's fake clock, so the tap is as old as the test says
    ;(h as Harness).relay.sendToBridge(
      { ...frame, relay: { seq: 1_000_000, received_at: new Date(clock.now()).toISOString() } },
      { durable: true },
    )
    await pump(
      () =>
        expect(
          (h as Harness).relay.frames.some(
            (f) =>
              f.direction === 'from_bridge' &&
              f.frame.type === 'error' &&
              (f.frame as { ref?: string; code?: string }).ref === frame.id &&
              (f.frame as { code?: string }).code === 'open_in_app',
          ),
        ).toBe(true),
      4_000,
    )
    expect(ctx().ledger.get(c.id)?.state).toBe('pending')
    expect(mainGot(A1)).toHaveLength(0)
    expect(store().claimedBy(A1)).toBeUndefined()
  })

  test('6 Keep waiting: the card ends, nothing goes to Main, the row stays unclaimed and a later session reads it', async () => {
    await hub()
    const c = await parked()
    await tap(c, 'kill')
    await pump(() => expect(ended(c.id)).toBeDefined(), 4_000)
    clock.advance(60_000)
    ;(h as Harness).bridge.optionCTick()
    await idle()
    expect(cards()).toHaveLength(1)
    expect(mainGot(A1)).toHaveLength(0)
    expect(readWake((h as Harness).home, 'trip')?.message_ids).toContain(A1)
    expect(readInbound(ctx(), 'trip').messages.map((m) => m.meta.message_id)).toEqual([A1])
    expect(store().claimedBy(A1)).toBe('worker:trip')
  })

  test('8 a second message parks: a NEW card lists both and the first card is superseded and refused; one tap hands both over, in order', async () => {
    await hub()
    const first = await parked()
    clock.advance(1_000)
    await router().route(owner(B1, 'Second thing'))
    await pastDeadline()
    await pump(() => expect(cards()).toHaveLength(2), 4_000)
    const second = cards()[1] as CardT
    expect(offerOf(second).ids).toEqual([A1, B1])
    // the expired update leaves the bridge a beat after the second card does; wait for it instead of reading once
    await pump(
      () => expect(update(first.id, ['expired'])).toMatchObject({ state: 'expired', reason: 'superseded' }),
      4_000,
    )
    // the old card cannot be answered any more: the ledger refuses it and nothing is handed over
    await pushCardResolvePastRelay(h as Harness, first, first.payload_hash)
    await idle()
    expect(mainGot(A1)).toHaveLength(0)
    expect(store().claimedBy(A1)).toBeUndefined()
    await tap(second)
    await pump(
      () => expect((h as Harness).notes.filter((n) => [A1, B1].includes(n.meta.message_id ?? ''))).toHaveLength(2),
      4_000,
    )
    await router().offers.onResolved(ctx().ledger.get(second.id) as never, 'primary', 'card.resolve')
    await idle()
    expect(
      (h as Harness).notes.filter((n) => [A1, B1].includes(n.meta.message_id ?? '')).map((n) => n.meta.message_id),
    ).toEqual([A1, B1])
  })
})
test('11c the owner tapped Have Main take it (the ledger says so) but the bridge stopped before anything was stamped: the next start completes it', async () => {
  await hub({ quiet: true })
  const c = await parked()
  router().close()
  // the decision is in the ledger, as inbound-cards leaves it, and the handler never ran
  const moved = ctx().ledger.resolve(
    {
      card_id: c.id,
      action: 'primary',
      payload_hash: c.payload_hash,
      ts: new Date(clock.now()).toISOString(),
    } as never,
    clock.now(),
  )
  expect(moved.ok).toBe(true)
  const after: Notification[] = []
  const b = new ThreadRouter(ctx(), async (n) => void after.push(n), { store: store() })
  b.resume()
  await pump(() => expect(after.filter((n) => n.meta.message_id === A1)).toHaveLength(1), 4_000)
  b.close()
})
describe('a parked message is kept', () => {
  test('the store never prunes a route that still waits (parked or not), however old; an old one that is finished is pruned', async () => {
    await hub()
    const old = clock.now() - 9 * 24 * HOUR
    for (const id of [D1, E1, F1])
      store().addRoute({
        message_id: id,
        thread_id: 'trip',
        notification: owner(id),
        woke_at: old,
        deadline_at: old,
        cold: false,
      })
    ctx()
      .store.db.query(
        "INSERT INTO route_offers(message_id, thread_id, reason, offered_at) VALUES (?, 'trip', 'deadline', ?)",
      )
      .run(D1, old)
    store().claim(E1, 'worker:trip', old)
    store().settleClaims([E1], old)
    store().prune(clock.now())
    expect(store().route(D1)).toBeDefined()
    expect(store().route(F1)).toBeDefined() // nobody took it yet: its deadline was still running when the Mac went off
    expect(store().route(E1)).toBeUndefined()
  })
})

describe('the card is made again when it could not be sent', () => {
  test('a card that failed to send is made on the next look, and only one reaches the owner', async () => {
    await hub({ quiet: true })
    const transport = ctx().transport
    const real = transport.sendDurable.bind(transport)
    let fail = true
    transport.sendDurable = async (f: Parameters<typeof real>[0]) => {
      if (fail && f.type === 'card.create') {
        fail = false
        throw new Error('relay down')
      }
      return real(f)
    }
    await router().route(owner(A1))
    await pastDeadline()
    await idle()
    expect(cards()).toHaveLength(0)
    expect(mainGot(A1)).toHaveLength(0)
    ;(h as Harness).bridge.optionCTick()
    const c = await oneCard()
    await idle()
    expect(cards()).toHaveLength(1)
    expect(offerOf(c).ids).toEqual([A1])
    expect(mainGot(A1)).toHaveLength(0)
  })
})
describe('a card tap parked for a day', () => {
  test('an expired tap cannot run after the session comes back', async () => {
    await hub()
    workers('failed', failed())
    store().setCardRaiser(CARD2, 'trip', clock.now())
    await router().route({
      content: 'Card c_old "Send" → PRIMARY (Send).',
      meta: {
        message_id: CARD2,
        thread_id: 'trip',
        chat_id: 'trip',
        kind: 'card_action',
        trust: 'owner',
        card_id: CARD2,
      } as never,
    })
    await oneCard()
    clock.jump(24 * HOUR + 1_000) // a machine that slept a day: every timer already due fires once, late
    workers('live', {})
    ;(h as Harness).bridge.optionCTick()
    await idle()
    expect(mainGot(CARD2)).toHaveLength(0)
    expect(readInbound(ctx(), 'trip').messages).toHaveLength(0) // never delivered to the worker after that
    expect(offerRows()).toHaveLength(0)
  })
})

describe('Drop it', () => {
  test('claims the row as settled: Main never gets it, the session never reads it, the offer closes', async () => {
    await hub()
    await router().route(owner(A1))
    switchOff()
    ;(h as Harness).bridge.optionCTick()
    const c = await oneCard()
    await tap(c, 'kill')
    await pump(() => expect(ended(c.id)).toBeDefined(), 4_000)
    await idle()
    expect(mainGot(A1)).toHaveLength(0)
    expect(store().claimedBy(A1)).toBeDefined()
    expect(store().unclaimed('trip')).toHaveLength(0)
    expect(offerRows()).toHaveLength(0)
  })
})
describe('an attachment that could not be given to the session', () => {
  test('the row is held back from read_inbound; the next recovery places the file and the session reads it', async () => {
    await hub({ quiet: true })
    const media = join((h as Harness).home, 'media')
    mkdirSync(media, { recursive: true })
    const file = join(media, 'md_one.png')
    const n = owner(F1, 'See the photo', { kind: 'file', file_path: file })
    await router().route(n)
    await oneCard()
    await idle()
    expect(mainGot(F1)).toHaveLength(0)
    expect(readInbound(ctx(), 'trip').messages).toHaveLength(0) // held back
    expect(store().claimedBy(F1)).toBeUndefined()
    writeFileSync(file, 'x')
    clock.advance(5_000)
    workers('live', { session_id: SESSION_B, started_at: new Date(clock.now()).toISOString() })
    ;(h as Harness).bridge.optionCTick()
    await idle()
    const read = readInbound(ctx(), 'trip').messages
    expect(read.map((m) => m.meta.message_id)).toEqual([F1])
    expect(String(read[0]?.meta.file_path)).not.toBe(file) // the copy in the thread's inbox
  })
})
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

describe('main_take from the line', () => {
  test('a stale list cannot hand over new messages', async () => {
    await hub()
    await parkNext(A1)
    const old = router().offers.waitingLists().get('trip')
    await parkNext(B1, 'And a hotel') // the list changed after the owner looked
    const f = await take(old?.ids_hash ?? '')
    const r = results(f.control_id as string)[0]
    expect(r?.ok).toBe(false)
    await idle()
    expect(mainGot(A1)).toHaveLength(0)
    expect(mainGot(B1)).toHaveLength(0)
    expect(router().offers.waitingLists().get('trip')?.count).toBe(2)
  })
})
const switchOff = () =>
  ctx().config.update((cf) => ({
    ...cf,
    threads: cf.threads.map((x) => (x.id === 'trip' ? { ...x, session: 'shared' as const } : x)),
  }))

describe('an expired offer', () => {
  test('a switched-off session gets a replacement offer', async () => {
    await hub()
    await router().route(owner(A1))
    switchOff()
    ;(h as Harness).bridge.optionCTick()
    await oneCard()
    clock.jump(24 * HOUR + 1_000)
    workers()
    ;(h as Harness).bridge.optionCTick()
    await pump(() => expect(cards()).toHaveLength(2), 6_000)
    const second = cards()[1] as CardT
    expect((second.payload as { thread_offer: { ids: string[] } }).thread_offer.ids).toEqual([A1])
    expect(mainGot(A1)).toHaveLength(0)
  })
})

test('a failed hand-over is retried once Main is back', async () => {
  const x = await hub({ quiet: true })
  const c = await parked()
  x.bridge.setEmit(async () => {
    throw new Error('main did not answer')
  })
  await tap(c)
  await pump(() => expect(ended(c.id)?.state).toBe('failed'))
  x.bridge.setEmit(async (n) => void x.notes.push(n))
  for (let i = 0; i < 3; i++) {
    clock.advance(6000)
    x.bridge.optionCTick()
    await idle()
  }
  expect(mainGot(A1)).toHaveLength(1)
  expect(store().hasMainHandover(A1)).toBe(false)
})
test('the row insert throws and Main throws: after the restart Main gets it once', async () => {
  const x = await hub({ quiet: true })
  await parked()
  const st = store()
  const real = st.beginMainHandover.bind(st)
  let calls = 0
  st.beginMainHandover = (id: string, now: number) => {
    if (calls++ === 0) throw new Error('disk is busy')
    real(id, now)
  }

  x.bridge.setEmit(async () => {
    throw new Error('main did not answer')
  })
  const w = router().offers.waitingLists().get('trip') as StatusWaitingT
  const result = router().offers.takeFromLine('trip', w.ids_hash)
  expect(result.ok).toBe(true)
  await result.done
  expect(st.claimedBy(A1)).toBe('main')
  expect(st.hasMainHandover(A1)).toBe(false)
  expect(st.offer(A1)).toBeDefined()
  router().close()
  const got: Notification[] = []
  const b = new ThreadRouter(ctx(), async (n) => void got.push(n), { store: store() })
  b.resume()
  await pump(() => expect(got.filter((n) => n.meta.message_id === A1)).toHaveLength(1), 6_000)
  b.resume()
  await settle()
  expect(got).toHaveLength(1)
  expect(mainGot(A1)).toHaveLength(0)
  expect(st.hasMainHandover(A1)).toBe(false)
  expect(st.offer(A1)).toBeUndefined()
  b.close()
})

const RECORD = '3f2a9c1e-7b5d-4e8f-a1c2-9d0e4b6f8a13'
test('a Retry copy wakes the session, and a later message is not held up by it', async () => {
  const x = await hub()
  workers('parked')
  await router().route(owner(`${A1}~retry~${RECORD}`))
  expect(readWake(x.home, 'trip')?.message_ids).toEqual([A1])
  rmSync(join(workerDir(x.home, 'trip'), 'wake'), { force: true })
  await router().route(owner(B1, 'Second'))
  expect(readWake(x.home, 'trip')?.message_ids).toEqual([A1, B1])
})
