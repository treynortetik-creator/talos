// No automatic hand-over to Main (owner, 12-15): an owner message (or an owner's card tap) that a thread's own session did not take is
// PARKED and OFFERED: one card in the thread, "Have Main take it" and "Keep waiting" (or "Drop it"), and nothing reaches Main until the
// owner taps. Real hub and bridge over the FakeRelay on a fake clock; workers.json is written by the test as the supervisor would. No real
// claude. The words are written out here on purpose: a test that imported them would pass when a sentence was changed by mistake.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  type CardT,
  CLAIM_DEADLINE_MS,
  cardNotice,
  createPhoneKeys,
  newUlid,
  noticeSubtitle,
  shownHash,
  signNativeAct,
  signNativeGrant,
} from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import type { Notification } from '../src/notify.ts'
import { ThreadRouter } from '../src/router/router.ts'
import { title } from '../src/router/thread-offer-words.ts'
import { BridgeStopping } from '../src/stopping.ts'
import { readInbound } from '../src/tools/read-inbound.ts'
import { readWake } from '../src/worker/files.ts'
import { WorkerStore } from '../src/worker/store.ts'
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
const [A1, B1, C1, D1, E1, F1, P1, SRUN, FTASK, WONE] = [
  'A1',
  'B1',
  'C1',
  'D1',
  'E1',
  'F1',
  'P1',
  'S1',
  'T1',
  'W1',
].map((s) => `m_01JBF3V7Q8K2M4N6P8R0S2T4${s}`) as [
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
]
const [CARD1, CARD2] = ['c_01JBF3V7Q8K2M4N6P8R0S2T4D1', 'c_01JBF3V7Q8K2M4N6P8R0S2T4D2']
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

/** A hub with a dedicated thread `trip` and a sub-thread `packing` under it (led by trip). `quiet`: no poll of its own (a test that plays a restart ticks by hand). */
async function hub(o: { quiet?: boolean } = {}) {
  clock = fakeClock(new Date().toISOString())
  h = await startHarness({
    clock,
    ...(o.quiet ? { bridge: { pollMs: 2_000_000_000 } } : {}),
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      threads: [
        ...c.threads,
        thread('trip', { session: 'dedicated', session_opts: { cwd: '/home/alex/trip' } }),
        thread('packing', { parent_id: 'trip' }),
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
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0))
}

/** The router's own look at its offers, when it has one (the unchanged code has none, and the test then fails on what it asserts). */
/** `eventually`, moving the fake clock a little at each look: the inbound queue's settle window runs on the bridge's clock. */
const pump = (check: () => void | Promise<void>, ms = 10_000) =>
  eventually(() => {
    clock.advance(50)
    return check()
  }, ms)

const idle = async () => {
  await (router() as unknown as { offersIdle?: () => Promise<void> }).offersIdle?.()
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
const systemRows = (thread = 'trip') =>
  ctx()
    .store.page({ thread_id: thread, limit: 50 })
    .messages.filter((m) => m.author === 'system')
    .map((m) => m.text ?? '')
const offerRows = (): Array<Record<string, unknown>> => {
  try {
    return ctx().store.db.query('SELECT * FROM route_offers ORDER BY offered_at, rowid').all() as never
  } catch {
    return []
  }
}
const tap = (c: CardT, action: 'primary' | 'kill' = 'primary') =>
  (h as Harness).app.resolveCard(c, action, c.payload_hash)
const oneCard = async () => {
  await pump(() => expect(cards()).toHaveLength(1), 4_000)
  return cards()[0] as CardT
}

/** An owner message routed to the live session that never claims it, and the deadline passed: parked, one card. */
async function parked(id = A1, text = 'Book it') {
  await router().route(owner(id, text))
  await pastDeadline()
  await idle()
  expect(mainGot(id)).toHaveLength(0) // the deadline passed: Main was NOT given it
  return oneCard()
}

// ---- 1-3: the three routes that used to end at Main --------------------------------------------------------------------------

describe('the first sentence of the card', () => {
  test('a long thread name is shortened, never the reason, and the whole fits in 120 characters', () => {
    const name = 'Holiday planning with the whole family 2'
    for (const [reason, words] of [
      ['files', "your attachment couldn't be given to it"],
      ['switched_off', 'this thread is switched off'],
      ['deadline', "it didn't pick up your message in time"],
    ] as const)
      for (const tapped of [false, true]) {
        const s = title(name, reason, tapped)
        expect(s.length).toBeLessThanOrEqual(120)
        expect(s).toContain(`(${words})`)
        expect(s).toContain('Holiday')
      }
    expect(title('Trip', 'deadline', false)).toContain("hasn't reached Trip yet")
  })
})

describe('a message the thread did not take is parked and offered, never given to Main', () => {
  test('1 deadline: no hand-over; one card with both buttons; the route row stays unclaimed', async () => {
    await hub()
    await router().route(owner(A1))
    await pastDeadline()
    await idle()
    expect(mainGot(A1)).toHaveLength(0)
    const c = await oneCard()
    expect(store().claimedBy(A1)).toBeUndefined()
    expect(store().route(A1)).toBeDefined()
    expect(c.title).toStartWith("Your message hasn't reached Trip yet. It stays queued")
    expect(`${c.title} ${c.body}`).toContain("it didn't pick up your message in time")
    expect(c.primary_label).toBe('Have Main take it')
    expect(c.kill_label).toBe('Keep waiting')
    expect(c.fields.map((f) => f.value)).toEqual(['Book it'])
    expect(c.origin).toBe('background')
    expect(offerOf(c).ids).toEqual([A1])
    expect(offerRows()).toHaveLength(1)
  })

  test('2 the session failed while it waited: same card, with the failure in plain words', async () => {
    await hub()
    await router().route(owner(A1))
    workers('failed', failed())
    ctx().config.refresh()
    ;(h as Harness).bridge.optionCTick()
    const c = await oneCard()
    await idle()
    expect(`${c.title} ${c.body}`).toContain('another session is working in its folder')
    expect(mainGot(A1)).toHaveLength(0)
    expect(store().claimedBy(A1)).toBeUndefined()
    expect(c.kill_label).toBe('Keep waiting')
  })

  test('2b a message that arrives while the session is already failed is stored, parked and offered (not sent to Main)', async () => {
    await hub()
    workers('failed', failed())
    await router().route(owner(A1))
    const c = await oneCard()
    expect(mainGot(A1)).toHaveLength(0)
    expect(store().route(A1)).toBeDefined()
    expect(store().claimedBy(A1)).toBeUndefined()
    expect(`${c.title} ${c.body}`).toContain('another session is working in its folder')
    expect(offerOf(c).ids).toEqual([A1])
  })

  test('3 the thread was switched off: the card says so, and offers Have Main take it and Drop it (waiting can never work)', async () => {
    await hub()
    await router().route(owner(A1))
    ctx().config.update((cf) => ({
      ...cf,
      threads: cf.threads.map((x) => (x.id === 'trip' ? { ...x, session: 'shared' as const } : x)),
    }))
    ;(h as Harness).bridge.optionCTick()
    const c = await oneCard()
    await idle()
    expect(mainGot(A1)).toHaveLength(0)
    expect(store().claimedBy(A1)).toBeUndefined()
    expect(`${c.title} ${c.body}`).toContain('this thread is switched off')
    expect(c.primary_label).toBe('Have Main take it')
    expect(c.kill_label).toBe('Drop it')
  })

  test('3b the thread was switched back on: the offer is no longer "switched off", so no daily re-offer', async () => {
    await hub({ quiet: true })
    await router().route(owner(A1))
    const mode = (session: 'shared' | 'dedicated') =>
      ctx().config.update((cf) => ({
        ...cf,
        threads: cf.threads.map((x) => (x.id === 'trip' ? { ...x, session } : x)),
      }))
    mode('shared')
    ;(h as Harness).bridge.optionCTick()
    await oneCard()
    await idle()
    expect(store().offer(A1)?.reason).toBe('switched_off')
    mode('dedicated')
    ;(h as Harness).bridge.optionCTick()
    await idle()
    clock.advance(24 * HOUR + 60_000)
    ;(h as Harness).bridge.optionCTick()
    await idle()
    expect(store().offer(A1)?.reason).not.toBe('switched_off')
    const shown = cards()
    const last = shown[shown.length - 1] as CardT
    expect(last.kill_label).toBe('Keep waiting')
    expect(`${last.title} ${last.body}`).not.toContain('switched off')
    clock.advance(24 * HOUR + 60_000)
    ;(h as Harness).bridge.optionCTick()
    await idle()
    expect(cards()).toHaveLength(shown.length)
  })

  test('3c the sub-thread was archived while its message waited: the lead is still dedicated, but waiting still cannot work, so the reason stays', async () => {
    await hub({ quiet: true })
    workers('parked', {})
    await router().route(owner(P1, 'Pack the bags', { thread_id: 'packing', chat_id: 'packing' }))
    ctx().config.update((cf) => ({
      ...cf,
      threads: cf.threads.map((x) => (x.id === 'packing' ? { ...x, archived: true } : x)),
    }))
    ;(h as Harness).bridge.optionCTick()
    const c = await oneCard()
    await idle()
    expect(`${c.title} ${c.body}`).toContain('this thread is switched off')
    for (let i = 0; i < 4; i++) {
      clock.advance(5_000)
      workers('parked', {})
      ;(h as Harness).bridge.optionCTick()
      await idle()
    }
    expect(store().offer(P1)?.reason).toBe('switched_off')
    const shown = cards()
    expect(shown[shown.length - 1]?.kill_label).toBe('Drop it')
    expect(`${shown[shown.length - 1]?.title}`).toContain('switched off')
  })

  test('3d a message parked for its files and then switched off comes back as "files", not "deadline", after switch-on', async () => {
    await hub({ quiet: true })
    const media = join((h as Harness).home, 'media')
    mkdirSync(media, { recursive: true })
    await router().route(owner(F1, 'See the photo', { kind: 'file', file_path: join(media, 'md_gone.png') }))
    await oneCard()
    await idle()
    expect(store().offer(F1)?.reason).toBe('files')
    expect(cards()[0]?.title).toBe("Your message can't reach Trip (your attachment couldn't be given to it).") // waiting cannot work
    const mode = (session: 'shared' | 'dedicated') =>
      ctx().config.update((cf) => ({
        ...cf,
        threads: cf.threads.map((x) => (x.id === 'trip' ? { ...x, session } : x)),
      }))
    mode('shared')
    ;(h as Harness).bridge.optionCTick()
    await idle()
    expect(store().offer(F1)?.reason).toBe('switched_off')
    mode('dedicated')
    ;(h as Harness).bridge.optionCTick()
    await idle()
    expect(store().offer(F1)?.reason).toBe('files')
  })
})

// ---- 4: restart ----------------------------------------------------------------------------------------------------------------

describe('a restart', () => {
  test('4 a new router over the same store: nothing to Main, no second card; the tap after the restart hands it over once', async () => {
    await hub({ quiet: true })
    const c = await parked()
    router().close()
    const second: Notification[] = []
    const r2 = new ThreadRouter(ctx(), async (n) => void second.push(n), { store: store() })
    r2.resume()
    await settle()
    r2.tick(() => {})
    await settle()
    expect(second).toHaveLength(0)
    expect(cards()).toHaveLength(1)
    await tap(c)
    await pump(() => expect(second.filter((n) => n.meta.message_id === A1)).toHaveLength(1), 4_000)
    expect(second[0]?.meta).toMatchObject({ message_id: A1, routed: 'fallback' })
    r2.close()
  })

  test('4b a row already past its deadline at the start (a crash between due and parked) is parked and offered, not sent to Main', async () => {
    await hub({ quiet: true })
    const now = clock.now()
    store().addRoute({
      message_id: C1,
      thread_id: 'trip',
      notification: owner(C1),
      woke_at: now - 20 * 60_000,
      deadline_at: now - 1,
      cold: false,
    })
    router().close()
    const second: Notification[] = []
    const r2 = new ThreadRouter(ctx(), async (n) => void second.push(n), { store: store() })
    r2.resume()
    clock.advance(1)
    const c = await oneCard()
    await settle()
    expect(second).toHaveLength(0)
    expect(offerOf(c).ids).toEqual([C1])
    expect(store().claimedBy(C1)).toBeUndefined()
    r2.close()
  })
})

// ---- 5-9: the taps ----------------------------------------------------------------------------------------------------------

describe('the taps', () => {
  test('5 Have Main take it: Main gets the message exactly once, the notice and the card say so, a replayed resolve does nothing', async () => {
    await hub()
    const c = await parked()
    await tap(c)
    await pump(() => expect(mainGot(A1)).toHaveLength(1), 4_000)
    expect(mainGot(A1)[0]?.meta).toMatchObject({ routed: 'fallback' })
    await pump(() => expect(ended(c.id)?.result?.text).toBe('Main is taking it.'), 4_000)
    await pump(() => expect(systemRows().join('\n')).toContain('Main is taking it, as you asked'), 4_000)
    expect(store().claimedBy(A1)).toBe('main')
    // the same decision handled again (a frame replayed after a crash): the claim is taken, so nothing more goes
    const row = ctx().ledger.get(c.id)
    await ctx().threadOffers?.onResolved(row as never, 'primary', 'card.resolve')
    await idle()
    expect(mainGot(A1)).toHaveLength(1)
    expect(offerRows()).toHaveLength(0)
  })

  test('5b a tap after the session claimed the message: nothing goes to Main, the card says the thread answered', async () => {
    await hub()
    const c = await parked()
    expect(readInbound(ctx(), 'trip').messages.map((m) => m.meta.message_id)).toEqual([A1])
    await tap(c)
    await pump(() => expect(ended(c.id)).toBeDefined(), 4_000)
    expect(ended(c.id)?.result?.text).toBe('Answered by Trip.')
    await idle()
    expect(mainGot(A1)).toHaveLength(0)
  })

  test('5c an answer that did not come as the owner’s signed card.resolve does nothing', async () => {
    await hub()
    const c = await parked()
    const row = ctx().ledger.get(c.id)
    await ctx().threadOffers?.onResolved(row as never, 'primary', 'notification.action')
    await idle()
    expect(mainGot(A1)).toHaveLength(0)
    expect(store().claimedBy(A1)).toBeUndefined()
  })

  test('5d two takes at once: Main gets the message once and the claim is taken once', async () => {
    await hub()
    await parked()
    // two takes at the same moment (a tap replayed while the first is still being handled, or two cards for the same set)
    const first = router().offers.take([A1])
    const second = router().offers.take([A1])
    const r2 = await second
    // the second one waits for the first: when it answers, Main has the message and the offer is gone (it is never told "taken" early)
    expect(mainGot(A1)).toHaveLength(1)
    expect(offerRows()).toHaveLength(0)
    const r1 = await first
    expect(r1).toEqual({ taken: [A1], answered: [], gone: [], failed: [] })
    expect(r2).toEqual({ taken: [A1], answered: [], gone: [], failed: [] })
    await idle()
    expect(mainGot(A1)).toHaveLength(1)
    expect(store().claimedBy(A1)).toBe('main')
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
    for (let i = 0; i < 20; i++) {
      clock.advance(50)
      await settle()
    }
    await idle()
    // refused for THIS reason: the card is answered in the app (not a hash mismatch, a signature problem or a missing device)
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
    await pump(() => expect(ended(c.id)?.result?.text).toBe('Waiting for Trip.'), 4_000)
    // no new card for a message the owner chose to wait for, however many ticks pass
    clock.advance(60_000)
    ;(h as Harness).bridge.optionCTick()
    await idle()
    expect(cards()).toHaveLength(1)
    expect(mainGot(A1)).toHaveLength(0)
    expect(
      store()
        .unclaimed('trip')
        .map((r) => r.message_id),
    ).toEqual([A1])
    expect(readWake((h as Harness).home, 'trip')?.message_ids).toContain(A1)
    expect(readInbound(ctx(), 'trip').messages.map((m) => m.meta.message_id)).toEqual([A1])
    expect(store().claimedBy(A1)).toBe('worker:trip')
  })

  test('7 the session comes back before any tap: it claims, the next tick resolves the card, Main gets nothing', async () => {
    await hub()
    const c = await parked()
    expect(readInbound(ctx(), 'trip').messages).toHaveLength(1)
    ;(h as Harness).bridge.optionCTick()
    await pump(() => expect(ended(c.id)?.result?.text).toBe('Answered by Trip.'), 4_000)
    await idle()
    expect(mainGot(A1)).toHaveLength(0)
    expect(offerRows()).toHaveLength(0)
  })

  test('8 a second message parks: a NEW card lists both and the first card is superseded and refused; one tap hands both over, in order', async () => {
    await hub()
    const first = await parked(A1, 'First thing')
    clock.advance(1_000)
    await router().route(owner(B1, 'Second thing'))
    await pastDeadline()
    await pump(() => expect(cards()).toHaveLength(2), 4_000)
    const second = cards()[1] as CardT
    expect(offerOf(second).ids).toEqual([A1, B1])
    expect(second.fields.map((f) => f.value)).toEqual(['First thing', 'Second thing'])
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
    expect(
      (h as Harness).notes.filter((n) => [A1, B1].includes(n.meta.message_id ?? '')).map((n) => n.meta.message_id),
    ).toEqual([A1, B1])
  })

  test('9 a card tap parked for its worker: its own card with Have Main take it and Drop it; the tap tells Main the decision once', async () => {
    await hub()
    workers('failed', failed())
    store().setCardRaiser(CARD1, 'trip', clock.now())
    const tapNote: Notification = {
      content: 'Card c_one "Send the invoice" → PRIMARY (Send). Do exactly what it says.',
      meta: {
        message_id: CARD1,
        thread_id: 'trip',
        chat_id: 'trip',
        kind: 'card_action',
        trust: 'owner',
        card_id: CARD1,
      } as never,
    }
    await router().route(tapNote)
    const c = await oneCard()
    expect(mainGot(CARD1)).toHaveLength(0)
    expect(c.primary_label).toBe('Have Main take it')
    expect(c.kill_label).toBe('Drop it')
    await tap(c)
    await pump(() => expect(mainGot(CARD1)).toHaveLength(1), 4_000)
    expect(mainGot(CARD1)[0]?.meta).toMatchObject({ kind: 'card_action', routed: 'fallback' })
    await idle()
    expect(mainGot(CARD1)).toHaveLength(1)
  })
})

// ---- 10: what did not change -------------------------------------------------------------------------------------------------

describe('10 what is unchanged', () => {
  test('a wake of a thread that cannot have it is dropped with a report, and no offer is made', async () => {
    await hub()
    ctx().config.update((cf) => ({
      ...cf,
      threads: cf.threads.map((x) => (x.id === 'trip' ? { ...x, session: 'shared' as const } : x)),
    }))
    const wake: Notification = {
      content: 'Wake note\n\nWake: look at the deploy',
      meta: {
        message_id: WONE,
        thread_id: 'trip',
        chat_id: 'trip',
        kind: 'wake',
        trust: 'agent',
        wake_for: 'thread',
        wake_id: 'w1',
      } as never,
    }
    await router().route(wake)
    await pump(() => expect((h as Harness).notes.some((n) => n.meta.wake_for === 'dropped')).toBe(true), 4_000)
    await idle()
    expect(cards()).toHaveLength(0)
  })

  test('a scheduled run and a fleet TASK that nobody claimed still go to Main at their deadline', async () => {
    await hub({ quiet: true })
    const now = clock.now()
    const seed = (id: string, meta: Record<string, unknown>) =>
      store().addRoute({
        message_id: id,
        thread_id: 'trip',
        notification: {
          content: 'run it',
          meta: { message_id: id, thread_id: 'trip', chat_id: 'trip', ...meta } as never,
        },
        woke_at: now - 20 * 60_000,
        deadline_at: now - 1,
        cold: false,
      })
    seed(SRUN, { kind: 'schedule_run', trust: 'owner' })
    seed(FTASK, { kind: 'fleet', trust: 'agent', fleet_type: 'TASK', fleet_from: 'peer', fleet_job: 'j1' })
    router().resume()
    clock.advance(1)
    await pump(() => expect(mainGot(SRUN)).toHaveLength(1), 4_000)
    await pump(() => expect(mainGot(FTASK)).toHaveLength(1), 4_000)
    expect(mainGot(SRUN)[0]?.meta).toMatchObject({ routed: 'fallback' })
    expect(cards()).toHaveLength(0)
  })
})

// ---- 11: crash safety ---------------------------------------------------------------------------------------------------------

describe('11 a crash at each step of a tap', () => {
  test('11a stopped after the claim, while Main was being told: the next start finishes the hand-over once', async () => {
    await hub({ quiet: true })
    const c = await parked()
    router().close()
    const got: Notification[] = []
    let release: (e?: Error) => void = () => {}
    const gate = new Promise<void>((res, rej) => {
      release = (e) => (e ? rej(e) : res())
    })
    gate.catch(() => {})
    const a = new ThreadRouter(
      ctx(),
      async (n) => {
        got.push(n)
        await gate
      },
      { store: store() },
    )
    a.resume()
    await settle()
    await tap(c)
    await waitFor(() => got.length === 1, 4_000, 'the hand-over began')
    expect(store().claimedBy(A1)).toBe('main')
    a.close() // the bridge stops; the emit is cut off
    release(new BridgeStopping())
    await settle()
    const after: Notification[] = []
    const b = new ThreadRouter(ctx(), async (n) => void after.push(n), { store: store() })
    b.resume()
    await pump(() => expect(after.filter((n) => n.meta.message_id === A1)).toHaveLength(1), 4_000)
    b.resume()
    await settle()
    expect(after.filter((n) => n.meta.message_id === A1)).toHaveLength(1)
    b.close()
  })

  test('11b stopped right after the tap was stamped, before the claim: the next start hands it over once', async () => {
    await hub({ quiet: true })
    await parked()
    router().close()
    ctx().store.db.query('UPDATE route_offers SET taken_at = ? WHERE message_id = ?').run(clock.now(), A1)
    expect(store().claimedBy(A1)).toBeUndefined()
    const after: Notification[] = []
    const b = new ThreadRouter(ctx(), async (n) => void after.push(n), { store: store() })
    b.resume()
    await pump(() => expect(after.filter((n) => n.meta.message_id === A1)).toHaveLength(1), 4_000)
    b.resume()
    b.tick(() => {})
    await settle()
    expect(after.filter((n) => n.meta.message_id === A1)).toHaveLength(1)
    b.close()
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

  test('11d a Keep waiting that was decided but not recorded stays decided: no new card, nothing to Main', async () => {
    await hub({ quiet: true })
    const c = await parked()
    router().close()
    ctx().ledger.resolve(
      { card_id: c.id, action: 'kill', payload_hash: c.payload_hash, ts: new Date(clock.now()).toISOString() } as never,
      clock.now(),
    )
    const after: Notification[] = []
    const b = new ThreadRouter(ctx(), async (n) => void after.push(n), { store: store() })
    b.resume()
    b.tick(() => {})
    await settle()
    expect(after).toHaveLength(0)
    expect(cards()).toHaveLength(1)
    b.close()
  })
})

// ---- v2: replays, prune, re-wake, retries, limits, drop, lead change, files --------------------------------------------------------

describe('a frame replayed after the message was routed', () => {
  test('while it is routed: the replay does nothing (it used to give the message to Main at once)', async () => {
    await hub()
    await router().route(owner(A1))
    await router().route(owner(A1))
    await idle()
    expect(mainGot(A1)).toHaveLength(0)
    expect(store().claimedBy(A1)).toBeUndefined()
  })

  test('while it is parked: nothing to Main, still one card', async () => {
    await hub()
    await parked()
    await router().route(owner(A1))
    ;(h as Harness).bridge.optionCTick()
    await idle()
    expect(mainGot(A1)).toHaveLength(0)
    expect(cards()).toHaveLength(1)
    expect(store().claimedBy(A1)).toBeUndefined()
  })

  test('after the thread was switched off: the route row is kept for the offer, Main gets nothing from the replay', async () => {
    await hub()
    await parked()
    ctx().config.update((cf) => ({
      ...cf,
      threads: cf.threads.map((x) => (x.id === 'trip' ? { ...x, session: 'shared' as const } : x)),
    }))
    await router().route(owner(A1))
    await idle()
    expect(mainGot(A1)).toHaveLength(0)
    expect(store().claimedBy(A1)).toBeUndefined()
    expect(store().route(A1)).toBeDefined()
  })
})

describe('a parked message is kept', () => {
  test('the store never prunes a route that has an offer, however old; an old route with none is pruned', async () => {
    await hub()
    const old = clock.now() - 9 * 24 * HOUR
    for (const id of [D1, E1])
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
    store().prune(clock.now())
    expect(store().route(D1)).toBeDefined()
    expect(store().route(E1)).toBeUndefined()
  })
})

describe('the session comes back: one fresh wake per recovery', () => {
  test('a parked message is pointed at again once when the session is live, and again for the next session', async () => {
    await hub({ quiet: true })
    await router().route(owner(A1))
    workers('failed', failed())
    ;(h as Harness).bridge.optionCTick()
    await oneCard()
    await idle()
    const wakeAt = () => readWake((h as Harness).home, 'trip')?.at
    const before = wakeAt()
    clock.advance(5_000)
    workers('live', { session_id: SESSION_B, started_at: new Date(clock.now()).toISOString() })
    ;(h as Harness).bridge.optionCTick()
    await idle()
    const first = wakeAt()
    expect(first).not.toBe(before)
    expect(readWake((h as Harness).home, 'trip')?.message_ids).toContain(A1)
    clock.advance(5_000)
    workers('live', { session_id: SESSION_B, started_at: new Date(clock.now() - 5_000).toISOString() })
    ;(h as Harness).bridge.optionCTick()
    await idle()
    expect(wakeAt()).toBe(first) // the same session: no second wake
    clock.advance(5_000)
    workers('live', {
      session_id: '8b3e4c1a-6d5f-4eaf-9c93-4f7a0b2d5e63',
      started_at: new Date(clock.now()).toISOString(),
    })
    ;(h as Harness).bridge.optionCTick()
    await idle()
    expect(wakeAt()).not.toBe(first) // another session, another recovery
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
  test('after 24 hours it is settled, never given to the session, and its card ends as "nothing ran"', async () => {
    await hub()
    workers('failed', failed())
    store().setCardRaiser(CARD2, 'trip', clock.now())
    const calls: Array<[string, unknown]> = []
    const inbound = (h as Harness).bridge.inbound as unknown as {
      cardNotDelivered: (id: string, told?: unknown) => void
    }
    inbound.cardNotDelivered = (id, told) => void calls.push([id, told])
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
    await pump(() => expect(calls.map((c) => c[0])).toEqual([CARD2]), 4_000)
    expect(mainGot(CARD2)).toHaveLength(0)
    expect(readInbound(ctx(), 'trip').messages).toHaveLength(0) // never delivered to the worker after that
    expect(offerRows()).toHaveLength(0)
  })
})

describe('Drop it', () => {
  test('claims the row as settled: Main never gets it, the session never reads it, the card says Dropped', async () => {
    await hub()
    await router().route(owner(A1))
    ctx().config.update((cf) => ({
      ...cf,
      threads: cf.threads.map((x) => (x.id === 'trip' ? { ...x, session: 'shared' as const } : x)),
    }))
    ;(h as Harness).bridge.optionCTick()
    const c = await oneCard()
    await tap(c, 'kill')
    await pump(() => expect(ended(c.id)?.result?.text).toBe('Dropped.'), 4_000)
    await idle()
    expect(mainGot(A1)).toHaveLength(0)
    expect(store().claimedBy(A1)).toBeDefined()
    expect(store().unclaimed('trip')).toHaveLength(0)
    expect(offerRows()).toHaveLength(0)
  })
})

describe('the lead changes while a message is parked', () => {
  test("the rows move to the sub-thread's new lead and that lead is woken, instead of the message being parked", async () => {
    await hub()
    workers('failed', failed())
    await router().route(owner(P1, 'Pack the bags', { thread_id: 'packing', chat_id: 'packing' }))
    await oneCard()
    expect(
      store()
        .unclaimed('trip')
        .map((r) => r.message_id),
    ).toEqual([P1])
    ctx().config.update((cf) => ({
      ...cf,
      threads: cf.threads.map((x) =>
        x.id === 'packing'
          ? {
              ...x,
              session: 'dedicated' as const,
              session_opts: { cwd: '/home/alex/trip/packing', model: 'inherit', idle_park_min: 30 },
            }
          : x,
      ),
    }))
    ;(h as Harness).bridge.optionCTick()
    await idle()
    expect(mainGot(P1)).toHaveLength(0)
    expect(store().unclaimed('trip')).toHaveLength(0)
    expect(
      store()
        .unclaimed('packing')
        .map((r) => r.message_id),
    ).toEqual([P1])
    expect(readWake((h as Harness).home, 'packing')?.message_ids).toEqual([P1])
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
    await router().route(n) // the file is not there: it cannot be placed
    const c = await oneCard()
    await idle()
    expect(`${c.title} ${c.body}`).toContain("your attachment couldn't be given to it")
    expect(c.kill_label).toBe('Drop it')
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

// ---- review of part A: the re-wake, the retry copy, an expiry the owner never made ----------------------------------------------------

describe('Keep waiting on a message parked while the session was busy', () => {
  test('Keep waiting, then the thread is switched off: the message gets a new card with Drop it', async () => {
    await hub()
    const c = await parked()
    await tap(c, 'kill') // Keep waiting
    await pump(() => expect(ended(c.id)?.result?.text).toBe('Waiting for Trip.'), 4_000)
    ctx().config.update((cf) => ({
      ...cf,
      threads: cf.threads.map((x) => (x.id === 'trip' ? { ...x, session: 'shared' as const } : x)),
    }))
    ;(h as Harness).bridge.optionCTick()
    await idle()
    clock.jump(24 * HOUR + 1_000)
    workers()
    ;(h as Harness).bridge.optionCTick()
    await pump(() => expect(cards().length).toBeGreaterThan(1), 6_000).catch(() => {})
    expect(cards()).toHaveLength(2)
    expect((cards()[1] as CardT).kill_label).toBe('Drop it')
  })

  // An older version changed the reason and left Keep waiting standing: such a row is written here as that version left it.
  for (const reason of ['switched_off', 'files'] as const) {
    test(`already stuck before the update (kept, reason "${reason}"): the next look offers it once, and Drop it settles it`, async () => {
      await hub()
      const c = await parked()
      await tap(c, 'kill') // Keep waiting
      await pump(() => expect(ended(c.id)?.result?.text).toBe('Waiting for Trip.'), 4_000)
      await idle()
      if (reason === 'switched_off')
        ctx().config.update((cf) => ({
          ...cf,
          threads: cf.threads.map((x) => (x.id === 'trip' ? { ...x, session: 'shared' as const } : x)),
        }))
      ctx().store.db.query('UPDATE route_offers SET reason = ? WHERE message_id = ?').run(reason, A1)
      expect(offerRows()[0]).toMatchObject({ message_id: A1, card_id: c.id, reason })
      expect(offerRows()[0]?.kept_at).not.toBeNull()
      const look = async () => {
        workers()
        ;(h as Harness).bridge.optionCTick()
        await router().offers.reconcile()
        await idle()
      }
      await look()
      expect(cards()).toHaveLength(2)
      const again = cards()[1] as CardT
      expect(again.primary_label).toBe('Have Main take it')
      expect(again.kill_label).toBe('Drop it')
      expect(offerOf(again).ids).toEqual([A1])
      await look()
      expect(cards()).toHaveLength(2) // the pending card stands: no second one
      expect(mainGot(A1)).toHaveLength(0)
      await tap(again, 'kill')
      await pump(() => expect(ended(again.id)?.result?.text).toBe('Dropped.'), 4_000)
      await look()
      expect(offerRows()).toHaveLength(0)
      expect(cards()).toHaveLength(2)
      expect(mainGot(A1)).toHaveLength(0)
    })
  }

  test('the one fresh wake of the recovery is not spent while the session is busy: it comes once, when the session is free', async () => {
    await hub({ quiet: true })
    workers('busy', {})
    await router().route(owner(A1))
    await pastDeadline()
    const c = await oneCard()
    await tap(c, 'kill') // Keep waiting
    await idle()
    const wakeAt = () => readWake((h as Harness).home, 'trip')?.at
    const before = wakeAt()
    for (let i = 0; i < 3; i++) {
      clock.advance(5_000)
      workers('busy', {}) // the same session, still in its turn past the deadline
      ;(h as Harness).bridge.optionCTick()
      await idle()
    }
    expect(wakeAt()).toBe(before) // nothing written to a session that cannot read it
    clock.advance(5_000)
    workers('live', {}) // the turn ended: same session id, same start
    ;(h as Harness).bridge.optionCTick()
    await idle()
    const after = wakeAt()
    expect(after).not.toBe(before)
    expect(readWake((h as Harness).home, 'trip')?.message_ids).toContain(A1)
    clock.advance(5_000)
    ;(h as Harness).bridge.optionCTick()
    await idle()
    expect(wakeAt()).toBe(after) // once
  })

  test('a second message parked while the same session was busy gets its own fresh pointer when the turn ends', async () => {
    await hub({ quiet: true })
    workers('busy', {})
    await router().route(owner(A1))
    await pastDeadline()
    const c = await oneCard()
    await tap(c, 'kill') // Keep waiting
    await idle()
    clock.advance(5_000)
    workers('live', {})
    ;(h as Harness).bridge.optionCTick()
    await idle()
    expect(store().claim(A1, 'worker:trip', clock.now())).toBe(true) // the session reads A1
    workers('busy', {})
    await router().route(owner(B1, 'Second'))
    await pastDeadline()
    await idle()
    expect(store().offer(B1)).toBeDefined()
    const before = readWake((h as Harness).home, 'trip')?.at
    clock.advance(5_000)
    workers('live', {}) // the turn ended: same session id and start
    ;(h as Harness).bridge.optionCTick()
    await idle()
    expect(readWake((h as Harness).home, 'trip')?.at).not.toBe(before)
  })
})

describe('a Retry copy that parks retires the original', () => {
  test('only the copy is parked and the card lists one line', async () => {
    await hub({ quiet: true })
    await router().route(owner(A1))
    workers('failed', failed())
    ;(h as Harness).bridge.optionCTick()
    await oneCard()
    await idle()
    expect(offerRows().map((o) => o.message_id)).toEqual([A1])
    const copy = owner(`${A1}~retry~r1`)
    await router().route(copy, A1)
    ;(h as Harness).bridge.optionCTick()
    await idle()
    expect(offerRows().map((o) => o.message_id)).toEqual([`${A1}~retry~r1`])
    expect(store().claimedBy(A1)).toBeDefined() // retired
    const open = (h as Harness).bridge.ctx.ledger.list('pending').map((r) => r.binding.fields.length)
    expect(open).toEqual([1])
    expect(mainGot(A1)).toHaveLength(0)
  })
})

describe('a card that expired', () => {
  test('the expiry notice for a worker card is not parked as "your answer is waiting": it goes as before', async () => {
    await hub()
    store().setCardRaiser(CARD1, 'trip', clock.now())
    const n: Notification = {
      content: 'Card c_old expired.',
      meta: {
        message_id: CARD1,
        thread_id: 'trip',
        chat_id: 'trip',
        kind: 'card_action',
        trust: 'owner',
        card_id: CARD1,
        card_action: 'expired',
      } as never,
    }
    await router().route(n)
    await pastDeadline()
    await idle()
    expect(cards()).toHaveLength(0)
    expect(offerRows()).toHaveLength(0)
    expect(mainGot(CARD1)).toHaveLength(1)
  })
})

describe('the words a card ends with are true (#1798)', () => {
  const ownLead = (id = 'packing') =>
    ctx().config.update((cf) => ({
      ...cf,
      threads: cf.threads.map((x) =>
        x.id === id
          ? {
              ...x,
              session: 'dedicated' as const,
              session_opts: { cwd: '/home/alex/trip/packing', model: 'inherit', idle_park_min: 30 },
            }
          : x,
      ),
    }))
  const back = () => workers('live', { session_id: SESSION_B, started_at: new Date(clock.now()).toISOString() })
  const look = async () => {
    ;(h as Harness).bridge.optionCTick()
    await idle()
  }
  const endedCard = async (id: string) => {
    await pump(() => expect(ended(id)).toBeDefined(), 4_000)
    return ended(id) as { state: string; result: { ok: boolean; text: string; ran?: boolean } }
  }
  /** `ids` parked together on one card while the session is failed. */
  const parkedTogether = async (ids: string[], thread = 'trip') => {
    await hub({ quiet: true })
    workers('failed', failed())
    for (const id of ids) {
      await router().route(owner(id, 'Book the hotel', { thread_id: thread, chat_id: thread }))
      clock.advance(1_000)
    }
    await look()
    await pump(() => expect(offerOf(cards().at(-1) as CardT).ids).toEqual(ids), 4_000)
    await idle()
    return cards().at(-1) as CardT
  }
  const parkedPacking = async () => {
    await hub({ quiet: true })
    workers('failed', failed())
    await router().route(owner(P1, 'Pack the bags', { thread_id: 'packing', chat_id: 'packing' }))
    const c = await oneCard()
    await idle()
    return c
  }

  test('a Retry copy went to the live session: the old card says it was sent again, not Answered', async () => {
    const c = await parkedTogether([A1])
    back()
    await router().route(owner(`${A1}~retry~r1`), A1)
    await look()
    expect(store().claimedBy(`${A1}~retry~r1`)).toBeUndefined() // nobody has read the copy
    expect(await endedCard(c.id)).toMatchObject({
      state: 'failed',
      result: { ok: false, ran: false, text: 'It was sent again.' },
    })
  })

  test('a Retry copy that parks too: the old card says it was sent again and the copy has its own card', async () => {
    const c = await parkedTogether([A1])
    await router().route(owner(`${A1}~retry~r1`), A1)
    await look()
    expect((await endedCard(c.id)).result.text).toBe('It was sent again.')
    expect(offerOf(cards().at(-1) as CardT).ids).toEqual([`${A1}~retry~r1`])
  })

  test('the message moved to the new lead: the old card says where it waits, not that it stopped waiting', async () => {
    const c = await parkedPacking()
    ownLead()
    await look()
    expect(store().claimedBy(P1)).toBeUndefined()
    expect(await endedCard(c.id)).toMatchObject({
      state: 'failed',
      result: { ok: false, ran: false, text: "It is now waiting for packing's own session." },
    })
  })

  test('the new lead read it before the card ended: the card names the thread that has it', async () => {
    const c = await parkedPacking()
    ownLead()
    expect(store().rekey(P1, 'packing', clock.now(), clock.now() + HOUR, true)).toBe(true)
    expect(store().claim(P1, 'worker:packing', clock.now())).toBe(true)
    await look()
    expect((await endedCard(c.id)).result.text).toBe('Answered by packing.')
  })

  test('a card whose messages went different ways says each of them', async () => {
    const c = await parkedTogether([A1, B1, C1])
    expect(store().claim(A1, 'worker:trip', clock.now())).toBe(true)
    back()
    await router().route(owner(`${B1}~retry~r1`), B1)
    expect(store().supersede(C1, 'trip', clock.now(), 'dropped')).toBe(true)
    await look()
    expect((await endedCard(c.id)).result.text).toBe('Trip answered 1. 1 was sent again. 1 was dropped.')
  })

  // The app shows a `done` card as "Changed" and hides the words, so only a card whose messages were ALL read or taken may end `done`.
  const LEAVES = {
    answered: (id: string) => store().claim(id, 'worker:trip', clock.now()),
    taken: (id: string) => store().claim(id, 'main', clock.now()),
    resent: (id: string) => store().supersede(id, 'trip', clock.now(), 'resent'),
    // the next look moves it: its thread has a lead of its own now
    waiting: (id: string) => {
      ownLead()
      return store().claimedBy(id) === undefined
    },
    dropped: (id: string) => store().supersede(id, 'trip', clock.now(), 'dropped'),
    too_old: (id: string) => store().supersede(id, 'trip', clock.now(), 'too_old'),
  }
  const WAYS = Object.keys(LEAVES) as (keyof typeof LEAVES)[]
  const had = (way: string) => way === 'answered' || way === 'taken'
  for (const [i, a] of WAYS.entries()) {
    for (const b of WAYS.slice(i)) {
      const done = had(a) && had(b)
      test(`one message ${a}, one ${b}: the card ends ${done ? 'done' : 'with its words in view'}`, async () => {
        const c = await parkedTogether([A1, B1], 'packing')
        expect(LEAVES[a](A1)).toBe(true)
        expect(LEAVES[b](B1)).toBe(true)
        await look()
        const end = await endedCard(c.id)
        expect(end.state).toBe(done ? 'done' : 'failed')
        expect(end.result.ok).toBe(done)
        expect(end.result.ran).toBe(done ? undefined : false)
      })
    }
  }

  test('a Keep waiting tap after the thread read it kept nothing: the card shows who has it', async () => {
    const c = await parkedTogether([A1])
    expect(c.kill_label).toBe('Keep waiting')
    expect(LEAVES.answered(A1)).toBe(true)
    await tap(c, 'kill')
    expect(await endedCard(c.id)).toMatchObject({
      state: 'failed',
      result: { ok: false, ran: false, text: 'Answered by Trip.' },
    })
  })

  for (const action of ['primary', 'kill'] as const) {
    test(`a ${action} tap after one was answered and one sent again shows both, and does nothing`, async () => {
      const c = await parkedTogether([A1, B1])
      expect(LEAVES.answered(A1)).toBe(true)
      expect(LEAVES.resent(B1)).toBe(true)
      await tap(c, action)
      expect(await endedCard(c.id)).toMatchObject({
        state: 'failed',
        result: { ok: false, ran: false, text: 'Trip answered 1. 1 was sent again.' },
      })
      expect(mainGot(A1)).toHaveLength(0)
      expect(mainGot(B1)).toHaveLength(0)
    })

    test(`a ${action} tap that arrives after the Retry says it was sent again, and does nothing`, async () => {
      const c = await parkedTogether([A1])
      back()
      await router().route(owner(`${A1}~retry~r1`), A1)
      await tap(c, action)
      expect(await endedCard(c.id)).toMatchObject({ result: { ok: false, ran: false, text: 'It was sent again.' } })
      expect(mainGot(A1)).toHaveLength(0)
    })

    test(`a ${action} tap that arrives after the move says where it waits, and does nothing`, async () => {
      const c = await parkedPacking()
      ownLead()
      expect(store().rekey(P1, 'packing', clock.now(), clock.now() + HOUR, true)).toBe(true)
      await tap(c, action)
      expect(await endedCard(c.id)).toMatchObject({
        result: { ok: false, ran: false, text: "It is now waiting for packing's own session." },
      })
      expect(mainGot(P1)).toHaveLength(0)
      expect(store().claimedBy(P1)).toBeUndefined()
    })
  }

  test('Drop it on a message that moved to its new lead does not say Dropped', async () => {
    await hub({ quiet: true })
    await router().route(owner(P1, 'Pack the bags', { thread_id: 'packing', chat_id: 'packing' }))
    ctx().config.update((cf) => ({
      ...cf,
      threads: cf.threads.map((x) => (x.id === 'trip' ? { ...x, session: 'shared' as const } : x)),
    }))
    await look()
    const c = await oneCard()
    expect(c.kill_label).toBe('Drop it')
    ownLead()
    expect(store().rekey(P1, 'packing', clock.now(), clock.now() + HOUR, true)).toBe(true)
    await tap(c, 'kill')
    expect((await endedCard(c.id)).result.text).toBe("It is now waiting for packing's own session.")
    expect(store().claimedBy(P1)).toBeUndefined()
  })

  test('why a message was retired survives a restart, and a database from before the column opens', async () => {
    await hub({ quiet: true })
    const { db } = ctx().store
    await router().route(owner(A1))
    expect(store().supersede(A1, 'trip', clock.now(), 'resent')).toBe(true)
    expect(new WorkerStore(db).retiredAs(A1)).toBe('resent')
    db.exec('ALTER TABLE claim_settled DROP COLUMN retired')
    const old = new WorkerStore(db)
    expect(old.retiredAs(A1)).toBeUndefined()
    expect(old.isSettled(A1)).toBe(true)
  })
})
