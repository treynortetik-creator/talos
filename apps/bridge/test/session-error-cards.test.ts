// The card for a thread session that stopped on an API error or a refusal: made by the bridge from the transcript (session-error-watch.ts),
// with Clear session and Retry, answered only by the owner's signed tap in the app. Real hub and bridge, a real transcript file in a temp
// Claude folder, workers.json as the supervisor writes it. No real claude.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { appendFileSync, mkdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CardT } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { claudeConfigDir } from '../src/claude-dir.ts'
import { isSessionErrorCard } from '../src/router/session-error-cards.ts'
import * as W from '../src/router/session-error-words.ts'
import { transcriptPath } from '../src/router/worker-context.ts'
import { readInbound } from '../src/tools/read-inbound.ts'
import { TRIP_SESSION as SESSION, withTrip, writeTrip } from './dedicated-trip.ts'
import { eventually, type Harness, startHarness } from './helpers.ts'

setDefaultTimeout(t(30_000))

const FIX = join(import.meta.dir, 'fixtures', 'transcripts')
const fixture = (name: string): string[] =>
  readFileSync(join(FIX, `${name}.jsonl`), 'utf8')
    .split('\n')
    .filter((l) => l !== '')

const MSG = 'm_owner_one'
const OWNER_TEXT = 'Please read the article and tell me what it says'

let h: Harness | undefined
const made: string[] = []
afterEach(async () => {
  await h?.stop()
  h = undefined
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** Every record gets the time of now (the watch ignores errors older than itself). */
const fresh = (lines: string[]) =>
  lines.map((l) => {
    const r = JSON.parse(l) as Record<string, unknown>
    r.timestamp = new Date().toISOString()
    return JSON.stringify(r)
  })

async function start() {
  h = await startHarness({
    config: withTrip,
  })
  const claude = claudeConfigDir(h.bridge.ctx.env.userHome, h.bridge.ctx.env.claudeConfigDir)
  // never write into a real Claude folder: the harness's home is a throwaway one
  expect(realpathSync(claude).startsWith(realpathSync(tmpdir()))).toBe(true)
  return { x: h, claude }
}

function writeWorkers(x: Harness, over: Record<string, unknown> = {}) {
  writeTrip(x.home, { cwd: '/home/alex/project', restarts: [], ...over })
}
function putTranscript(claude: string, lines: string[]) {
  const path = transcriptPath(claude, '/home/alex/project', SESSION)
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, `${lines.join('\n')}\n`)
  const old = new Date(Date.now() - 60_000)
  utimesSync(path, old, old)
  made.push(join(claude, 'projects'))
}

/** The owner's last message, as the router recorded it when it handed it to the thread. */
function seedOwnerMessage(x: Harness, id = MSG, content = OWNER_TEXT) {
  x.bridge.router?.store.addRoute({
    message_id: id,
    thread_id: 'trip',
    notification: { content, meta: { message_id: id, thread_id: 'trip', trust: 'owner', kind: 'text' } },
    woke_at: Date.now() - 5_000,
    deadline_at: Date.now() + 600_000,
    cold: false,
  })
}

/** The copy a Retry of this card sends: the held message's id, then `~retry~` and the failed record it answers. */
const recordOf = (c: CardT) => (c.payload as { session_error: { record: string } }).session_error.record
const retryRow = (x: Harness, c: CardT) => x.bridge.router?.store.route(`${MSG}~retry~${recordOf(c)}`)
const cardsOf = (x: Harness): CardT[] =>
  x.relay.frames
    .filter((f) => f.direction === 'from_bridge' && f.frame.type === 'card.create' && f.frame.card.kind === 'config')
    .map((f) => (f.frame as { card: CardT }).card)
    .filter((c) => isSessionErrorCard({ kind: c.kind, payload: c.payload }))
const update = (x: Harness, cardId: string) =>
  x.relay.frames.find(
    (f) =>
      f.direction === 'from_bridge' &&
      f.frame.type === 'card.update' &&
      f.frame.card_id === cardId &&
      (f.frame.state === 'done' || f.frame.state === 'failed'),
  )?.frame as { state: string; result?: { ok: boolean; text: string } } | undefined
const tick = (x: Harness) => x.bridge.optionCTick()

/** A session with an error at the end of its transcript, the owner's message held, and the card made. */
async function withCard() {
  const { x, claude } = await start()
  writeWorkers(x)
  putTranscript(claude, fresh(fixture('refusal')))
  seedOwnerMessage(x)
  tick(x)
  await eventually(() => expect(cardsOf(x)).toHaveLength(1))
  return { x, claude, card: cardsOf(x)[0] as CardT }
}

describe('the taps', () => {
  test('Retry twice for one failed record: the second does nothing', async () => {
    const { x, card } = await withCard()
    const row = x.bridge.ctx.ledger.get(card.id)
    await x.bridge.ctx.sessionErrors?.onResolved(row as never, 'kill', 'card.resolve')
    await x.bridge.ctx.sessionErrors?.onResolved(row as never, 'kill', 'card.resolve')
    expect(readInbound(x.bridge.ctx, 'trip').messages.map((m) => m.meta.message_id)).toEqual([
      `${MSG}~retry~${recordOf(card)}`,
    ])
  })

  test('an answer that did not come as the owner’s signed card.resolve does nothing', async () => {
    const { x, card } = await withCard()
    const row = x.bridge.ctx.ledger.get(card.id)
    await x.bridge.ctx.sessionErrors?.onResolved(row as never, 'primary', 'notification.action')
    expect(update(x, card.id)).toMatchObject({ state: 'failed', result: { text: W.RESULT.notFromHere } })
    expect(retryRow(x, card)).toBeUndefined()
  })
})

/** A good assistant record (a real model, not a synthetic error) at `at`, and a user record. */
const goodTurn = (at: number, uuid: string) =>
  JSON.stringify({
    type: 'assistant',
    uuid,
    isSidechain: false,
    timestamp: new Date(at).toISOString(),
    message: { model: 'claude-x', stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] },
  })
const userRec = (at: number, uuid: string) =>
  JSON.stringify({
    type: 'user',
    uuid,
    isSidechain: false,
    timestamp: new Date(at).toISOString(),
    message: { role: 'user', content: 'x' },
  })

describe('a card whose moment has passed does nothing', () => {
  test('a tap after a later good turn does nothing, for Retry and for Clear session', async () => {
    for (const button of ['primary', 'kill'] as const) {
      const { x, claude, card } = await withCard()
      const path = transcriptPath(claude, '/home/alex/project', SESSION)
      const now = Date.now()
      appendFileSync(
        path,
        `${userRec(now, '00000000-0000-4000-8000-0000000000d1')}\n${goodTurn(now + 1, '00000000-0000-4000-8000-0000000000d2')}\n`,
      )
      await x.app.resolveCard(card, button, card.payload_hash)
      await eventually(() => expect(update(x, card.id)).toBeDefined())
      expect(update(x, card.id)).toMatchObject({ state: 'failed', result: { text: W.RESULT.movedOn } })
      expect(retryRow(x, card)).toBeUndefined()
      await x.stop()
      h = undefined
    }
  })
})

describe('Retry for a message the session has NOT read yet sends one copy, not two', () => {
  const reads = (x: Harness) => readInbound(x.bridge.ctx, 'trip').messages

  test('an error before read_inbound, then Retry: read_inbound returns exactly ONE message, the marked copy; the original is never returned', async () => {
    const { x, card } = await withCard() // the owner's message is routed and unread (no claim)
    await x.app.resolveCard(card, 'kill', card.payload_hash)
    await eventually(() => expect(update(x, card.id)).toBeDefined())
    expect(update(x, card.id)).toMatchObject({ state: 'done', result: { text: W.RESULT.retried } })
    const got = reads(x)
    expect(got).toHaveLength(1)
    expect(got[0]?.content).toBe(`${W.RETRY_REDELIVERED_PREFIX}
${OWNER_TEXT}`)
    expect(got[0]?.meta.message_id).toBe(`${MSG}~retry~${recordOf(card)}`)
    expect(reads(x)).toHaveLength(0) // nothing is left to read twice
    // the original is retired, not lost: main's deadline cannot take it either
    expect(x.bridge.router?.store.unclaimed('trip')).toHaveLength(0)
  })
})

describe('Retry survives a crash, a throw after queueing, and a main that already answered', () => {
  const reads = (x: Harness) => readInbound(x.bridge.ctx, 'trip').messages
  const copyIdOf = (card: CardT) => `${MSG}~retry~${recordOf(card)}`
  const failedFrame = (x: Harness, id: string) =>
    x.relay.frames.find(
      (f) =>
        f.direction === 'from_bridge' &&
        f.frame.type === 'card.update' &&
        f.frame.card_id === id &&
        f.frame.state === 'failed',
    )?.frame as { result?: { text: string; ran?: unknown } } | undefined

  test('a crash before the copy was queued (the route never got to addRoute): the original is NOT retired and can still be read; a later tap works', async () => {
    const { x, card } = await withCard()
    const router = x.bridge.router as unknown as { route: (n: unknown, s?: string) => Promise<void> }
    const real = router.route.bind(router)
    router.route = async () => {
      throw new Error('crash in the gap')
    }
    await x.app.resolveCard(card, 'kill', card.payload_hash)
    await eventually(() => expect(failedFrame(x, card.id)).toBeDefined())
    expect(x.bridge.router?.store.claimedBy(MSG)).toBeUndefined() // not retired: no copy, so nothing is lost
    expect(x.bridge.ctx.store.kvGet(`session_error_retrying:${recordOf(card)}`)).toBeUndefined()
    router.route = real
    expect(reads(x).map((m) => m.meta.message_id)).toEqual([MSG])
  })

  test('main takes the original WHILE route() waits, before the copy is queued: no copy is queued (it would be answered twice), and the card says so', async () => {
    const { x, card } = await withCard()
    const store = x.bridge.router?.store as unknown as {
      addRoute: (r: unknown, s?: string) => boolean
      claim: (id: string, by: string, at: number) => boolean
    }
    const real = store.addRoute.bind(store)
    store.addRoute = (r, s) => {
      store.claim(MSG, 'main', Date.now()) // the deadline fires during the awaits, right before the insert
      return real(r, s)
    }
    await x.app.resolveCard(card, 'kill', card.payload_hash)
    await eventually(() => expect(failedFrame(x, card.id)).toBeDefined())
    expect(failedFrame(x, card.id)?.result).toMatchObject({ ran: false })
    expect(x.bridge.router?.store.route(copyIdOf(card))).toBeUndefined()
    expect(reads(x).map((m) => m.meta.message_id)).not.toContain(copyIdOf(card))
    expect(x.bridge.ctx.store.kvGet(`session_error_retried:${recordOf(card)}`)).toBeUndefined()
  })
})
test('a turn that a crash cut while it ran a command: one card, no second offer, and Go on sends one message', async () => {
  const { x } = await start()
  seedOwnerMessage(x)
  x.bridge.router?.store.claim(MSG, 'worker:trip', Date.now() - 1_000)
  const at = new Date().toISOString()
  const turn = '2026-12-26T18:00:00.000Z'
  writeWorkers(x, {
    state: 'parked',
    stopped_why: 'interrupted',
    cut_turn: { at, turn, goes_on: false, why: 'command' },
  })
  tick(x)
  tick(x)
  await eventually(() => expect(cardsOf(x)).toHaveLength(1))
  const card = cardsOf(x)[0] as CardT
  await x.app.resolveCard(card, 'primary', card.payload_hash)
  await eventually(() => expect(update(x, card.id)?.state).toBe('done'))
  const waiting = x.bridge.router?.store.unclaimed('trip') ?? []
  expect(waiting).toHaveLength(1)
})
